/*
 * domain.js — Pure business logic for the Visual Catalog / Inventory / Sales app.
 *
 * No DOM, no IndexedDB, no network. Loadable in the browser (window.Domain)
 * and in Node (module.exports) so the exact same rules are unit-tested.
 *
 * Core invariants (from the market-research report + master spec):
 *  - All money is integer Toman. Quantities are integers.
 *  - Every entity has a client-generated UUID. Soft delete via deletedAt.
 *  - Stock is NEVER edited as a bare number. Physical and reserved stock are
 *    derived from an append-only ledger. available = physical - reserved.
 *  - Order lines snapshot unit sale price at entry and unit cost at completion,
 *    so later price changes never rewrite history.
 *  - Weighted moving average cost per product, updated on purchase receipt.
 *  - Every mutating operation carries an operationId; applying the same
 *    operationId twice is a no-op (idempotency against double-tap / retry).
 *    An operationId is only recorded AFTER the operation succeeds, so a
 *    failed attempt (e.g. oversell) can be retried with the same id.
 *  - Money/discount inputs are validated non-negative and discounts are
 *    capped; references to customers/suppliers/products must exist.
 *  - Three prices per product (schema v3): purchasePrice (admin-only, private),
 *    salePrice (wholesale — the effective order price) and retailPrice
 *    (consumer price, nullable = «ثبت نشده»). Order lines snapshot
 *    retailPriceSnapshot at entry and purchasePriceSnapshot at completion.
 *    Neither snapshot feeds accounting math: orderTotals, unitCost, debt,
 *    payments, cheques and returns stay exactly as before (phase-1 rule).
 */
(function (global) {
  'use strict';

  var SCHEMA_VERSION = 4;
  var DEFAULT_WAREHOUSE = 'انبار خودم';
  var LIST_SEEDS = {
    categories: ['خوراکی', 'بهداشتی', 'نوشیدنی', 'کیک و بیسکویت', 'لبنیات', 'کنسرو و آماده', 'شوینده', 'متفرقه'],
    brands: ['مینو', 'شیرین عسل', 'اخوان'],
    locations: ['انبار خودم', 'انبار شریک', 'خونه'],
    units: ['عدد', 'کارتن', 'جین', 'لیتر', 'متر', 'بسته', 'جعبه', 'کیلوگرم', 'گرم', 'رول', 'شیشه', 'قوطی', 'پاکت']
  };
  var LIST_FIELDS = { categories: 'category', brands: 'brand', locations: 'location', units: 'unit' };
  var LIST_LABELS = { categories: 'دسته‌بندی', brands: 'برند', locations: 'محل نگهداری', units: 'واحد' };

  // ---------------------------------------------------------------- utils
  function uuid() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    // Fallback (older browsers / Node without webcrypto global)
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function nowIso() { return new Date().toISOString(); }

  function intMoney(v) {
    var n = Math.round(Number(v) || 0);
    return n;
  }

  // FNV-1a 32-bit checksum over a string, hex output. Used for backup integrity.
  function checksum(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  function DomainError(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
  }

  // ------------------------------------------------------- number format
  // Persian digits + ٬ thousands separator, manual (phone ICU data varies).
  // faNumber(1234567) -> '۱٬۲۳۴٬۵۶۷'; parseNumberInput accepts Persian/Arabic
  // digits and separators back, so formatted inputs round-trip to integers.
  function faDigits(v) {
    return String(v == null ? '' : v).replace(/[0-9]/g, function (d) {
      return '۰۱۲۳۴۵۶۷۸۹'[Number(d)];
    });
  }
  function faNumber(n) {
    var num = Math.round(Number(n) || 0);
    var s = String(Math.abs(num)).replace(/\B(?=(\d{3})+(?!\d))/g, '٬');
    return (num < 0 ? '−' : '') + faDigits(s);
  }
  function parseNumberInput(v) {
    var s = String(v == null ? '' : v)
      .replace(/[۰-۹]/g, function (d) { return '۰۱۲۳۴۵۶۷۸۹'.indexOf(d); })
      .replace(/[٠-٩]/g, function (d) { return '٠١٢٣٤٥٦٧٨٩'.indexOf(d); })
      .replace(/−/g, '-')
      .replace(/[^0-9.\-]/g, '');
    var n = Number(s);
    return isNaN(n) ? 0 : n;
  }
  // UI guard: warn before saving when purchase price exceeds sale price.
  function needsPriceWarning(purchasePrice, salePrice) {
    return intMoney(purchasePrice) > intMoney(salePrice) && intMoney(purchasePrice) > 0;
  }

  // ------------------------------------------------- packaging + discounts
  // Schema v4. Product.unit stays the BASE (minor) unit — ledger deltas,
  // stock and history are always in base units and never converted.
  // Optional packaging: packUnit (کارتن/بسته/جعبه) + packCount base units
  // inside it; display «کارتن (۶ عددی)». packSalePrice/packRetailPrice are
  // optional explicit pack prices; absent = base price × packCount.
  // Discounts: one per product (never stacked): type special|day|friday,
  // percent, optional ISO date window, optional maxQty (sell units) and
  // minOrder (list subtotal). Applied to the wholesale sell price only.
  var DISCOUNT_LABELS = { special: 'پیشنهاد ویژه', day: 'تخفیف روز', friday: 'تخفیف جمعه' };
  var UNIT_ADJECTIVES = { 'عدد': 'عددی', 'کیلوگرم': 'کیلوگرمی', 'متر': 'متری',
    'لیتر': 'لیتری', 'گرم': 'گرمی', 'بسته': 'بسته‌ای', 'جعبه': 'جعبه‌ای',
    'جین': 'جینی', 'کارتن': 'کارتنی', 'رول': 'رولی', 'شیشه': 'شیشه‌ای',
    'قوطی': 'قوطی‌ای', 'پاکت': 'پاکتی' };
  function unitAdjective(unit) {
    var u = String(unit || 'عدد').trim() || 'عدد';
    return UNIT_ADJECTIVES[u] || (u + 'ی');
  }
  function packInfo(p) {
    var count = Math.round(Number(p && p.packCount) || 0);
    var packUnit = String((p && p.packUnit) || '').trim();
    var baseUnit = String((p && p.unit) || 'عدد').trim() || 'عدد';
    var has = count > 1 && !!packUnit;
    return { hasPack: has, packUnit: packUnit, baseUnit: baseUnit,
      count: has ? count : 1,
      label: has ? packUnit + ' (' + faDigits(count) + ' ' + unitAdjective(baseUnit) + ')' : '' };
  }
  function packLabel(p) { return packInfo(p).label; }
  function dateKey(d) {
    var x = d ? new Date(d) : new Date();
    if (isNaN(x.getTime())) x = new Date();
    return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' +
      String(x.getDate()).padStart(2, '0');
  }
  function discountInfo(p, when) {
    if (!p || !DISCOUNT_LABELS[p.discountType]) return null;
    // Two-price discount: admin writes old price + current price and the
    // percent is calculated from the reduction.
    var oldP = intMoney(p.oldPrice), curP = intMoney(p.salePrice);
    var fromOld = oldP > curP && curP > 0;
    // A discount derived from oldPrice is void once oldPrice is cleared or
    // no longer above salePrice (no ghost discount).
    if (!fromOld && p.discountFromOld === true) return null;
    var percent = fromOld
      ? Math.round((oldP - curP) * 100 / oldP)
      : Math.round(Number(p.discountPercent) || 0);
    if (percent <= 0 || percent > 90) return null;
    var day = dateKey(when);
    if (p.discountStart && day < String(p.discountStart).slice(0, 10)) return null;
    if (p.discountEnd && day > String(p.discountEnd).slice(0, 10)) return null;
    if (p.discountType === 'friday' && new Date(day + 'T12:00:00').getDay() !== 5) return null;
    return { type: p.discountType, label: DISCOUNT_LABELS[p.discountType], percent: percent,
      fromOld: fromOld,
      maxQty: Math.max(0, Math.round(Number(p.discountMaxQty) || 0)),
      minOrder: Math.max(0, intMoney(p.discountMinOrder)) };
  }
  // Discount campaigns set by admin: whole shop or one brand, optional
  // date window (specific days). Never stacked with a product discount;
  // the bigger percent wins.
  function campaignDiscount(state, p, when) {
    if (!state || !Array.isArray(state.campaigns) || !p) return null;
    var day = dateKey(when);
    var best = null;
    state.campaigns.forEach(function (c) {
      if (!c || c.active === false) return;
      var percent = Math.round(Number(c.percent) || 0);
      if (percent <= 0 || percent > 90) return;
      if (c.scope === 'brand' && String(c.brand || '') !== String(p.brand || '')) return;
      if (c.scope === 'category' && String(c.category || '') !== String(p.category || '')) return;
      if (c.start && day < String(c.start).slice(0, 10)) return;
      if (c.end && day > String(c.end).slice(0, 10)) return;
      if (!best || percent > best.percent) {
        best = { type: 'campaign', label: c.title || 'تخفیف', percent: percent,
          maxQty: 0, minOrder: 0 };
      }
    });
    return best;
  }
  // Price of one SELL unit ('base' = تک, 'pack' = کارتن) before/after discount.
  // opts.noProductDiscount: ignore the product's own discount (used when its
  // minimum-order condition is not met); campaigns still apply.
  function sellPriceInfo(p, sellUnit, when, state, opts) {
    var info = packInfo(p);
    var isPack = sellUnit === 'pack' && info.hasPack;
    var list = isPack
      ? (p.packSalePrice != null ? intMoney(p.packSalePrice) : intMoney(p.salePrice) * info.count)
      : intMoney(p.salePrice);
    var retail = p.retailPrice == null ? null : (isPack
      ? (p.packRetailPrice != null ? intMoney(p.packRetailPrice) : intMoney(p.retailPrice) * info.count)
      : intMoney(p.retailPrice));
    var disc = (opts && opts.noProductDiscount) ? null : discountInfo(p, when);
    if (disc && disc.fromOld) {
      var oldBase = intMoney(p.oldPrice), curBase = intMoney(p.salePrice);
      list = isPack
        ? (p.packSalePrice != null && curBase > 0
            ? Math.round(intMoney(p.packSalePrice) * oldBase / curBase)
            : oldBase * info.count)
        : oldBase;
    }
    var camp = campaignDiscount(state, p, when);
    if (camp && (!disc || camp.percent > disc.percent)) disc = camp;
    var price = !disc ? list
      : (disc.fromOld && disc.type !== 'campaign')
        ? (isPack
            ? (p.packSalePrice != null ? intMoney(p.packSalePrice) : intMoney(p.salePrice) * info.count)
            : intMoney(p.salePrice))
        : Math.round(list * (100 - disc.percent) / 100);
    return { sellUnit: isPack ? 'pack' : 'base', factor: isPack ? info.count : 1,
      unitLabel: isPack ? info.packUnit : info.baseUnit, packLabel: info.label,
      listPrice: list, price: price, retailPrice: retail, discount: disc };
  }
  // One sell line's price. Rule (bug 7): when a discount covers only part of
  // the quantity (maxQty), the effective unit price is the rounded average and
  // the line total is ALWAYS sellQty × sellUnitPrice, so a printed invoice
  // (qty × unit price) always adds up to the charged line total.
  function lineQuote(p, sellUnit, sellQty, when, state, opts) {
    var info = sellPriceInfo(p, sellUnit, when, state, opts);
    var qty = Math.round(Number(sellQty) || 0);
    var disc = info.discount;
    var sellUnitPrice = info.price;
    var discountedQty = disc ? qty : 0;
    if (disc && disc.maxQty > 0 && qty > disc.maxQty) {
      var raw = disc.maxQty * info.price + (qty - disc.maxQty) * info.listPrice;
      sellUnitPrice = Math.round(raw / qty);
      discountedQty = disc.maxQty;
    }
    return { info: info, sellQty: qty, sellUnitPrice: sellUnitPrice,
      lineTotal: qty * sellUnitPrice, discountedQty: discountedQty };
  }
  function lineGross(l) {
    if (l && l.lineTotal != null) return intMoney(l.lineTotal);
    if (l && l.sellQty != null && l.sellUnitPrice != null) return Math.round(l.sellQty * l.sellUnitPrice);
    return Math.round((l ? l.qty : 0) * (l ? l.unitPrice : 0));
  }
  function lineBaseQty(l) { return Math.round(Number(l && l.qty) || 0); }

  // ------------------------------------------------------------- permissions
  // Roles/permissions model present from day 1 (v1 is single-user, but the
  // seller-mode toggle and the future multi-user phase use this same data).
  var PERMISSIONS = {
    admin: ['products.view', 'products.edit', 'cost.view', 'profit.view',
      'orders.create', 'orders.confirm', 'orders.cancel', 'inventory.manage',
      'customers.manage', 'purchases.manage', 'reports.view', 'backup.manage',
      'settings.manage', 'users.manage'],
    warehouse: ['products.view', 'products.edit', 'inventory.manage',
      'orders.create', 'customers.manage'],
    seller: ['products.view', 'orders.create', 'customers.manage'],
    viewer: ['products.view']
  };

  function can(role, permission) {
    var list = PERMISSIONS[role] || [];
    return list.indexOf(permission) !== -1;
  }

  // Current effective role for the single-device v1: seller mode = 'seller'.
  function currentRole(state) {
    return state && state.settings && state.settings.sellerMode ? 'seller' : 'admin';
  }
  function canCurrent(state, permission) {
    return can(currentRole(state), permission);
  }

  // ------------------------------------------------------------------ state
  function createState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      revision: 0,       // bumped on every persisted save (multi-tab guard)
      products: [],      // see addProduct for shape
      customers: [],
      suppliers: [],
      orders: [],        // lines embedded; snapshots on lines
      campaigns: [],     // discount campaigns: {id,title,scope:'all'|'brand',brand,percent,start,end,active}
      purchases: [],     // lines embedded
      payments: [],      // {id, customerId, orderId|null, amount, kind:'payment'|'debt-adjust', note, createdAt, operationId}
      ledger: [],        // append-only stock movements (each carries a warehouse `location`)
      lists: {           // managed dropdown lists (seeded, user-extendable)
        categories: LIST_SEEDS.categories.slice(),
        brands: LIST_SEEDS.brands.slice(),
        locations: LIST_SEEDS.locations.slice(),
        units: LIST_SEEDS.units.slice()
      },
      appliedOps: {},    // operationId -> true (idempotency registry)
      settings: {
        businessName: '',
        currencyLabel: 'تومان',
        allowNegativeStock: false,
        sellerMode: false,
        sellerPinHash: null,  // salted SHA-256 of the exit PIN (deterrent only)
        sellerPinSalt: null,
        theme: 'light',
        lastBackupAt: null
      }
    };
  }

  // Idempotency: an operationId is recorded only after the operation has
  // succeeded (see opWrap at the export). A failed operation therefore does
  // not burn its id and can be retried with the same id.
  // Only a non-empty STRING last argument is an operationId; anything else
  // (an options object, a number, null) means "no idempotency key".
  var APPLIED_OPS_CAP = 2000;
  function trimAppliedOps(state) {
    var ops = state && state.appliedOps;
    if (!ops || typeof ops !== 'object') return;
    var keys = Object.keys(ops);
    var extra = keys.length - APPLIED_OPS_CAP;
    for (var i = 0; i < extra; i++) delete ops[keys[i]]; // oldest first (insertion order)
  }
  function opWrap(fn) {
    return function () {
      var state = arguments[0];
      var last = arguments.length > 1 ? arguments[arguments.length - 1] : undefined;
      var operationId = (typeof last === 'string' && last) ? last : null;
      if (operationId && state && state.appliedOps &&
          Object.prototype.hasOwnProperty.call(state.appliedOps, operationId)) {
        return { duplicate: true };
      }
      var result = fn.apply(null, arguments); // throws -> id NOT recorded
      if (operationId && state && state.appliedOps) {
        state.appliedOps[operationId] = true;
        trimAppliedOps(state);
      }
      return result;
    };
  }

  // ------------------------------------------------- lists + migration
  function normListValue(v) {
    return String(v || '').replace(/ي/g, 'ی').replace(/ك/g, 'ک').trim();
  }
  function ensureLists(state, collectExisting) {
    if (!state.lists || typeof state.lists !== 'object') state.lists = {};
    Object.keys(LIST_SEEDS).forEach(function (kind) {
      if (!Array.isArray(state.lists[kind])) state.lists[kind] = LIST_SEEDS[kind].slice();
      state.lists[kind] = state.lists[kind].map(normListValue).filter(Boolean)
        .filter(function (v, i, a) {
          return a.findIndex(function (x) { return normListValue(x) === normListValue(v); }) === i;
        });
    });
    LIST_SEEDS.units.forEach(function (u) {
      if (state.lists.units.indexOf(u) === -1) state.lists.units.push(u);
    });
    if (!collectExisting) {
      if (!state.lists.locations.length) state.lists.locations = [DEFAULT_WAREHOUSE];
      return state.lists;
    }
    function collect(kind, value) {
      var v = normListValue(value);
      if (!v) return;
      var exists = state.lists[kind].some(function (x) { return normListValue(x) === v; });
      if (!exists) state.lists[kind].push(v);
    }
    (state.products || []).forEach(function (pr) {
      collect('categories', pr.category); collect('brands', pr.brand);
      collect('locations', pr.location); collect('units', pr.unit); collect('units', pr.packUnit);
    });
    (state.orders || []).forEach(function (o) { collect('locations', o.warehouse); });
    (state.purchases || []).forEach(function (pu) { collect('locations', pu.warehouse); });
    (state.ledger || []).forEach(function (e) { collect('locations', e.location); });
    if (!state.lists.locations.length) state.lists.locations = [DEFAULT_WAREHOUSE];
    return state.lists;
  }
  function migrateState(state) {
    if (!state || typeof state !== 'object') return createState();
    ['products', 'customers', 'suppliers', 'orders', 'purchases', 'payments', 'ledger', 'campaigns']
      .forEach(function (k) { if (!Array.isArray(state[k])) state[k] = []; });
    if (!state.appliedOps || typeof state.appliedOps !== 'object') state.appliedOps = {};
    delete state.appliedOps['[object Object]']; // legacy opWrap bug artefact
    trimAppliedOps(state);
    if (!state.settings || typeof state.settings !== 'object') state.settings = createState().settings;
    state.ledger.forEach(function (e) { if (!e.location) e.location = DEFAULT_WAREHOUSE; });
    state.orders.forEach(function (o) {
      if (!o.warehouse) o.warehouse = DEFAULT_WAREHOUSE;
      if (!o.orderDate) o.orderDate = o.createdAt || nowIso();
      if (o.deliveryDate === undefined) o.deliveryDate = null;
      if (!o.paymentType) o.paymentType = 'credit';
      if (o.paidAmount === undefined) o.paidAmount = 0;
      if (o.cheque === undefined) o.cheque = null;
      if (!Array.isArray(o.returns)) o.returns = [];
    });
    state.purchases.forEach(function (pu) { if (!pu.warehouse) pu.warehouse = DEFAULT_WAREHOUSE; });
    // v2 -> v3 (three prices): products predating phase 1 have no consumer
    // price and old order lines have no price snapshots. Both stay null
    // («ثبت نشده») — history is never rebuilt from today's product values.
    // Idempotent: setting only when undefined, so re-running changes nothing.
    state.products.forEach(function (pr) {
      if (pr.retailPrice === undefined) pr.retailPrice = null;
      // v3 -> v4 packaging + discounts: absent = no packaging / no discount.
      if (pr.packUnit === undefined) pr.packUnit = '';
      if (pr.packCount === undefined) pr.packCount = 0;
      if (pr.packSalePrice === undefined) pr.packSalePrice = null;
      if (pr.packRetailPrice === undefined) pr.packRetailPrice = null;
      if (pr.discountType === undefined) pr.discountType = '';
      if (pr.oldPrice === undefined) pr.oldPrice = null;
      if (pr.discountPercent === undefined) pr.discountPercent = 0;
      if (pr.discountStart === undefined) pr.discountStart = null;
      if (pr.discountEnd === undefined) pr.discountEnd = null;
      if (pr.discountMaxQty === undefined) pr.discountMaxQty = 0;
      if (pr.discountMinOrder === undefined) pr.discountMinOrder = 0;
      if (pr.discountFromOld === undefined) {
        pr.discountFromOld = !!(pr.discountType && pr.oldPrice != null &&
          intMoney(pr.oldPrice) > intMoney(pr.salePrice) && intMoney(pr.salePrice) > 0);
      }
    });
    state.orders.forEach(function (o) {
      (o.lines || []).forEach(function (l) {
        if (l.retailPriceSnapshot === undefined) l.retailPriceSnapshot = null;
        if (l.purchasePriceSnapshot === undefined) l.purchasePriceSnapshot = null;
        if (l.sellQty === undefined) l.sellQty = l.qty;
        if (l.sellUnit === undefined) l.sellUnit = 'base';
        if (l.sellUnitPrice === undefined) l.sellUnitPrice = l.unitPrice;
        if (l.listSellUnitPrice === undefined) l.listSellUnitPrice = l.unitPrice;
        if (l.discountPercent === undefined) l.discountPercent = 0;
        if (l.discountType === undefined) l.discountType = '';
      });
    });
    ensureLists(state, true);
    state.schemaVersion = SCHEMA_VERSION;
    return state;
  }
  function listUsageCount(state, kind, value) {
    var v = normListValue(value), count = 0;
    var field = LIST_FIELDS[kind];
    (state.products || []).forEach(function (pr) {
      if (alive(pr) && normListValue(pr[field]) === v) count++;
    });
    if (kind === 'locations') {
      (state.ledger || []).forEach(function (e) { if (normListValue(e.location) === v) count++; });
      (state.orders || []).forEach(function (o) { if (alive(o) && normListValue(o.warehouse) === v) count++; });
      (state.purchases || []).forEach(function (pu) { if (alive(pu) && normListValue(pu.warehouse) === v) count++; });
    }
    return count;
  }
  function addListItem(state, kind, value, operationId) {
    if (!LIST_FIELDS[kind]) throw DomainError('VALIDATION', 'نوع فهرست نامعتبر است');
    var v = normListValue(value);
    if (!v) throw DomainError('VALIDATION', 'مقدار ' + LIST_LABELS[kind] + ' را وارد کنید');
    ensureLists(state);
    var exists = state.lists[kind].some(function (x) { return normListValue(x) === v; });
    if (exists) throw DomainError('VALIDATION', '«' + v + '» قبلاً در فهرست ' + LIST_LABELS[kind] + ' هست');
    state.lists[kind].push(v);
    return { kind: kind, value: v, lists: state.lists };
  }
  function removeListItem(state, kind, value, operationId) {
    if (!LIST_FIELDS[kind]) throw DomainError('VALIDATION', 'نوع فهرست نامعتبر است');
    var v = normListValue(value);
    ensureLists(state);
    var usage = listUsageCount(state, kind, v);
    if (usage > 0) {
      throw DomainError('IN_USE', '«' + v + '» در ' + faDigits(usage) + ' مورد استفاده شده و قابل حذف نیست');
    }
    state.lists[kind] = state.lists[kind].filter(function (x) { return normListValue(x) !== v; });
    return { kind: kind, value: v, lists: state.lists };
  }
  // Rename a managed-list item everywhere it is referenced: product fields
  // for all kinds; for locations also ledger entries and order/purchase
  // warehouse fields, so per-warehouse stock history follows the new name.
  function renameListItem(state, kind, oldValue, newValue, operationId) {
    if (!LIST_FIELDS[kind]) throw DomainError('VALIDATION', 'نوع فهرست نامعتبر است');
    var oldV = normListValue(oldValue);
    var newV = normListValue(newValue);
    if (!newV) throw DomainError('VALIDATION', 'نام جدید ' + LIST_LABELS[kind] + ' را وارد کنید');
    ensureLists(state);
    var idx = state.lists[kind].findIndex(function (x) { return normListValue(x) === oldV; });
    if (idx === -1) throw DomainError('NOT_FOUND', '«' + oldV + '» در فهرست ' + LIST_LABELS[kind] + ' پیدا نشد');
    if (newV !== oldV) {
      var dup = state.lists[kind].some(function (x) { return normListValue(x) === newV; });
      if (dup) throw DomainError('VALIDATION', '«' + newV + '» قبلاً در فهرست ' + LIST_LABELS[kind] + ' هست');
    }
    state.lists[kind][idx] = newV;
    var field = LIST_FIELDS[kind];
    var updated = { products: 0, ledger: 0, orders: 0, purchases: 0 };
    (state.products || []).forEach(function (pr) {
      if (normListValue(pr[field]) === oldV) { pr[field] = newV; updated.products++; }
    });
    if (kind === 'locations') {
      (state.ledger || []).forEach(function (e) {
        if (normListValue(e.location) === oldV) { e.location = newV; updated.ledger++; }
      });
      (state.orders || []).forEach(function (o) {
        if (normListValue(o.warehouse) === oldV) { o.warehouse = newV; updated.orders++; }
      });
      (state.purchases || []).forEach(function (pu) {
        if (normListValue(pu.warehouse) === oldV) { pu.warehouse = newV; updated.purchases++; }
      });
    }
    return { kind: kind, oldValue: oldV, value: newV, updated: updated, lists: state.lists };
  }

  // ------------------------------------------------------------ validation
  function moneyNonNeg(v, label) {
    var n = intMoney(v);
    if (n < 0) throw DomainError('VALIDATION', label + ' نمی‌تواند منفی باشد');
    return n;
  }
  function rejectDuplicateId(list, id, label) {
    if (id && findById(list, id)) {
      throw DomainError('VALIDATION', label + ' با این شناسه قبلاً ثبت شده است');
    }
  }

  function findById(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function alive(item) { return item && !item.deletedAt; }

  // --------------------------------------------------------------- products
  function addProduct(state, data, operationId) {
    if (!data || !String(data.name || '').trim()) {
      throw DomainError('VALIDATION', 'نام کالا الزامی است');
    }
    rejectDuplicateId(state.products, data.id, 'کالا');
    var purchasePrice = moneyNonNeg(data.purchasePrice, 'قیمت خرید');
    var salePrice = moneyNonNeg(data.salePrice, 'قیمت فروش');
    // Consumer price (schema v3). Empty/absent = «ثبت نشده» (null), the
    // default for every product that predates phase 1.
    var retailPrice = (data.retailPrice === undefined || data.retailPrice === null ||
      data.retailPrice === '') ? null : moneyNonNeg(data.retailPrice, 'قیمت مصرف‌کننده');
    var packCount = Math.max(0, Math.round(Number(data.packCount) || 0));
    var packUnit = String(data.packUnit || '').trim();
    if (packCount > 0 && packCount < 2) throw DomainError('VALIDATION', 'تعداد داخل واحد اصلی باید حداقل ۲ باشد');
    if (packCount > 1 && !packUnit) throw DomainError('VALIDATION', 'واحد اصلی (مثلاً کارتن) را انتخاب کنید');
    if (!packCount) packUnit = '';
    var oldPrice = (data.oldPrice === undefined || data.oldPrice === null || data.oldPrice === '')
      ? null : moneyNonNeg(data.oldPrice, 'قیمت قبلی');
    var discountType = DISCOUNT_LABELS[data.discountType] ? data.discountType : '';
    if (!discountType && oldPrice != null && oldPrice > salePrice && salePrice > 0) {
      discountType = 'special';
    }
    var discountPercent = discountType ? Math.round(Number(data.discountPercent) || 0) : 0;
    if (discountType && oldPrice != null && oldPrice > salePrice && salePrice > 0) {
      discountPercent = Math.round((oldPrice - salePrice) * 100 / oldPrice);
    }
    if (discountType && (discountPercent <= 0 || discountPercent > 90)) {
      throw DomainError('VALIDATION', 'قیمت قبلی باید از قیمت فعلی بیشتر باشد');
    }
    var p = {
      id: data.id || uuid(),
      name: String(data.name).trim(),
      sku: String(data.sku || '').trim(),
      barcode: String(data.barcode || '').trim(),
      category: String(data.category || '').trim(),
      brand: String(data.brand || '').trim(),
      unit: String(data.unit || 'عدد').trim() || 'عدد',
      purchasePrice: purchasePrice,   // latest known purchase price (private)
      salePrice: salePrice,
      retailPrice: retailPrice,       // consumer price; null = «ثبت نشده»
      packUnit: packUnit, packCount: packCount,
      packSalePrice: (data.packSalePrice === undefined || data.packSalePrice === null || data.packSalePrice === '')
        ? null : moneyNonNeg(data.packSalePrice, 'قیمت فروش واحد اصلی'),
      packRetailPrice: (data.packRetailPrice === undefined || data.packRetailPrice === null || data.packRetailPrice === '')
        ? null : moneyNonNeg(data.packRetailPrice, 'قیمت مصرف‌کننده واحد اصلی'),
      oldPrice: oldPrice,
      discountType: discountType, discountPercent: discountPercent,
      // true when discountPercent was derived from oldPrice > salePrice
      discountFromOld: !!(discountType && oldPrice != null && oldPrice > salePrice && salePrice > 0),
      discountStart: discountType ? (data.discountStart || null) : null,
      discountEnd: discountType ? (data.discountEnd || null) : null,
      discountMaxQty: discountType ? Math.max(0, Math.round(Number(data.discountMaxQty) || 0)) : 0,
      discountMinOrder: discountType ? moneyNonNeg(data.discountMinOrder, 'حداقل مبلغ سفارش تخفیف') : 0,
      avgCost: purchasePrice,         // weighted moving average cost
      minStock: Math.max(0, Math.round(Number(data.minStock) || 0)),
      location: String(data.location || '').trim(),
      description: String(data.description || '').trim(),
      active: data.active !== false,
      isSample: !!data.isSample,
      imageIds: Array.isArray(data.imageIds) ? data.imageIds.slice() : [],
      mainImageId: data.mainImageId || null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      deletedAt: null
    };
    state.products.push(p);
    ensureLists(state);
    [['categories', p.category], ['brands', p.brand],
     ['locations', p.location], ['units', p.unit], ['units', p.packUnit]].forEach(function (pair) {
      var v = normListValue(pair[1]);
      if (v && !state.lists[pair[0]].some(function (x) { return normListValue(x) === v; })) {
        state.lists[pair[0]].push(v);
      }
    });
    return { product: p };
  }

  // Atomic product + initial stock in one operation/one save.
  function addProductWithStock(state, data, initialQty, location, operationId) {
    var qty = Math.round(Number(initialQty) || 0);
    if (qty < 0) throw DomainError('VALIDATION', 'موجودی اولیه نمی‌تواند منفی باشد');
    var res = addProduct(state, data, null);
    if (qty > 0) {
      appendLedger(state, {
        productId: res.product.id, kind: 'in',
        physicalDelta: qty, reservedDelta: 0,
        location: normListValue(location) || res.product.location || DEFAULT_WAREHOUSE,
        reason: 'موجودی اولیه', refType: 'manual', refId: null,
        operationId: operationId || null
      });
    }
    ensureLists(state);
    return res;
  }

  function updateProduct(state, id, patch, operationId) {
    var p = findById(state.products, id);
    if (!alive(p)) throw DomainError('NOT_FOUND', 'کالا پیدا نشد');
    if (patch.name !== undefined && !String(patch.name).trim()) {
      throw DomainError('VALIDATION', 'نام کالا الزامی است');
    }
    var oldPurchasePrice = intMoney(p.purchasePrice);
    var oldSaleBefore = intMoney(p.salePrice);
    var oldOldPrice = p.oldPrice == null ? null : intMoney(p.oldPrice);
    var wasDerived = p.discountFromOld === true ||
      (p.discountFromOld === undefined && !!p.discountType && oldOldPrice != null &&
        oldOldPrice > oldSaleBefore && oldSaleBefore > 0);
    var fields = ['name', 'sku', 'barcode', 'category', 'brand', 'unit',
      'location', 'description'];
    fields.forEach(function (f) {
      if (patch[f] !== undefined) p[f] = String(patch[f]).trim();
    });
    if (patch.salePrice !== undefined) p.salePrice = moneyNonNeg(patch.salePrice, 'قیمت فروش');
    if (patch.purchasePrice !== undefined) {
      p.purchasePrice = moneyNonNeg(patch.purchasePrice, 'قیمت خرید');
      // Bug 1: a manual purchase-price edit also fixes the cost basis when
      // avgCost carries no real purchase history (never received a purchase,
      // avgCost is 0, or avgCost simply mirrors the old purchase price).
      // A genuine weighted average from received purchases is kept.
      if (p.purchasePrice !== oldPurchasePrice) {
        var hasHistory = (state.purchases || []).some(function (pu) {
          return pu && pu.status === 'received' && !pu.deletedAt &&
            (pu.lines || []).some(function (l) { return l.productId === p.id; });
        });
        var avg = Number(p.avgCost) || 0;
        if (!hasHistory || avg <= 0 || Math.round(avg) === oldPurchasePrice) {
          p.avgCost = p.purchasePrice;
        }
      }
    }
    if (patch.retailPrice !== undefined) {
      p.retailPrice = (patch.retailPrice === null || patch.retailPrice === '')
        ? null : moneyNonNeg(patch.retailPrice, 'قیمت مصرف‌کننده');
    }
    if (patch.packUnit !== undefined) p.packUnit = String(patch.packUnit).trim();
    if (patch.packCount !== undefined) {
      p.packCount = Math.max(0, Math.round(Number(patch.packCount) || 0));
      if (p.packCount > 0 && p.packCount < 2) throw DomainError('VALIDATION', 'تعداد داخل واحد اصلی باید حداقل ۲ باشد');
      if (p.packCount > 1 && !p.packUnit) throw DomainError('VALIDATION', 'واحد اصلی (مثلاً کارتن) را انتخاب کنید');
      if (!p.packCount) p.packUnit = '';
    }
    ['packSalePrice', 'packRetailPrice'].forEach(function (f) {
      if (patch[f] !== undefined) {
        p[f] = (patch[f] === null || patch[f] === '') ? null : moneyNonNeg(patch[f], 'قیمت واحد اصلی');
      }
    });
    if (patch.discountType !== undefined) {
      p.discountType = DISCOUNT_LABELS[patch.discountType] ? patch.discountType : '';
      if (!p.discountType) { p.discountPercent = 0; p.discountStart = null; p.discountEnd = null; p.discountMaxQty = 0; p.discountMinOrder = 0; }
    }
    if (patch.oldPrice !== undefined) {
      p.oldPrice = (patch.oldPrice === null || patch.oldPrice === '')
        ? null : moneyNonNeg(patch.oldPrice, 'قیمت قبلی');
      if (!p.discountType && p.oldPrice != null && p.oldPrice > intMoney(p.salePrice) && intMoney(p.salePrice) > 0) {
        p.discountType = 'special';
      }
    }
    if (patch.discountPercent !== undefined && p.discountType) {
      p.discountPercent = Math.round(Number(patch.discountPercent) || 0);
      if (p.oldPrice != null && p.oldPrice > intMoney(p.salePrice) && intMoney(p.salePrice) > 0) {
        p.discountPercent = Math.round((p.oldPrice - intMoney(p.salePrice)) * 100 / p.oldPrice);
      }
      if (p.discountPercent <= 0 || p.discountPercent > 90) throw DomainError('VALIDATION', 'قیمت قبلی باید از قیمت فعلی بیشتر باشد');
    }
    // Bug 2: re-derive the oldPrice discount after any price change, and drop
    // it (no ghost discount) once oldPrice is cleared or not above salePrice.
    var curSale = intMoney(p.salePrice);
    var oldNow = p.oldPrice == null ? null : intMoney(p.oldPrice);
    if (oldNow != null && oldNow > curSale && curSale > 0) {
      if (!p.discountType) p.discountType = 'special';
      p.discountPercent = Math.round((oldNow - curSale) * 100 / oldNow);
      p.discountFromOld = true;
      if (p.discountPercent <= 0 || p.discountPercent > 90) throw DomainError('VALIDATION', 'قیمت قبلی باید از قیمت فعلی بیشتر باشد');
    } else {
      if (oldNow != null) p.oldPrice = null; // an old price not above the current one is meaningless
      if (wasDerived && p.discountType &&
          !(patch.discountPercent !== undefined && Math.round(Number(patch.discountPercent) || 0) > 0)) {
        p.discountType = ''; p.discountPercent = 0; p.discountStart = null;
        p.discountEnd = null; p.discountMaxQty = 0; p.discountMinOrder = 0;
      }
      p.discountFromOld = false;
    }
    if (patch.discountStart !== undefined) p.discountStart = p.discountType ? (patch.discountStart || null) : null;
    if (patch.discountEnd !== undefined) p.discountEnd = p.discountType ? (patch.discountEnd || null) : null;
    if (patch.discountMaxQty !== undefined) p.discountMaxQty = p.discountType ? Math.max(0, Math.round(Number(patch.discountMaxQty) || 0)) : 0;
    if (patch.discountMinOrder !== undefined) p.discountMinOrder = p.discountType ? moneyNonNeg(patch.discountMinOrder, 'حداقل مبلغ سفارش تخفیف') : 0;
    if (patch.minStock !== undefined) p.minStock = Math.max(0, Math.round(Number(patch.minStock) || 0));
    if (patch.active !== undefined) p.active = !!patch.active;
    if (patch.imageIds !== undefined) p.imageIds = patch.imageIds.slice();
    if (patch.mainImageId !== undefined) p.mainImageId = patch.mainImageId;
    p.updatedAt = nowIso();
    return { product: p };
  }

  function softDeleteProduct(state, id, operationId) {
    var p = findById(state.products, id);
    if (!p) throw DomainError('NOT_FOUND', 'کالا پیدا نشد');
    p.deletedAt = nowIso();
    p.updatedAt = p.deletedAt;
    return { product: p };
  }

  // ----------------------------------------------------------------- ledger
  // Ledger entry: {id, productId, kind, physicalDelta, reservedDelta,
  //                reason, refType, refId, operationId, createdAt}
  // kinds: 'in' | 'out' | 'adjust' | 'reserve' | 'release' | 'return'
  function appendLedger(state, entry) {
    entry.id = entry.id || uuid();
    entry.createdAt = entry.createdAt || nowIso();
    entry.location = normListValue(entry.location) || DEFAULT_WAREHOUSE;
    state.ledger.push(entry);
    return entry;
  }
  function entryLocation(e) { return normListValue(e.location) || DEFAULT_WAREHOUSE; }

  function stockFigures(state, productId, location) {
    var physical = 0, reserved = 0;
    var loc = location ? normListValue(location) : null;
    for (var i = 0; i < state.ledger.length; i++) {
      var e = state.ledger[i];
      if (e.productId !== productId) continue;
      if (loc && entryLocation(e) !== loc) continue;
      physical += e.physicalDelta || 0;
      reserved += e.reservedDelta || 0;
    }
    return { physical: physical, reserved: reserved, available: physical - reserved };
  }
  function stockFiguresByLocation(state, productId) {
    var map = {};
    state.ledger.forEach(function (e) {
      if (e.productId !== productId) return;
      var loc = entryLocation(e);
      if (!map[loc]) map[loc] = { physical: 0, reserved: 0, available: 0 };
      map[loc].physical += e.physicalDelta || 0;
      map[loc].reserved += e.reservedDelta || 0;
    });
    Object.keys(map).forEach(function (k) { map[k].available = map[k].physical - map[k].reserved; });
    return map;
  }
  function stockFiguresAll(state, location) {
    var map = {};
    var loc = location ? normListValue(location) : null;
    for (var i = 0; i < state.ledger.length; i++) {
      var e = state.ledger[i];
      if (loc && entryLocation(e) !== loc) continue;
      var f = map[e.productId];
      if (!f) f = map[e.productId] = { physical: 0, reserved: 0, available: 0 };
      f.physical += e.physicalDelta || 0;
      f.reserved += e.reservedDelta || 0;
    }
    Object.keys(map).forEach(function (k) {
      map[k].available = map[k].physical - map[k].reserved;
    });
    return map;
  }
  var ZERO_FIGURES = { physical: 0, reserved: 0, available: 0 };
  function figuresOf(map, productId) { return map[productId] || ZERO_FIGURES; }

  function adjustStockAt(state, productId, qty, reason, location, operationId) {
    var p = findById(state.products, productId);
    if (!alive(p)) throw DomainError('NOT_FOUND', 'کالا پیدا نشد');
    qty = Math.round(Number(qty) || 0);
    if (qty === 0) throw DomainError('VALIDATION', 'تعداد نمی‌تواند صفر باشد');
    var loc = normListValue(location) || DEFAULT_WAREHOUSE;
    var fig = stockFigures(state, productId, loc);
    if (!state.settings.allowNegativeStock && fig.physical + qty < fig.reserved) {
      throw DomainError('NEGATIVE_STOCK',
        'موجودی فیزیکی «' + p.name + '» در «' + loc + '» نمی‌تواند از مقدار رزروشده (' +
        faDigits(fig.reserved) + ') کمتر شود؛ موجودی فعلی این انبار ' + faDigits(fig.physical) + ' است');
    }
    appendLedger(state, {
      productId: productId, kind: qty > 0 ? 'in' : 'adjust',
      physicalDelta: qty, reservedDelta: 0, location: loc,
      reason: reason || (qty > 0 ? 'ورود دستی' : 'اصلاح موجودی'),
      refType: 'manual', refId: null, operationId: operationId || null
    });
    ensureLists(state);
    return { figures: stockFigures(state, productId), locationFigures: stockFigures(state, productId, loc) };
  }
  function adjustStock(state, productId, qty, reason, operationId) {
    return adjustStockAt(state, productId, qty, reason, DEFAULT_WAREHOUSE, operationId);
  }
  function bulkAdjustStock(state, data, operationId) {
    var loc = normListValue(data && data.location) || DEFAULT_WAREHOUSE;
    var direction = data && data.direction === 'out' ? 'out' : 'in';
    var merged = {};
    ((data && data.lines) || []).forEach(function (l) {
      var qty = Math.round(Number(l.qty) || 0);
      if (qty === 0) return;
      if (qty < 0) throw DomainError('VALIDATION', 'تعداد نمی‌تواند منفی باشد');
      merged[l.productId] = (merged[l.productId] || 0) + qty;
    });
    var pids = Object.keys(merged);
    if (!pids.length) throw DomainError('VALIDATION', 'حداقل برای یک کالا تعداد وارد کنید');
    var planned = pids.map(function (pid) {
      var p = findById(state.products, pid);
      if (!alive(p)) throw DomainError('NOT_FOUND', 'یکی از کالاها پیدا نشد');
      var delta = direction === 'in' ? merged[pid] : -merged[pid];
      var fig = stockFigures(state, pid, loc);
      if (!state.settings.allowNegativeStock && fig.physical + delta < fig.reserved) {
        throw DomainError('NEGATIVE_STOCK',
          'موجودی «' + p.name + '» در «' + loc + '» کافی نیست؛ فیزیکی ' + faDigits(fig.physical) +
          '، رزروشده ' + faDigits(fig.reserved) + '، قابل خروج ' + faDigits(fig.available));
      }
      return { product: p, qty: merged[pid], delta: delta };
    });
    planned.forEach(function (row) {
      appendLedger(state, {
        productId: row.product.id, kind: direction === 'in' ? 'in' : 'adjust',
        physicalDelta: row.delta, reservedDelta: 0, location: loc,
        reason: (data && data.reason) || (direction === 'in' ? 'ورود گروهی' : 'خروج گروهی'),
        refType: 'bulk', refId: null, operationId: operationId || null
      });
    });
    ensureLists(state);
    return { location: loc, direction: direction,
      applied: planned.map(function (row) {
        return { productId: row.product.id, name: row.product.name, qty: row.qty,
          figures: stockFigures(state, row.product.id, loc) };
      }) };
  }

  // -------------------------------------------------------------- customers
  function addCustomer(state, data, operationId) {
    if (!data || !String(data.name || '').trim()) {
      throw DomainError('VALIDATION', 'نام مشتری الزامی است');
    }
    rejectDuplicateId(state.customers, data.id, 'مشتری');
    var c = {
      id: data.id || uuid(),
      name: String(data.name).trim(),
      phone: String(data.phone || '').trim(),
      address: String(data.address || '').trim(),
      note: String(data.note || '').trim(),
      discountPercent: Math.min(90, Math.max(0, Math.round(Number(data.discountPercent) || 0))),
      createdAt: nowIso(), updatedAt: nowIso(), deletedAt: null
    };
    state.customers.push(c);
    return { customer: c };
  }

  function updateCustomer(state, id, patch, operationId) {
    var c = findById(state.customers, id);
    if (!alive(c)) throw DomainError('NOT_FOUND', 'مشتری پیدا نشد');
    ['name', 'phone', 'address', 'note'].forEach(function (f) {
      if (patch[f] !== undefined) c[f] = String(patch[f]).trim();
    });
    if (patch.discountPercent !== undefined) {
      c.discountPercent = Math.min(90, Math.max(0,
        Math.round(Number(String(patch.discountPercent).replace(/[^0-9.]/g, '')) || 0)));
    }
    c.updatedAt = nowIso();
    return { customer: c };
  }

  function softDeleteCustomer(state, id, operationId) {
    var c = findById(state.customers, id);
    if (!c) throw DomainError('NOT_FOUND', 'مشتری پیدا نشد');
    c.deletedAt = nowIso();
    return { customer: c };
  }

  // kind: 'payment' (customer paid us, reduces balance)
  //       'debt-adjust' (manual balance change; amount signed, + increases debt)
  function recordPayment(state, data, operationId) {
    var c = findById(state.customers, data.customerId);
    if (!alive(c)) throw DomainError('NOT_FOUND', 'مشتری پیدا نشد');
    if (data.orderId) {
      var payOrder = findById(state.orders, data.orderId);
      if (!payOrder) throw DomainError('NOT_FOUND', 'سفارش مربوط به پرداخت پیدا نشد');
      if (payOrder.customerId !== data.customerId) {
        throw DomainError('VALIDATION', 'این سفارش متعلق به مشتری دیگری است؛ پرداخت ثبت نشد');
      }
    }
    var amount = intMoney(data.amount);
    if (data.kind !== 'debt-adjust' && amount <= 0) {
      throw DomainError('VALIDATION', 'مبلغ پرداخت باید بیشتر از صفر باشد');
    }
    if (amount === 0) throw DomainError('VALIDATION', 'مبلغ نمی‌تواند صفر باشد');
    var pay = {
      id: uuid(), customerId: data.customerId, orderId: data.orderId || null,
      amount: amount, kind: data.kind === 'debt-adjust' ? 'debt-adjust' : 'payment',
      note: String(data.note || '').trim(),
      createdAt: nowIso(), operationId: operationId || null, deletedAt: null
    };
    state.payments.push(pay);
    return { payment: pay };
  }

  // Balance = completed order totals - payments + debt adjustments.
  // Returned/cancelled/draft/confirmed orders do not create debt.
  function orderPaidAmount(o) { return Math.max(0, intMoney(o.paidAmount)); }
  function orderRemaining(state, o) {
    var paid = orderPaidAmount(o);
    (state.payments || []).forEach(function (pay) {
      if (pay.orderId === o.id && pay.kind === 'payment' && !pay.deletedAt) paid += pay.amount;
    });
    return o.total - returnsAmount(o) - paid;
  }
  function customerCheques(state, customerId) {
    return state.orders.filter(function (o) {
      return o.customerId === customerId && o.status === 'completed' && !o.deletedAt &&
        o.paymentType === 'cheque' && o.cheque && orderRemaining(state, o) > 0;
    }).map(function (o) {
      return { order: o, cheque: o.cheque, remaining: orderRemaining(state, o) };
    });
  }
  // Effect of one order on its customer's balance (+ = customer owes).
  // Completed AND fully returned orders: total − returns − paid, so a full
  // return of a paid order leaves the payment as credit, exactly like a
  // partial return (bug 3). Draft/confirmed/cancelled orders create no debt,
  // but money already taken on them stays as customer credit (bug 4).
  function orderBalanceEffect(o) {
    if (!o || o.deletedAt) return 0;
    if (o.status === 'completed' || o.status === 'returned') {
      return o.total - returnsAmount(o) - orderPaidAmount(o);
    }
    return -orderPaidAmount(o);
  }
  function customerBalance(state, customerId) {
    var total = 0;
    state.orders.forEach(function (o) {
      if (o.customerId === customerId) total += orderBalanceEffect(o);
    });
    state.payments.forEach(function (p) {
      if (p.customerId !== customerId || p.deletedAt) return;
      if (p.kind === 'payment') total -= p.amount;
      else total += p.amount; // debt-adjust, signed
    });
    return total;
  }

  function customerStats(state, customerId) {
    var orders = state.orders.filter(function (o) {
      return o.customerId === customerId && !o.deletedAt;
    });
    var completed = orders.filter(function (o) { return o.status === 'completed'; });
    var totalPurchases = completed.reduce(function (s, o) { return s + o.total; }, 0);
    var totalPaid = state.payments
      .filter(function (p) { return p.customerId === customerId && p.kind === 'payment' && !p.deletedAt; })
      .reduce(function (s, p) { return s + p.amount; }, 0) +
      orders.reduce(function (s, o) { return s + orderPaidAmount(o); }, 0);
    return {
      orders: orders, orderCount: completed.length,
      totalPurchases: totalPurchases, totalPaid: totalPaid,
      balance: customerBalance(state, customerId),
      cheques: customerCheques(state, customerId)
    };
  }

  // ----------------------------------------------------------------- orders
  // Line: {productId, qty, unitPrice (snapshot), unitCost (snapshot at completion),
  //        lineDiscount}
  function orderTotals(lines, orderDiscount, extraCost) {
    var subtotal = 0, lineDiscounts = 0, itemCount = 0;
    lines.forEach(function (l) {
      subtotal += lineGross(l);
      lineDiscounts += l.lineDiscount || 0;
      itemCount += l.qty;
    });
    orderDiscount = intMoney(orderDiscount);
    extraCost = intMoney(extraCost);
    var total = subtotal - lineDiscounts - orderDiscount + extraCost;
    return {
      subtotal: subtotal, lineDiscounts: lineDiscounts,
      orderDiscount: orderDiscount, extraCost: extraCost,
      total: total, itemCount: itemCount, distinctCount: lines.length
    };
  }

  // Consumer (retail) comparison total, phase 1: Σ retailPriceSnapshot × qty.
  // Display-only: computable:false when ANY line lacks a recorded snapshot —
  // the UI then shows «قابل محاسبه نیست», never a partial sum. This total
  // must never feed orderTotals, debt, payments, cheques, returns or profit.
  function retailTotals(lines) {
    var total = 0, computable = true;
    (lines || []).forEach(function (l) {
      if (!l || l.retailPriceSnapshot == null) { computable = false; return; }
      total += l.qty * l.retailPriceSnapshot;
    });
    return { computable: computable, retailTotal: computable ? total : null };
  }

  // Shopkeeper's approximate per-unit profit before discounts:
  // retailPriceSnapshot − unitPrice (unitPrice = the shopkeeper's effective
  // purchase price). Percentage shown as markup on that purchase price:
  // (retail − wholesale) ÷ wholesale × 100, titled
  // «درصد سود روی قیمت خرید شما». Not computable when the line has no retail
  // snapshot or the unit price is zero/absent; negative difference means the
  // shopkeeper would sell below their price and is surfaced as a warning.
  function shopkeeperProfit(line) {
    var l = line || {};
    var retail = l.retailSellUnitPrice != null ? l.retailSellUnitPrice : l.retailPriceSnapshot;
    var price = l.sellUnitPrice != null ? l.sellUnitPrice : l.unitPrice;
    if (retail == null || !(price > 0)) {
      return { computable: false, amount: null, markupPercent: null };
    }
    var amount = retail - price;
    return {
      computable: true, amount: amount,
      markupPercent: Math.round((amount / price) * 100)
    };
  }

  function normalizeLines(state, lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw DomainError('VALIDATION', 'سفارش باید حداقل یک قلم داشته باشد');
    }
    var first = normalizeLinesPass(state, lines, {});
    // Bug 6: a product discount whose minimum order is not met is simply not
    // applied (the order is still allowed). Threshold = list-price subtotal.
    var listSubtotal = first.reduce(function (sum, l) {
      return sum + (l.listSellUnitPrice != null && l.sellQty != null
        ? l.sellQty * l.listSellUnitPrice : lineGross(l));
    }, 0);
    var drop = {}, any = false;
    first.forEach(function (l, i) {
      if (l.discountMinOrder > 0 && listSubtotal < l.discountMinOrder) { drop[i] = true; any = true; }
    });
    return any ? normalizeLinesPass(state, lines, drop) : first;
  }
  function normalizeLinesPass(state, lines, noDiscount) {
    return lines.map(function (l, idx) {
      var p = findById(state.products, l.productId);
      if (!alive(p)) throw DomainError('NOT_FOUND', 'یکی از کالاهای سفارش پیدا نشد');
      // Input qty is in the SELL unit (تک or کارتن); stored qty is always
      // BASE units so ledger/stock/history never need conversion.
      var sellQty = Math.round(Number(l.qty) || 0);
      if (sellQty <= 0) throw DomainError('VALIDATION', 'تعداد هر قلم باید بیشتر از صفر باشد');
      var q = lineQuote(p, l.sellUnit === 'pack' ? 'pack' : 'base', sellQty, null, state,
        noDiscount[idx] ? { noProductDiscount: true } : null);
      var info = q.info;
      var baseQty = sellQty * info.factor;
      var explicit = l.unitPrice !== undefined && l.unitPrice !== null && l.sellUnit === undefined;
      var listSell = info.listPrice;
      var sellUnitPrice, lineTotal, disc = null;
      if (explicit) {
        sellUnitPrice = moneyNonNeg(l.unitPrice, 'قیمت واحد');
        listSell = sellUnitPrice;
        lineTotal = sellQty * sellUnitPrice;
      } else {
        disc = info.discount;
        sellUnitPrice = q.sellUnitPrice;
        lineTotal = q.lineTotal; // == sellQty × sellUnitPrice (bug 7)
      }
      var lineDiscount = moneyNonNeg(l.lineDiscount, 'تخفیف قلم');
      if (lineDiscount > lineTotal) {
        throw DomainError('VALIDATION', 'تخفیف قلم نمی‌تواند از مبلغ همان قلم بیشتر باشد');
      }
      return {
        productId: l.productId, qty: baseQty,
        sellQty: sellQty, sellUnit: info.sellUnit,
        sellUnitLabel: info.unitLabel, packLabel: info.packLabel,
        sellUnitPrice: sellUnitPrice, listSellUnitPrice: listSell,
        lineTotal: lineTotal,
        discountType: disc ? disc.type : '',
        discountPercent: disc ? disc.percent : 0,
        discountLabel: disc ? disc.label : '',
        discountMinOrder: disc ? disc.minOrder : 0,
        discountedQty: disc ? q.discountedQty : 0,
        // Per-base-unit effective price (legacy field; totals use lineTotal).
        unitPrice: baseQty ? Math.round(lineTotal / baseQty) : sellUnitPrice,
        retailPriceSnapshot: p.retailPrice != null ? p.retailPrice : null,
        retailSellUnitPrice: info.retailPrice,
        unitCost: null,
        lineDiscount: lineDiscount
      };
    });
  }

  function validateOrderAmounts(lines, orderDiscount, extraCost) {
    var t = orderTotals(lines,
      moneyNonNeg(orderDiscount, 'تخفیف سفارش'),
      moneyNonNeg(extraCost, 'هزینه اضافی'));
    if (t.orderDiscount > t.subtotal - t.lineDiscounts) {
      throw DomainError('VALIDATION', 'تخفیف سفارش نمی‌تواند از جمع اقلام بیشتر باشد');
    }
    var listSubtotal = lines.reduce(function (sum, l) {
      return sum + (l.listSellUnitPrice != null && l.sellQty != null
        ? l.sellQty * l.listSellUnitPrice : lineGross(l));
    }, 0);
    // Bug 6: minimum-order discounts are handled in normalizeLines (the
    // discount is dropped, the order is not blocked). listSubtotal kept for
    // reference only.
    void listSubtotal;
    return t;
  }
  function validateCustomerRef(state, customerId) {
    if (customerId == null || customerId === '') return null;
    var c = findById(state.customers, customerId);
    if (!alive(c)) throw DomainError('NOT_FOUND', 'مشتری سفارش پیدا نشد');
    return customerId;
  }

  var PAYMENT_TYPES = { cash: 1, credit: 1, cheque: 1 };
  function normalizeCheque(data, total, paidAmount) {
    if (!data) return null;
    var due = Math.max(0, total - paidAmount);
    var amount = data.amount !== undefined && data.amount !== null && data.amount !== ''
      ? moneyNonNeg(data.amount, 'مبلغ چک') : due;
    if (amount > due) {
      throw DomainError('VALIDATION', 'مبلغ چک نمی‌تواند از مانده‌ی سفارش (' + faDigits(due) + ' تومان) بیشتر باشد');
    }
    return {
      number: String(data.number || '').trim(),
      bank: String(data.bank || '').trim(),
      dueDate: data.dueDate || null,
      amount: amount
    };
  }
  function normalizeOrderMeta(state, data, total, existing) {
    var paymentType = data.paymentType !== undefined ? data.paymentType
      : (existing ? existing.paymentType : 'credit');
    if (!PAYMENT_TYPES[paymentType]) {
      throw DomainError('VALIDATION', 'نوع پرداخت نامعتبر است');
    }
    var paidAmount = data.paidAmount !== undefined && data.paidAmount !== null
      ? moneyNonNeg(data.paidAmount, 'مبلغ پرداخت‌شده')
      : (existing ? orderPaidAmount(existing) : 0);
    if (paidAmount > total) {
      throw DomainError('VALIDATION', 'مبلغ پرداخت‌شده نمی‌تواند از مبلغ نهایی سفارش بیشتر باشد');
    }
    var cheque = null;
    if (paymentType === 'cheque') {
      cheque = normalizeCheque(
        data.cheque !== undefined ? data.cheque : (existing && existing.cheque), total, paidAmount);
    }
    return {
      warehouse: normListValue(data.warehouse !== undefined ? data.warehouse
        : (existing && existing.warehouse)) || DEFAULT_WAREHOUSE,
      orderDate: data.orderDate !== undefined ? (data.orderDate || nowIso())
        : (existing ? existing.orderDate : nowIso()),
      deliveryDate: data.deliveryDate !== undefined ? (data.deliveryDate || null)
        : (existing ? existing.deliveryDate : null),
      paymentType: paymentType, paidAmount: paidAmount, cheque: cheque
    };
  }
  // Registration rules the UI enforces: customer, product and quantity are
  // required; everything else is optional.
  function validateOrderRegistration(state, data) {
    if (!data || !data.customerId) {
      throw DomainError('VALIDATION', 'نام مشتری الزامی است');
    }
    validateCustomerRef(state, data.customerId);
    if (!Array.isArray(data.lines) || !data.lines.length) {
      throw DomainError('VALIDATION', 'حداقل یک کالا به سفارش اضافه کنید');
    }
    data.lines.forEach(function (l) {
      if (!l.productId) throw DomainError('VALIDATION', 'کالای سفارش را انتخاب کنید');
      if (!(Math.round(Number(l.qty) || 0) > 0)) {
        throw DomainError('VALIDATION', 'مقدار کالا الزامی است');
      }
    });
    return true;
  }

  function createOrder(state, data, operationId) {
    rejectDuplicateId(state.orders, data.id, 'سفارش');
    var customerId = validateCustomerRef(state, data.customerId);
    var lines = normalizeLines(state, data.lines);
    var t = validateOrderAmounts(lines, data.orderDiscount, data.extraCost);
    var meta = normalizeOrderMeta(state, data, t.total, null);
    var o = {
      id: data.id || uuid(),
      customerId: customerId, // null = legacy walk-in (UI requires a customer)
      returns: [],
      status: 'draft',
      lines: lines,
      warehouse: meta.warehouse, orderDate: meta.orderDate,
      deliveryDate: meta.deliveryDate, paymentType: meta.paymentType,
      paidAmount: meta.paidAmount, cheque: meta.cheque,
      subtotal: t.subtotal, lineDiscounts: t.lineDiscounts,
      orderDiscount: t.orderDiscount, extraCost: t.extraCost, total: t.total,
      note: String(data.note || '').trim(),
      createdAt: nowIso(), updatedAt: nowIso(),
      confirmedAt: null, completedAt: null, cancelledAt: null, returnedAt: null,
      deletedAt: null
    };
    state.orders.push(o);
    ensureLists(state);
    return { order: o };
  }

  function updateDraftOrder(state, id, data, operationId) {
    var o = findById(state.orders, id);
    if (!alive(o)) throw DomainError('NOT_FOUND', 'سفارش پیدا نشد');
    if (o.status !== 'draft') throw DomainError('INVALID_STATE', 'فقط پیش‌نویس قابل ویرایش است');
    var newLines = data.lines ? normalizeLines(state, data.lines) : o.lines;
    var newCustomerId = data.customerId !== undefined
      ? validateCustomerRef(state, data.customerId) : o.customerId;
    var t = validateOrderAmounts(newLines,
      data.orderDiscount !== undefined ? data.orderDiscount : o.orderDiscount,
      data.extraCost !== undefined ? data.extraCost : o.extraCost);
    var meta = normalizeOrderMeta(state, data, t.total, o);
    o.lines = newLines;
    o.customerId = newCustomerId;
    o.warehouse = meta.warehouse; o.orderDate = meta.orderDate;
    o.deliveryDate = meta.deliveryDate; o.paymentType = meta.paymentType;
    o.paidAmount = meta.paidAmount; o.cheque = meta.cheque;
    if (data.note !== undefined) o.note = String(data.note).trim();
    o.subtotal = t.subtotal; o.lineDiscounts = t.lineDiscounts;
    o.orderDiscount = t.orderDiscount; o.extraCost = t.extraCost; o.total = t.total;
    o.updatedAt = nowIso();
    return { order: o };
  }

  function checkAvailability(state, order) {
    if (state.settings.allowNegativeStock) return;
    // Aggregate per product in case a product appears on multiple lines.
    var need = {};
    order.lines.forEach(function (l) { need[l.productId] = (need[l.productId] || 0) + l.qty; });
    var warehouse = normListValue(order.warehouse) || DEFAULT_WAREHOUSE;
    var figures = stockFiguresAll(state, warehouse);
    // If this order already holds a reservation, its own reserved qty is
    // available to itself when completing.
    var ownReserved = {};
    if (order.status === 'confirmed') {
      state.ledger.forEach(function (e) {
        if (e.refType === 'order' && e.refId === order.id) {
          ownReserved[e.productId] = (ownReserved[e.productId] || 0) + (e.reservedDelta || 0);
        }
      });
    }
    Object.keys(need).forEach(function (pid) {
      var fig = figuresOf(figures, pid);
      var avail = fig.available + (ownReserved[pid] || 0);
      if (avail < need[pid]) {
        var p = findById(state.products, pid);
        throw DomainError('OVERSELL',
          'موجودی قابل فروش «' + (p ? p.name : pid) + '» در «' + warehouse +
          '» کافی نیست؛ قابل فروش این انبار ' + faDigits(avail) + ' ' + (p ? p.unit : '') +
          ' است و سفارش ' + faDigits(need[pid]) + ' می‌خواهد');
      }
    });
  }

  function confirmOrder(state, id, operationId) {
    var o = findById(state.orders, id);
    if (!alive(o)) throw DomainError('NOT_FOUND', 'سفارش پیدا نشد');
    if (o.status !== 'draft') throw DomainError('INVALID_STATE', 'فقط پیش‌نویس قابل تأیید است');
    checkAvailability(state, o);
    o.lines.forEach(function (l) {
      appendLedger(state, {
        productId: l.productId, kind: 'reserve',
        physicalDelta: 0, reservedDelta: l.qty,
        location: o.warehouse || DEFAULT_WAREHOUSE,
        reason: 'رزرو سفارش', refType: 'order', refId: o.id,
        operationId: operationId || null
      });
    });
    o.status = 'confirmed';
    o.confirmedAt = nowIso();
    o.updatedAt = o.confirmedAt;
    return { order: o };
  }

  function completeOrder(state, id, operationId) {
    var o = findById(state.orders, id);
    if (!alive(o)) throw DomainError('NOT_FOUND', 'سفارش پیدا نشد');
    if (o.status !== 'draft' && o.status !== 'confirmed') {
      throw DomainError('INVALID_STATE', 'این سفارش قابل تکمیل نیست');
    }
    checkAvailability(state, o);
    var wasConfirmed = o.status === 'confirmed';
    o.lines.forEach(function (l) {
      var p = findById(state.products, l.productId);
      // Snapshot cost at sale time (weighted average), rounded to Toman.
      l.unitCost = p ? Math.round(p.avgCost) : 0;
      // Admin-only reference of the product's last purchase price at
      // completion (schema v3). Kept in data for management/reports; never a
      // display field and never a profit base — unitCost stays the only
      // accounting cost.
      l.purchasePriceSnapshot = p ? p.purchasePrice : 0;
      appendLedger(state, {
        productId: l.productId, kind: 'out',
        physicalDelta: -l.qty,
        reservedDelta: wasConfirmed ? -l.qty : 0,
        location: o.warehouse || DEFAULT_WAREHOUSE,
        reason: 'فروش', refType: 'order', refId: o.id,
        operationId: operationId || null
      });
    });
    if (o.paymentType === 'cash' && !orderPaidAmount(o)) o.paidAmount = o.total;
    o.status = 'completed';
    o.completedAt = nowIso();
    o.updatedAt = o.completedAt;
    return { order: o };
  }

  function cancelOrder(state, id, operationId) {
    var o = findById(state.orders, id);
    if (!alive(o)) throw DomainError('NOT_FOUND', 'سفارش پیدا نشد');
    if (o.status === 'completed') {
      throw DomainError('INVALID_STATE', 'فروش تکمیل‌شده لغو نمی‌شود؛ از مرجوعی استفاده کنید');
    }
    if (o.status === 'cancelled' || o.status === 'returned') {
      throw DomainError('INVALID_STATE', 'این سفارش قبلاً بسته شده است');
    }
    if (o.status === 'confirmed') {
      o.lines.forEach(function (l) {
        appendLedger(state, {
          productId: l.productId, kind: 'release',
          physicalDelta: 0, reservedDelta: -l.qty,
          location: o.warehouse || DEFAULT_WAREHOUSE,
          reason: 'آزادسازی رزرو (لغو سفارش)', refType: 'order', refId: o.id,
          operationId: operationId || null
        });
      });
    }
    o.status = 'cancelled';
    o.cancelledAt = nowIso();
    o.updatedAt = o.cancelledAt;
    return { order: o };
  }

  // --------------------------------------------------------------- returns
  // A return records an entry on order.returns:
  //   {id, createdAt, condition:'healthy'|'defective',
  //    lines:[{productId, qty, unitPrice, unitCost, revenue, costReversed}],
  //    amount (refund to customer), revenueReversed, costReversed}
  // Healthy (سالم) goods go back into physical stock and their cost is
  // reversed. Defective (معیوب) goods are discarded: no restock and the cost
  // stays expensed, so profit shows the loss instead of silently zeroing.
  // Partial-quantity returns are supported; the order flips to 'returned'
  // only when every line has been fully returned.
  function returnsAmount(o) {
    return (o.returns || []).reduce(function (sum, r) { return sum + (r.amount || 0); }, 0);
  }
  function returnedQtyByProduct(o) {
    var map = {};
    (o.returns || []).forEach(function (r) {
      (r.lines || []).forEach(function (l) {
        map[l.productId] = (map[l.productId] || 0) + l.qty;
      });
    });
    return map;
  }
  // options: true/false (legacy restock flag) or
  //          {condition:'healthy'|'defective', lines:[{productId, qty}]}
  // Without lines, the whole remaining order is returned.
  function returnOrder(state, id, options, operationId) {
    var o = findById(state.orders, id);
    if (!alive(o)) throw DomainError('NOT_FOUND', 'سفارش پیدا نشد');
    if (o.status !== 'completed') {
      throw DomainError('INVALID_STATE', 'فقط فروش تکمیل‌شده قابل مرجوعی است');
    }
    var condition = 'healthy';
    var requested = null;
    if (options === false) condition = 'defective';
    else if (options && typeof options === 'object') {
      condition = options.condition === 'defective' ? 'defective' : 'healthy';
      requested = options.lines || null;
    }
    // Aggregate sold qty per product (a product may appear on several lines;
    // use the first line's price/cost snapshot for the return valuation).
    var sold = {}, snapshot = {};
    o.lines.forEach(function (l) {
      sold[l.productId] = (sold[l.productId] || 0) + l.qty;
      if (!snapshot[l.productId]) snapshot[l.productId] = l;
    });
    var already = returnedQtyByProduct(o);
    var wanted = {};
    if (requested) {
      if (!Array.isArray(requested) || requested.length === 0) {
        throw DomainError('VALIDATION', 'برای مرجوعی حداقل یک قلم انتخاب کنید');
      }
      requested.forEach(function (l) {
        var qty = Math.round(Number(l.qty) || 0);
        if (qty <= 0) throw DomainError('VALIDATION', 'تعداد مرجوعی باید بیشتر از صفر باشد');
        if (!sold[l.productId]) throw DomainError('VALIDATION', 'این کالا در سفارش نیست');
        wanted[l.productId] = (wanted[l.productId] || 0) + qty;
      });
    } else {
      Object.keys(sold).forEach(function (pid) {
        var remaining = sold[pid] - (already[pid] || 0);
        if (remaining > 0) wanted[pid] = remaining;
      });
    }
    Object.keys(wanted).forEach(function (pid) {
      if ((already[pid] || 0) + wanted[pid] > sold[pid]) {
        throw DomainError('VALIDATION', 'تعداد مرجوعی از تعداد فروخته‌شده بیشتر است');
      }
    });
    if (Object.keys(wanted).length === 0) {
      throw DomainError('VALIDATION', 'چیزی برای مرجوعی باقی نمانده است');
    }
    // Revenue reversed per product: proportional share of line discounts and
    // of the order-level discount (allocated by net line value).
    var netTotal = o.subtotal - o.lineDiscounts;
    var entryLines = [], revenueReversed = 0, costReversed = 0;
    Object.keys(wanted).forEach(function (pid) {
      var qty = wanted[pid];
      var gross = 0, lineDisc = 0;
      o.lines.forEach(function (l) {
        if (l.productId !== pid) return;
        gross += lineGross(l);
        lineDisc += l.lineDiscount || 0;
      });
      var share = sold[pid] > 0 ? qty / sold[pid] : 0;
      var net = (gross - lineDisc) * share;
      var orderDiscShare = netTotal > 0 ? o.orderDiscount * (net / netTotal) : 0;
      var revenue = Math.round(net - orderDiscShare);
      var unitCost = snapshot[pid].unitCost || 0;
      var costRev = condition === 'healthy' ? qty * unitCost : 0;
      entryLines.push({
        productId: pid, qty: qty,
        unitPrice: snapshot[pid].unitPrice, unitCost: unitCost,
        revenue: revenue, costReversed: costRev
      });
      revenueReversed += revenue;
      costReversed += costRev;
    });
    var entry = {
      id: uuid(), createdAt: nowIso(), condition: condition,
      lines: entryLines, amount: revenueReversed,
      revenueReversed: revenueReversed, costReversed: costReversed
    };
    if (!Array.isArray(o.returns)) o.returns = [];
    o.returns.push(entry);
    entryLines.forEach(function (l) {
      appendLedger(state, {
        productId: l.productId,
        kind: condition === 'healthy' ? 'return' : 'return-defective',
        physicalDelta: condition === 'healthy' ? l.qty : 0,
        reservedDelta: 0,
        location: o.warehouse || DEFAULT_WAREHOUSE,
        reason: condition === 'healthy' ? 'مرجوعی مشتری (سالم)' : 'مرجوعی معیوب (ضایعات)',
        refType: 'order', refId: o.id, operationId: operationId || null
      });
    });
    var nowReturned = returnedQtyByProduct(o);
    var fullyReturned = Object.keys(sold).every(function (pid) {
      return (nowReturned[pid] || 0) >= sold[pid];
    });
    if (fullyReturned) {
      o.status = 'returned';
      o.returnedAt = nowIso();
      o.returnCondition = condition;
    }
    o.updatedAt = nowIso();
    return { order: o, returnEntry: entry };
  }

  // ------------------------------------------------------ suppliers/purchases
  function addSupplier(state, data, operationId) {
    if (!data || !String(data.name || '').trim()) {
      throw DomainError('VALIDATION', 'نام تأمین‌کننده الزامی است');
    }
    rejectDuplicateId(state.suppliers, data.id, 'تأمین‌کننده');
    var s = {
      id: data.id || uuid(), name: String(data.name).trim(),
      phone: String(data.phone || '').trim(), note: String(data.note || '').trim(),
      createdAt: nowIso(), updatedAt: nowIso(), deletedAt: null
    };
    state.suppliers.push(s);
    return { supplier: s };
  }

  // Purchase lines: {productId, qty, unitPurchasePrice}
  function createPurchase(state, data, operationId) {
    rejectDuplicateId(state.purchases, data.id, 'خرید');
    if (data.supplierId) {
      var supplier = findById(state.suppliers, data.supplierId);
      if (!alive(supplier)) throw DomainError('NOT_FOUND', 'تأمین‌کننده پیدا نشد');
    }
    if (!Array.isArray(data.lines) || data.lines.length === 0) {
      throw DomainError('VALIDATION', 'خرید باید حداقل یک قلم داشته باشد');
    }
    var lines = data.lines.map(function (l) {
      var p = findById(state.products, l.productId);
      if (!alive(p)) throw DomainError('NOT_FOUND', 'یکی از کالاهای خرید پیدا نشد');
      var qty = Math.round(Number(l.qty) || 0);
      if (qty <= 0) throw DomainError('VALIDATION', 'تعداد هر قلم باید بیشتر از صفر باشد');
      return {
        productId: l.productId, qty: qty,
        unitPurchasePrice: moneyNonNeg(l.unitPurchasePrice, 'قیمت خرید واحد')
      };
    });
    var subtotal = lines.reduce(function (s, l) { return s + l.qty * l.unitPurchasePrice; }, 0);
    var discount = moneyNonNeg(data.discount, 'تخفیف خرید');
    var extraCost = moneyNonNeg(data.extraCost, 'هزینه جانبی');
    if (discount > subtotal + extraCost) {
      throw DomainError('VALIDATION', 'تخفیف خرید نمی‌تواند از مبلغ خرید بیشتر باشد');
    }
    var pu = {
      id: data.id || uuid(),
      supplierId: data.supplierId || null,
      warehouse: normListValue(data.warehouse) || DEFAULT_WAREHOUSE,
      invoiceNo: String(data.invoiceNo || '').trim(),
      status: 'draft',
      lines: lines, subtotal: subtotal, discount: discount,
      extraCost: extraCost, total: subtotal - discount + extraCost,
      note: String(data.note || '').trim(),
      createdAt: nowIso(), updatedAt: nowIso(), receivedAt: null, deletedAt: null
    };
    state.purchases.push(pu);
    return { purchase: pu };
  }

  // Receiving a purchase: stock-in via ledger + weighted moving average cost.
  // Extra cost is spread into unit cost proportionally to line value.
  function receivePurchase(state, id, operationId) {
    var pu = findById(state.purchases, id);
    if (!alive(pu)) throw DomainError('NOT_FOUND', 'خرید پیدا نشد');
    if (pu.status !== 'draft') throw DomainError('INVALID_STATE', 'این خرید قبلاً دریافت شده است');
    pu.lines.forEach(function (l) {
      var p = findById(state.products, l.productId);
      if (!p) return;
      var share = pu.subtotal > 0
        ? (l.qty * l.unitPurchasePrice / pu.subtotal) * (pu.extraCost - pu.discount)
        : 0;
      var effectiveUnitCost = l.unitPurchasePrice + share / l.qty;
      var before = stockFigures(state, l.productId).physical;
      var baseQty = Math.max(before, 0);
      var newAvg = (baseQty * p.avgCost + l.qty * effectiveUnitCost) / (baseQty + l.qty);
      p.avgCost = newAvg;
      p.purchasePrice = l.unitPurchasePrice;
      p.updatedAt = nowIso();
      appendLedger(state, {
        productId: l.productId, kind: 'in',
        physicalDelta: l.qty, reservedDelta: 0,
        location: pu.warehouse || DEFAULT_WAREHOUSE,
        reason: 'ورود از خرید', refType: 'purchase', refId: pu.id,
        operationId: operationId || null
      });
    });
    pu.status = 'received';
    pu.receivedAt = nowIso();
    pu.updatedAt = pu.receivedAt;
    return { purchase: pu };
  }

  // ---------------------------------------------------------------- reports
  function completedOrders(state) {
    return state.orders.filter(function (o) { return o.status === 'completed' && !o.deletedAt; });
  }

  function orderProfit(o) {
    var revenue = 0, cost = 0;
    o.lines.forEach(function (l) {
      revenue += lineGross(l) - (l.lineDiscount || 0);
      cost += l.qty * (l.unitCost || 0);
    });
    // Order-level discount reduces profit; extraCost is pass-through (e.g. delivery).
    return revenue - o.orderDiscount - cost;
  }

  // Profit after returns: healthy returns reverse revenue and cost;
  // defective returns reverse revenue only, leaving the lost cost as a loss.
  function orderProfitNet(o) {
    var profit = orderProfit(o);
    (o.returns || []).forEach(function (r) {
      profit -= (r.revenueReversed || 0) - (r.costReversed || 0);
    });
    return profit;
  }

  function salesSummary(state, fromIso, toIso) {
    // Completed orders count net of partial returns; fully returned orders
    // contribute no sales total but keep their profit effect (0 for healthy
    // returns, negative lost cost for defective returns).
    var orders = state.orders.filter(function (o) {
      if (o.deletedAt) return false;
      if (o.status !== 'completed' && o.status !== 'returned') return false;
      // Filter by the user-entered order date; fall back to completion time.
      var d = o.orderDate || o.completedAt;
      if (fromIso && d < fromIso) return false;
      if (toIso && d > toIso) return false;
      return true;
    });
    var total = 0, profit = 0, count = 0;
    orders.forEach(function (o) {
      if (o.status === 'completed') { total += o.total - returnsAmount(o); count++; }
      profit += orderProfitNet(o);
    });
    return { orderCount: count, total: total, grossProfit: profit, orders: orders };
  }

  function bestSellers(state, limit) {
    var byProduct = {};
    function slot(pid) {
      if (!byProduct[pid]) byProduct[pid] = { productId: pid, qty: 0, revenue: 0 };
      return byProduct[pid];
    }
    state.orders.forEach(function (o) {
      if (o.deletedAt || (o.status !== 'completed' && o.status !== 'returned')) return;
      o.lines.forEach(function (l) {
        var b = slot(l.productId);
        b.qty += l.qty;
        b.revenue += lineGross(l) - (l.lineDiscount || 0);
      });
      (o.returns || []).forEach(function (r) {
        (r.lines || []).forEach(function (l) {
          var b = slot(l.productId);
          b.qty -= l.qty;
          b.revenue -= l.revenue || 0;
        });
      });
    });
    return Object.keys(byProduct).map(function (k) { return byProduct[k]; })
      .sort(function (a, b) { return b.qty - a.qty; })
      .slice(0, limit || 10);
  }

  function inventoryValue(state) {
    var figures = stockFiguresAll(state);
    var value = 0;
    state.products.forEach(function (p) {
      if (!alive(p)) return;
      value += Math.max(figuresOf(figures, p.id).physical, 0) * Math.round(p.avgCost);
    });
    return value;
  }

  function lowStockProducts(state) {
    var figures = stockFiguresAll(state);
    return state.products.filter(function (p) {
      if (!alive(p) || !p.active) return false;
      return figuresOf(figures, p.id).available <= p.minStock;
    });
  }

  function debtors(state) {
    // Single pass over orders + payments instead of balance-per-customer scans.
    var balances = {};
    state.orders.forEach(function (o) {
      if (o.customerId && !o.deletedAt) {
        balances[o.customerId] = (balances[o.customerId] || 0) + orderBalanceEffect(o);
      }
    });
    state.payments.forEach(function (p) {
      if (p.deletedAt) return;
      balances[p.customerId] = (balances[p.customerId] || 0) +
        (p.kind === 'payment' ? -p.amount : p.amount);
    });
    return state.customers.filter(alive).map(function (c) {
      return { customer: c, balance: balances[c.id] || 0 };
    }).filter(function (d) { return d.balance > 0; })
      .sort(function (a, b) { return b.balance - a.balance; });
  }

  function unpaidTotal(state) {
    return debtors(state).reduce(function (s, d) { return s + d.balance; }, 0);
  }

  // ------------------------------------------------------- catalog querying
  function normalizeText(s) {
    return String(s || '')
      .replace(/ي/g, 'ی').replace(/ك/g, 'ک')
      .replace(/[ً-ٰٟ]/g, '')
      .toLowerCase().trim();
  }

  function searchProducts(state, opts) {
    opts = opts || {};
    var q = normalizeText(opts.query);
    var soldQty = {};
    if (opts.sort === 'best-selling') {
      bestSellers(state, 100000).forEach(function (b) { soldQty[b.productId] = b.qty; });
    }
    var figures = (opts.stockStatus || opts.sort === 'stock') ? stockFiguresAll(state) : null;
    var list = state.products.filter(function (p) {
      if (!alive(p)) return false;
      if (opts.activeOnly && !p.active) return false;
      if (opts.category && p.category !== opts.category) return false;
      if (opts.brand && p.brand !== opts.brand) return false;
      if (opts.stockStatus) {
        var fig = figuresOf(figures, p.id);
        if (opts.stockStatus === 'in' && fig.available <= 0) return false;
        if (opts.stockStatus === 'out' && fig.available > 0) return false;
        if (opts.stockStatus === 'low' && !(fig.available > 0 && fig.available <= p.minStock)) return false;
      }
      if (q) {
        var hay = normalizeText(p.name + ' ' + p.sku + ' ' + p.brand + ' ' + p.barcode + ' ' + p.category);
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    var sort = opts.sort || 'newest';
    list.sort(function (a, b) {
      if (sort === 'name') return a.name.localeCompare(b.name, 'fa');
      if (sort === 'price-asc') return a.salePrice - b.salePrice;
      if (sort === 'price-desc') return b.salePrice - a.salePrice;
      if (sort === 'stock') return figuresOf(figures, b.id).available - figuresOf(figures, a.id).available;
      if (sort === 'best-selling') return (soldQty[b.id] || 0) - (soldQty[a.id] || 0);
      if (sort === 'oldest') return a.createdAt < b.createdAt ? -1 : 1;
      return a.createdAt > b.createdAt ? -1 : 1; // newest
    });
    return list;
  }

  function categories(state) {
    ensureLists(state);
    return state.lists.categories.slice();
  }

  // Live search suggestions: prefix matches first, then substring matches.
  // Normalized (ي/ك, diacritics, case) so typing a few letters is enough.
  function suggestProducts(state, query, limit, activeOnly) {
    var q = normalizeText(query);
    if (!q) return [];
    var prefix = [], contains = [];
    (state.products || []).forEach(function (p) {
      if (!alive(p)) return;
      if (activeOnly && !p.active) return;
      var name = normalizeText(p.name);
      var hay = normalizeText(p.name + ' ' + p.sku + ' ' + p.brand + ' ' + p.barcode + ' ' + p.category);
      if (name.indexOf(q) === 0) prefix.push(p);
      else if (hay.indexOf(q) !== -1) contains.push(p);
    });
    return prefix.concat(contains).slice(0, limit || 8);
  }
  function suggestCustomers(state, query, limit) {
    var q = normalizeText(query);
    if (!q) return [];
    var prefix = [], contains = [];
    (state.customers || []).forEach(function (c) {
      if (!alive(c)) return;
      var name = normalizeText(c.name);
      var hay = normalizeText(c.name + ' ' + (c.phone || ''));
      if (name.indexOf(q) === 0) prefix.push(c);
      else if (hay.indexOf(q) !== -1) contains.push(c);
    });
    return prefix.concat(contains).slice(0, limit || 8);
  }

  // ------------------------------------------------------------- samples
  var SAMPLE_PRODUCTS = [
    { name: 'روغن مایع ۱٫۵ لیتری', category: 'خوراکی', brand: 'طبیعت', unit: 'عدد', purchasePrice: 118000, salePrice: 132000, retailPrice: 179000, packUnit: 'کارتن', packCount: 6, discountType: 'special', oldPrice: 165000, discountDays: 14, own: 72, partner: 48 },
    { name: 'برنج ایرانی ۵ کیلویی', category: 'خوراکی', brand: 'گلستان', unit: 'بسته', purchasePrice: 420000, salePrice: 465000, retailPrice: 520000, own: 40, partner: 30 },
    { name: 'شکر ۱ کیلویی', category: 'خوراکی', brand: 'اخوان', unit: 'بسته', purchasePrice: 38000, salePrice: 45000, retailPrice: 52000, discountType: 'day', oldPrice: 50000, discountDays: 7, own: 90, partner: 60 },
    { name: 'چای سیاه ۵۰۰ گرمی', category: 'نوشیدنی', brand: 'گلستان', unit: 'بسته', purchasePrice: 145000, salePrice: 168000, retailPrice: 189000, own: 50, partner: 35 },
    { name: 'ماکارونی ۷۰۰ گرمی', category: 'خوراکی', brand: 'زر', unit: 'بسته', purchasePrice: 32000, salePrice: 39000, retailPrice: 58000, packUnit: 'کارتن', packCount: 20, discountType: 'special', oldPrice: 52000, discountDays: 30, own: 100, partner: 80 },
    { name: 'رب گوجه‌فرنگی ۸۰۰ گرمی', category: 'کنسرو و آماده', brand: 'طبیعت', unit: 'عدد', purchasePrice: 52000, salePrice: 62000, retailPrice: 72000, packUnit: 'کارتن', packCount: 12, own: 84, partner: 60 },
    { name: 'کنسرو تن ماهی ۱۸۰ گرمی', category: 'کنسرو و آماده', brand: 'تحفه', unit: 'عدد', purchasePrice: 68000, salePrice: 79000, retailPrice: 99000, packUnit: 'کارتن', packCount: 24, discountType: 'day', oldPrice: 93000, discountDays: 7, own: 96, partner: 72 },
    { name: 'عدس ۹۰۰ گرمی', category: 'خوراکی', brand: 'اخوان', unit: 'بسته', purchasePrice: 58000, salePrice: 69000, retailPrice: 78000, own: 60, partner: 45 },
    { name: 'لوبیا چیتی ۹۰۰ گرمی', category: 'خوراکی', brand: 'گلستان', unit: 'بسته', purchasePrice: 72000, salePrice: 85000, retailPrice: 96000, discountType: 'special', oldPrice: 90000, discountDays: 14, own: 55, partner: 40 },
    { name: 'آرد گندم ۱ کیلویی', category: 'خوراکی', brand: 'خوشه', unit: 'بسته', purchasePrice: 24000, salePrice: 30000, retailPrice: 35000, own: 100, partner: 90 },
    { name: 'بیسکویت کرم‌دار', category: 'کیک و بیسکویت', brand: 'مینو', unit: 'عدد', purchasePrice: 14000, salePrice: 18000, retailPrice: 29000, packUnit: 'کارتن', packCount: 48, discountType: 'day', oldPrice: 26000, discountDays: 7, own: 96, partner: 96 },
    { name: 'کیک لایه‌ای', category: 'کیک و بیسکویت', brand: 'شیرین عسل', unit: 'عدد', purchasePrice: 12000, salePrice: 16000, retailPrice: 19000, packUnit: 'کارتن', packCount: 36, own: 72, partner: 72 },
    { name: 'آبمیوه پرتقال ۱ لیتری', category: 'نوشیدنی', brand: 'سن‌ایچ', unit: 'عدد', purchasePrice: 38000, salePrice: 46000, retailPrice: 64000, packUnit: 'کارتن', packCount: 12, discountType: 'special', oldPrice: 58000, discountDays: 30, own: 84, partner: 60 },
    { name: 'نوشابه کولا ۱٫۵ لیتری', category: 'نوشیدنی', brand: 'زمزم', unit: 'عدد', purchasePrice: 26000, salePrice: 32000, retailPrice: 38000, packUnit: 'جعبه', packCount: 6, own: 90, partner: 66 },
    { name: 'شیر کم‌چرب ۱ لیتری', category: 'لبنیات', brand: 'پگاه', unit: 'عدد', purchasePrice: 34000, salePrice: 40000, retailPrice: 46000, packUnit: 'کارتن', packCount: 12, discountType: 'day', oldPrice: 45000, discountDays: 7, own: 72, partner: 48 },
    { name: 'پنیر سفید ۴۰۰ گرمی', category: 'لبنیات', brand: 'کاله', unit: 'عدد', purchasePrice: 58000, salePrice: 68000, retailPrice: 78000, own: 60, partner: 40 },
    { name: 'ماست موسیر ۹۰۰ گرمی', category: 'لبنیات', brand: 'پگاه', unit: 'عدد', purchasePrice: 42000, salePrice: 50000, retailPrice: 72000, discountType: 'special', oldPrice: 67000, discountDays: 14, own: 50, partner: 35 },
    { name: 'شامپو روزانه', category: 'بهداشتی', brand: 'صحت', unit: 'عدد', purchasePrice: 65000, salePrice: 78000, retailPrice: 92000, packUnit: 'کارتن', packCount: 12, own: 60, partner: 48 },
    { name: 'مایع ظرفشویی ۱ لیتری', category: 'شوینده', brand: 'گلرنگ', unit: 'عدد', purchasePrice: 48000, salePrice: 58000, retailPrice: 76000, packUnit: 'کارتن', packCount: 12, discountType: 'day', oldPrice: 68000, discountDays: 30, own: 72, partner: 60 },
    { name: 'دستمال کاغذی ۱۰۰ برگ', category: 'بهداشتی', brand: 'تنو', unit: 'بسته', purchasePrice: 38000, salePrice: 47000, retailPrice: 55000, packUnit: 'کارتن', packCount: 24, own: 96, partner: 72 }
  ];
  // opts: {imageIdsByIndex: {0:[ids],...}} generated placeholder images.
  function seedSamples(state, opts, operationId) {
    var existing = state.products.some(function (pr) { return alive(pr) && pr.isSample; });
    if (existing) throw DomainError('VALIDATION', 'کالاهای نمونه قبلاً اضافه شده‌اند');
    opts = opts || {};
    var created = [];
    SAMPLE_PRODUCTS.forEach(function (sp, i) {
      var imageIds = (opts.imageIdsByIndex && opts.imageIdsByIndex[i]) || [];
      var res = addProduct(state, {
        name: sp.name + ' (نمونه)', sku: 'SAMPLE-' + (i + 1),
        category: sp.category, brand: sp.brand, unit: sp.unit,
        purchasePrice: sp.purchasePrice, salePrice: sp.salePrice,
        retailPrice: sp.retailPrice != null ? sp.retailPrice : null,
        packUnit: sp.packUnit || '', packCount: sp.packCount || 0,
        discountType: sp.discountType || '',
        oldPrice: sp.oldPrice != null ? sp.oldPrice : null,
        discountStart: sp.discountType ? dateKey(new Date()) : null,
        discountEnd: sp.discountType
          ? dateKey(new Date(Date.now() + (sp.discountDays || 14) * 86400000)) : null,
        minStock: 10, location: 'انبار خودم', isSample: true,
        imageIds: imageIds, mainImageId: imageIds[0] || null
      }, null);
      [['انبار خودم', sp.own], ['انبار شریک', sp.partner]].forEach(function (pair) {
        appendLedger(state, {
          productId: res.product.id, kind: 'in',
          physicalDelta: pair[1], reservedDelta: 0, location: pair[0],
          reason: 'موجودی کالای نمونه', refType: 'sample', refId: null,
          operationId: operationId || null
        });
      });
      created.push(res.product);
    });
    ensureLists(state);
    if (!state.settings || typeof state.settings !== 'object') state.settings = {};
    state.settings.sampleSeedV2 = true;
    return { products: created };
  }
  function deleteSamples(state, operationId) {
    var count = 0;
    state.products.forEach(function (pr) {
      if (alive(pr) && pr.isSample) { pr.deletedAt = nowIso(); pr.updatedAt = pr.deletedAt; count++; }
    });
    return { deleted: count };
  }
  function hasSamples(state) {
    return state.products.some(function (pr) { return alive(pr) && pr.isSample; });
  }

  // ------------------------------------------------------------ backup I/O
  // images: [{id, productId, mime, dataBase64, thumbBase64, createdAt}]
  function exportData(state, images) {
    var data = {
      schemaVersion: state.schemaVersion,
      products: state.products, customers: state.customers,
      suppliers: state.suppliers, orders: state.orders,
      purchases: state.purchases, payments: state.payments,
      ledger: state.ledger, appliedOps: state.appliedOps,
      lists: state.lists || null,
      settings: state.settings, images: images || []
    };
    var payload = JSON.stringify(data);
    return {
      manifest: {
        app: 'visual-catalog-inventory-sales',
        schemaVersion: SCHEMA_VERSION,
        exportedAt: nowIso(),
        counts: {
          products: data.products.length, customers: data.customers.length,
          suppliers: data.suppliers.length, orders: data.orders.length,
          purchases: data.purchases.length, payments: data.payments.length,
          ledger: data.ledger.length, images: data.images.length
        },
        checksum: checksum(payload),
        checksumAlgo: 'fnv1a'
      },
      data: data
    };
  }

  // Deep structural validation of every record in a backup. A file with a
  // valid checksum but garbage inner records must still be rejected BEFORE
  // anything is replaced (AUD-03). Throws DomainError; mutates nothing.
  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function isStr(v) { return typeof v === 'string'; }
  function backupInvalid(detail) {
    throw DomainError('BACKUP_INVALID', 'ساختار داخلی فایل پشتیبان معتبر نیست' +
      (detail ? ' (' + detail + ')' : ''));
  }
  function checkRecordIds(list, label) {
    var seen = {};
    list.forEach(function (r) {
      if (!isObj(r) || !isStr(r.id) || !r.id) backupInvalid(label);
      if (seen[r.id]) backupInvalid(label + ': شناسه تکراری');
      seen[r.id] = true;
    });
    return seen;
  }
  function checkLines(lines, productIds, label, priceField) {
    if (!Array.isArray(lines)) backupInvalid(label);
    lines.forEach(function (l) {
      if (!isObj(l) || !isStr(l.productId) || !productIds[l.productId]) backupInvalid(label);
      if (!isNum(l.qty) || l.qty <= 0) backupInvalid(label);
      if (!isNum(l[priceField])) backupInvalid(label);
      if (l.lineDiscount !== undefined && !isNum(l.lineDiscount)) backupInvalid(label);
      if (l.unitCost !== undefined && l.unitCost !== null && !isNum(l.unitCost)) backupInvalid(label);
      // Optional schema-v3 snapshots: absent/null, or a finite non-negative
      // number. Strings, negatives and corrupt values are rejected.
      ['retailPriceSnapshot', 'purchasePriceSnapshot', 'retailSellUnitPrice',
       'sellUnitPrice', 'listSellUnitPrice', 'lineTotal'].forEach(function (f) {
        if (l[f] !== undefined && l[f] !== null &&
            (!isNum(l[f]) || l[f] < 0)) backupInvalid(label);
      });
    });
  }
  var ORDER_STATUSES = { draft: 1, confirmed: 1, completed: 1, cancelled: 1, returned: 1 };
  function validateBackupData(data) {
    var productIds = checkRecordIds(data.products, 'کالاها');
    var customerIds = checkRecordIds(data.customers, 'مشتریان');
    var supplierIds = checkRecordIds(data.suppliers, 'تأمین‌کنندگان');
    checkRecordIds(data.orders, 'سفارش‌ها');
    checkRecordIds(data.purchases, 'خریدها');
    checkRecordIds(data.payments, 'پرداخت‌ها');
    checkRecordIds(data.ledger, 'گردش انبار');
    checkRecordIds(data.images, 'عکس‌ها');

    data.products.forEach(function (r) {
      if (!isStr(r.name)) backupInvalid('کالاها');
      ['purchasePrice', 'salePrice', 'avgCost', 'minStock'].forEach(function (f) {
        if (r[f] !== undefined && !isNum(r[f])) backupInvalid('کالاها');
      });
      // Selling prices must never be negative in any backup version (v2
      // backups written by the app always satisfy this). avgCost/minStock
      // keep the older type-only check for v2 compatibility.
      if ((r.purchasePrice !== undefined && r.purchasePrice < 0) ||
          (r.salePrice !== undefined && r.salePrice < 0)) backupInvalid('کالاها');
      // retailPrice (schema v3): absent/null, or a finite non-negative number.
      if (r.retailPrice !== undefined && r.retailPrice !== null &&
          (!isNum(r.retailPrice) || r.retailPrice < 0)) backupInvalid('کالاها');
      ['packSalePrice', 'packRetailPrice'].forEach(function (f) {
        if (r[f] !== undefined && r[f] !== null && (!isNum(r[f]) || r[f] < 0)) backupInvalid('کالاها');
      });
      ['packCount', 'discountPercent', 'discountMaxQty', 'discountMinOrder'].forEach(function (f) {
        if (r[f] !== undefined && (!isNum(r[f]) || r[f] < 0)) backupInvalid('کالاها');
      });
      if (r.discountPercent !== undefined && r.discountPercent > 90) backupInvalid('کالاها');
      if (r.discountType !== undefined && r.discountType !== '' && !DISCOUNT_LABELS[r.discountType]) backupInvalid('کالاها');
      if (r.packUnit !== undefined && !isStr(r.packUnit)) backupInvalid('کالاها');
      if (r.imageIds !== undefined && !Array.isArray(r.imageIds)) backupInvalid('کالاها');
    });
    data.customers.forEach(function (r) { if (!isStr(r.name)) backupInvalid('مشتریان'); });
    data.suppliers.forEach(function (r) { if (!isStr(r.name)) backupInvalid('تأمین‌کنندگان'); });
    data.orders.forEach(function (o) {
      if (!ORDER_STATUSES[o.status]) backupInvalid('سفارش‌ها: وضعیت نامعتبر');
      if (o.customerId != null && !customerIds[o.customerId]) backupInvalid('سفارش‌ها: مشتری ناموجود');
      ['subtotal', 'lineDiscounts', 'orderDiscount', 'extraCost', 'total'].forEach(function (f) {
        if (!isNum(o[f])) backupInvalid('سفارش‌ها');
      });
      checkLines(o.lines, productIds, 'اقلام سفارش', 'unitPrice');
      if (o.returns !== undefined) {
        if (!Array.isArray(o.returns)) backupInvalid('مرجوعی‌ها');
        o.returns.forEach(function (r) {
          if (!isObj(r) || !isNum(r.amount) || !Array.isArray(r.lines)) backupInvalid('مرجوعی‌ها');
          r.lines.forEach(function (l) {
            if (!isObj(l) || !productIds[l.productId] || !isNum(l.qty)) backupInvalid('مرجوعی‌ها');
          });
        });
      }
    });
    data.purchases.forEach(function (pu) {
      if (pu.supplierId != null && !supplierIds[pu.supplierId]) backupInvalid('خریدها: تأمین‌کننده ناموجود');
      ['subtotal', 'discount', 'extraCost', 'total'].forEach(function (f) {
        if (!isNum(pu[f])) backupInvalid('خریدها');
      });
      checkLines(pu.lines, productIds, 'اقلام خرید', 'unitPurchasePrice');
    });
    data.payments.forEach(function (pay) {
      if (!customerIds[pay.customerId] || !isNum(pay.amount)) backupInvalid('پرداخت‌ها');
      if (pay.kind !== 'payment' && pay.kind !== 'debt-adjust') backupInvalid('پرداخت‌ها');
    });
    data.ledger.forEach(function (e) {
      if (!productIds[e.productId]) backupInvalid('گردش انبار: کالای ناموجود');
      if (!isStr(e.kind) || !isNum(e.physicalDelta) || !isNum(e.reservedDelta)) {
        backupInvalid('گردش انبار');
      }
    });
    data.images.forEach(function (im) {
      if (!isStr(im.dataBase64) || !/^[A-Za-z0-9+/=\s]*$/.test(im.dataBase64)) {
        backupInvalid('عکس‌ها');
      }
      if (im.thumbBase64 !== undefined && !isStr(im.thumbBase64)) backupInvalid('عکس‌ها');
    });
    if (data.lists !== undefined && data.lists !== null) {
      if (!isObj(data.lists)) backupInvalid('فهرست‌ها');
      Object.keys(LIST_SEEDS).forEach(function (kind) {
        if (data.lists[kind] !== undefined &&
            (!Array.isArray(data.lists[kind]) ||
             data.lists[kind].some(function (v) { return !isStr(v); }))) {
          backupInvalid('فهرست‌ها');
        }
      });
    }
    if (data.settings !== undefined && !isObj(data.settings)) backupInvalid('تنظیمات');
    if (data.appliedOps !== undefined && !isObj(data.appliedOps)) backupInvalid('عملیات');
    if (data.revision !== undefined && !isNum(data.revision)) backupInvalid('نسخه داده');
  }

  // Validates manifest + counts + checksum + deep record structure.
  // sha256Hex (optional): hex SHA-256 of JSON.stringify(obj.data), computed by
  // the caller (crypto.subtle is async in browsers). Required when the
  // manifest declares checksumAlgo 'sha256'; old FNV backups still validate.
  // Never mutates anything, so a corrupt file cannot destroy existing data.
  function validateImport(obj, sha256Hex) {
    if (!obj || typeof obj !== 'object' || !obj.manifest || !obj.data) {
      throw DomainError('BACKUP_INVALID', 'فایل پشتیبان معتبر نیست');
    }
    if (obj.manifest.app !== 'visual-catalog-inventory-sales') {
      throw DomainError('BACKUP_INVALID', 'این فایل پشتیبان این برنامه نیست');
    }
    if (obj.manifest.schemaVersion > SCHEMA_VERSION) {
      throw DomainError('BACKUP_VERSION', 'نسخه فایل پشتیبان جدیدتر از برنامه است');
    }
    var required = ['products', 'customers', 'suppliers', 'orders',
      'purchases', 'payments', 'ledger', 'images'];
    for (var i = 0; i < required.length; i++) {
      if (!Array.isArray(obj.data[required[i]])) {
        throw DomainError('BACKUP_INVALID', 'ساختار فایل پشتیبان ناقص است');
      }
    }
    // Manifest counts must match the actual data (no lying previews).
    if (obj.manifest.counts) {
      for (var j = 0; j < required.length; j++) {
        var key = required[j];
        if (obj.manifest.counts[key] !== undefined &&
            obj.manifest.counts[key] !== obj.data[key].length) {
          throw DomainError('BACKUP_INVALID', 'شمارش‌های فایل پشتیبان با داده‌های آن هم‌خوان نیست');
        }
      }
    }
    var algo = obj.manifest.checksumAlgo || 'fnv1a';
    if (algo === 'sha256') {
      if (!sha256Hex || sha256Hex !== obj.manifest.checksum) {
        throw DomainError('BACKUP_CHECKSUM', 'فایل پشتیبان خراب یا دست‌کاری شده است');
      }
    } else if (algo === 'fnv1a') {
      if (checksum(JSON.stringify(obj.data)) !== obj.manifest.checksum) {
        throw DomainError('BACKUP_CHECKSUM', 'فایل پشتیبان خراب یا دست‌کاری شده است');
      }
    } else {
      throw DomainError('BACKUP_INVALID', 'روش بررسی سلامت فایل پشتیبان شناخته‌شده نیست');
    }
    validateBackupData(obj.data);
    return obj;
  }

  function stateFromImport(obj, sha256Hex) {
    validateImport(obj, sha256Hex);
    var s = createState();
    s.products = obj.data.products;
    s.customers = obj.data.customers;
    s.suppliers = obj.data.suppliers;
    s.orders = obj.data.orders;
    s.purchases = obj.data.purchases;
    s.payments = obj.data.payments;
    s.ledger = obj.data.ledger;
    s.appliedOps = obj.data.appliedOps || {};
    s.lists = obj.data.lists || null;
    s.settings = Object.assign(s.settings, obj.data.settings || {});
    migrateState(s);
    // Dry-run the report aggregations on the imported state; if anything
    // throws, reject instead of replacing live data with a broken state.
    try {
      salesSummary(s); inventoryValue(s); debtors(s); lowStockProducts(s);
    } catch (e) {
      throw DomainError('BACKUP_INVALID', 'داده‌های فایل پشتیبان قابل پردازش نیست');
    }
    return { state: s, images: obj.data.images };
  }

  // ----------------------------------------------------------------- export
  var Domain = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    PERMISSIONS: PERMISSIONS, can: can,
    currentRole: currentRole, canCurrent: canCurrent,
    uuid: uuid, checksum: checksum, DomainError: DomainError,
    createState: createState, findById: findById, alive: alive,
    DEFAULT_WAREHOUSE: DEFAULT_WAREHOUSE, LIST_SEEDS: LIST_SEEDS,
    LIST_LABELS: LIST_LABELS, ensureLists: ensureLists, migrateState: migrateState,
    addListItem: opWrap(addListItem), removeListItem: opWrap(removeListItem),
    renameListItem: opWrap(renameListItem),
    faDigits: faDigits, faNumber: faNumber, parseNumberInput: parseNumberInput,
    needsPriceWarning: needsPriceWarning, normalizeText: normalizeText,
    listUsageCount: listUsageCount,
    addProduct: opWrap(addProduct), addProductWithStock: opWrap(addProductWithStock),
    updateProduct: opWrap(updateProduct),
    softDeleteProduct: opWrap(softDeleteProduct),
        stockFigures: stockFigures, stockFiguresAll: stockFiguresAll,
    stockFiguresByLocation: stockFiguresByLocation,
    adjustStock: opWrap(adjustStock), adjustStockAt: opWrap(adjustStockAt),
    bulkAdjustStock: opWrap(bulkAdjustStock),
    addCustomer: opWrap(addCustomer), updateCustomer: opWrap(updateCustomer),
    softDeleteCustomer: opWrap(softDeleteCustomer), recordPayment: opWrap(recordPayment),
    customerBalance: customerBalance, customerStats: customerStats,
    orderPaidAmount: orderPaidAmount, orderRemaining: orderRemaining,
    customerCheques: customerCheques,
    validateOrderRegistration: validateOrderRegistration,
    orderTotals: orderTotals, retailTotals: retailTotals,
    packInfo: packInfo, packLabel: packLabel, unitAdjective: unitAdjective, discountInfo: discountInfo,
    sellPriceInfo: sellPriceInfo, campaignDiscount: campaignDiscount, lineGross: lineGross, DISCOUNT_LABELS: DISCOUNT_LABELS,
    shopkeeperProfit: shopkeeperProfit,
    normalizeLinesPreview: normalizeLines, lineQuote: lineQuote,
    orderBalanceEffect: orderBalanceEffect,
    createOrder: opWrap(createOrder),
    updateDraftOrder: opWrap(updateDraftOrder), confirmOrder: opWrap(confirmOrder),
    completeOrder: opWrap(completeOrder), cancelOrder: opWrap(cancelOrder),
    returnOrder: opWrap(returnOrder),
    addSupplier: opWrap(addSupplier), createPurchase: opWrap(createPurchase),
    receivePurchase: opWrap(receivePurchase),
        completedOrders: completedOrders, orderProfit: orderProfit,
    orderProfitNet: orderProfitNet, returnsAmount: returnsAmount,
    salesSummary: salesSummary, bestSellers: bestSellers,
    inventoryValue: inventoryValue, lowStockProducts: lowStockProducts,
    debtors: debtors, unpaidTotal: unpaidTotal,
    searchProducts: searchProducts, categories: categories,
    suggestProducts: suggestProducts, suggestCustomers: suggestCustomers,
    seedSamples: opWrap(seedSamples), deleteSamples: opWrap(deleteSamples),
    hasSamples: hasSamples, SAMPLE_PRODUCTS: SAMPLE_PRODUCTS,
    exportData: exportData, validateImport: validateImport,
    stateFromImport: stateFromImport
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Domain;
  global.Domain = Domain;
})(typeof window !== 'undefined' ? window : globalThis);
