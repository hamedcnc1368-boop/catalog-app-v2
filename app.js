/*
 * app.js — UI layer. All business rules live in domain.js; this file only
 * renders state, collects input, and calls domain operations.
 *
 * Reliability rules (audit fixes):
 *  - Each user intent (one form opening / one action button) owns a stable
 *    operationId, reused across retries; buttons are disabled while an
 *    operation is in flight (double-tap safe, AUD-07).
 *  - Success is announced only after IndexedDB confirms the save; on save
 *    failure the in-memory state is reloaded from disk and the form stays
 *    open with the user's input intact (AUD-08).
 *  - Saves carry the loaded state revision; a stale tab is rejected by
 *    db.js and reloads instead of overwriting (AUD-01). Tabs also notify
 *    each other via BroadcastChannel (storage-event fallback).
 *  - Seller mode hides/blocks cost, profit, purchases, debtors, CSV and
 *    backup, and exiting it requires the admin PIN when one is set. This is
 *    a deterrent on a single device, not real security (AUD-02).
 */
(function () {
  'use strict';
  var D = window.Domain;

  var state = null;
  var images = {};        // id -> {record, thumbUrl, url}
  var route = { name: 'storefront', params: {} }; // storefront-first: app opens like Himart/Allbox, admin under بیشتر
  var adminMode = false; // separate admin shell (dark), entered via its own login page
  var lastNavMode = '';
  var catalogUi = { query: '', category: '', brand: '', stockStatus: '', discount: '', sort: 'newest', view: 'grid', shown: 60 };
  var orderUi = { view: 'grid', category: '', brand: '' };
  var ordersUi = { status: 'active' };
  var storeUi = { query: '', committed: '', category: '', brand: '' };
  var storeCart = {}; // pid -> {qty (sell units), sellUnit}
  var cart = null;        // {customerId, lines:{pid:{qty,unitPrice,lineDiscount}}, orderDiscount, extraCost, note, editingOrderId}
  var deferredInstallPrompt = null;
  var loadedRevision = 0; // state revision this tab loaded/last saved
  var tabChannel = null;  // BroadcastChannel for cross-tab sync

  var $view = document.getElementById('view');
  var $overlay = document.getElementById('overlay-root');
  var $toast = document.getElementById('toast');

  // -------------------------------------------------------------- helpers
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  // Manual Persian digits: toLocaleString('fa-IR') depends on the phone's
  // ICU data and can fall back to Latin digits (and a near-invisible 0).
  // This always renders ۰۱۲۳۴۵۶۷۸۹ with ٬ as the thousands separator.
  // Grouped Persian digits (۱٬۲۳۴٬۵۶۷) everywhere; domain helpers are the
  // single implementation so inputs parse back exactly (round 3).
  function faNum(n) { return D.faNumber(n); }
  function money(n) { return faNum(n) + ' ' + state.settings.currencyLabel; }
  function parseNum(v) { return D.parseNumberInput(v); }
  var jalaliFmt = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium' });
  var jalaliTimeFmt = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium', timeStyle: 'short' });
  function fmtDate(iso) { return iso ? jalaliFmt.format(new Date(iso)) : '—'; }
  function fmtDateTime(iso) { return iso ? jalaliTimeFmt.format(new Date(iso)) : '—'; }
  function hideCost() { return !!state.settings.sellerMode; }

  var toastTimer = null;
  function toast(msg) {
    // Persian digits in every toast/error, even if a message slipped Latin
    // digits in (oversell message, counts, ...).
    $toast.textContent = D.faDigits(msg);
    $toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { $toast.classList.remove('show'); }, 2600);
  }

  function broadcastSaved() {
    var msg = { type: 'state-saved', revision: loadedRevision };
    if (tabChannel) { try { tabChannel.postMessage(msg); } catch (e) { /* noop */ } }
    try {
      // Fallback signal for browsers without BroadcastChannel. Only the
      // revision number is stored here, never business data.
      window.localStorage.setItem('catalog-app-revision',
        loadedRevision + ':' + Date.now());
    } catch (e) { /* storage unavailable */ }
  }

  // Reload state + images from disk (after another tab saved, or to discard
  // an unpersisted mutation after a save failure).
  function reloadFromDisk(rerender) {
    return Promise.all([window.AppDB.loadState(), window.AppDB.getAllImages()])
      .then(function (results) {
        if (results[0]) {
          state = normalizeLoadedState(results[0]);
          loadedRevision = state.revision || 0;
        }
        Object.keys(images).forEach(function (id) {
          URL.revokeObjectURL(images[id].url);
          URL.revokeObjectURL(images[id].thumbUrl);
        });
        images = {};
        (results[1] || []).forEach(registerImage);
        applyTheme();
        if (rerender) render();
      });
  }

  function onExternalSave(revision) {
    if (revision === loadedRevision) return;
    var inForm = route.name === 'product-new' || route.name === 'product-edit' ||
      route.name === 'purchase-new';
    reloadFromDisk(!inForm).then(function () {
      toast('اطلاعات در پنجره دیگری تغییر کرد و تازه‌سازی شد');
    }).catch(function () { /* next save will hit the revision guard */ });
  }

  function setupCrossTabSync() {
    if (typeof BroadcastChannel !== 'undefined') {
      tabChannel = new BroadcastChannel('catalog-app-v1');
      tabChannel.onmessage = function (e) {
        if (e.data && e.data.type === 'state-saved') onExternalSave(e.data.revision);
      };
    }
    window.addEventListener('storage', function (e) {
      if (e.key === 'catalog-app-revision' && e.newValue) {
        onExternalSave(Number(String(e.newValue).split(':')[0]));
      }
    });
  }

  // Persist with revision guard. Resolves true on confirmed save.
  // On stale revision: reload latest data, warn, resolve false.
  // On other failure: reload from disk (discarding the unpersisted change
  // so memory and disk agree again), error toast, resolve false.
  function persist() {
    return window.AppDB.saveState(state, loadedRevision).then(function (newRevision) {
      loadedRevision = newRevision;
      broadcastSaved();
      return true;
    }).catch(function (e) {
      if (e && e.code === 'STALE_STATE') {
        return reloadFromDisk(true).then(function () {
          toast('اطلاعات در پنجره دیگری تغییر کرده بود؛ آخرین نسخه بارگذاری شد. لطفاً دوباره تلاش کنید');
          return false;
        });
      }
      return reloadFromDisk(false).then(function () {
        toast('خطا در ذخیره‌سازی؛ تغییر ثبت نشد: ' + (e && e.message ? e.message : e));
        return false;
      }).catch(function () {
        toast('خطا در ذخیره‌سازی: ' + (e && e.message ? e.message : e));
        return false;
      });
    });
  }

  function setBusy(busy) {
    document.querySelectorAll('button').forEach(function (b) { b.disabled = busy; });
  }

  // Run a domain mutation with a stable operationId for this user intent.
  // opts: {operationId} — reuse the same id across retries of one intent.
  // Success toast + rerender happen only after the save is confirmed.
  // Resolves with the domain result, or null on validation/save failure
  // (callers keep their form open in that case, input intact).
  function mutate(fn, successMsg, opts) {
    opts = opts || {};
    var operationId = opts.operationId || D.uuid();
    var result;
    try {
      result = fn(operationId);
    } catch (e) {
      setBusy(false);
      toast(e.message || 'خطا رخ داد');
      return Promise.resolve(null);
    }
    if (result && result.duplicate) {
      setBusy(false);
      toast('این عملیات قبلاً ثبت شده است');
      return Promise.resolve(result);
    }
    setBusy(true);
    return persist().then(function (saved) {
      setBusy(false);
      if (!saved) return null;
      if (successMsg) toast(successMsg);
      if (!opts.noRender) render();
      return result;
    });
  }

  // Settings change with the same confirmed-save discipline.
  function saveSettings(apply, successMsg) {
    apply(state.settings);
    setBusy(true);
    return persist().then(function (saved) {
      setBusy(false);
      if (saved && successMsg) toast(successMsg);
      render();
      return saved;
    });
  }

  // ---------------------------------------------------------- seller PIN
  // Salted SHA-256 via crypto.subtle. Deterrent only: on a single device the
  // data itself is on the phone; real protection needs the online phase.
  function sha256Hex(text) {
    if (!window.crypto || !crypto.subtle) {
      return Promise.reject(new Error('مرورگر از رمزنگاری پشتیبانی نمی‌کند'));
    }
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
      .then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) {
          return ('0' + b.toString(16)).slice(-2);
        }).join('');
      });
  }
  function hashPin(pin, salt) { return sha256Hex(salt + ':' + pin); }
  function pinPromptSheet(title) {
    return new Promise(function (resolve) {
      var sheet = openSheet('<h3>' + esc(title) + '</h3>' +
        '<form id="pin-form">' +
        field('رمز مدیر', '<input class="input" name="pin" type="password" ' +
          'inputmode="numeric" autocomplete="off" required>') +
        '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
        '<button type="submit" class="btn primary">تأیید</button></div></form>');
      sheet.querySelector('[data-close]').onclick = function () { closeSheet(); resolve(null); };
      sheet.querySelector('#pin-form').onsubmit = function (e) {
        e.preventDefault();
        var pin = formValues(e.target).pin;
        closeSheet();
        resolve(pin);
      };
    });
  }
  // Resolves true if no PIN is set or the entered PIN matches.
  function verifyAdminPin(title) {
    var s = state.settings;
    if (!s.sellerPinHash) return Promise.resolve(true);
    return pinPromptSheet(title || 'برای ادامه رمز مدیر را وارد کنید').then(function (pin) {
      if (pin == null) return false;
      return hashPin(pin, s.sellerPinSalt).then(function (h) {
        if (h === s.sellerPinHash) return true;
        toast('رمز اشتباه است');
        return false;
      });
    });
  }

  function go(name, params) {
    route = { name: name, params: params || {} };
    window.scrollTo(0, 0);
    render();
  }

  function productById(id) { return D.findById(state.products, id); }
  function customerById(id) { return D.findById(state.customers, id); }
  function mainThumbUrl(p) {
    var id = p.mainImageId || (p.imageIds && p.imageIds[0]);
    return id && images[id] ? images[id].thumbUrl : null;
  }
  // Single source of truth for the stock badge on every card (catalog
  // grid/list, new-order grid, product detail): always ledger-derived
  // available = physical - reserved, never a stored product field.
  function stockBadge(p, figures) {
    var f = figures || D.stockFigures(state, p.id);
    var available = f ? (f.available || 0) : 0;
    var minStock = Number(p.minStock) || 0;
    var unit = p.unit ? ' ' + esc(p.unit) : '';
    if (available <= 0) return '<span class="badge danger">ناموجود</span>';
    if (available <= minStock) return '<span class="badge warn">کم‌موجود: ' + faNum(available) + unit + '</span>';
    return '<span class="badge ok">موجود: ' + faNum(available) + unit + '</span>';
  }
  function thumbHtml(p, cls) {
    var url = mainThumbUrl(p);
    if (url) return '<img class="' + cls + '" src="' + url + '" alt="" loading="lazy">';
    return '<div class="' + cls + ' thumb-placeholder">📦</div>';
  }
  // Himart-style price: big numerals, small currency word.
  function priceHtml(amount) {
    return '<span class="price-num">' + faNum(amount) + '</span> ' +
      '<span class="price-cur">' + esc(state.settings.currencyLabel) + '</span>';
  }
  // Corner badge on the photo area: stock state only (no invented discounts).
  function stockCornerBadge(p, figures) {
    var f = figures || D.stockFigures(state, p.id);
    var available = f ? (f.available || 0) : 0;
    var minStock = Number(p.minStock) || 0;
    if (available <= 0) return '<span class="corner-badge out">ناموجود</span>';
    if (available <= minStock) return '<span class="corner-badge low">کم‌موجود</span>';
    return '';
  }
  function packChip(p) {
    var info = D.packInfo(p);
    var parts = [];
    if (info.hasPack) parts.push(info.label);
    else if (p.unit) parts.push('واحد: ' + p.unit);
    if (p.brand) parts.push(p.brand);
    if (!parts.length) return '';
    return '<div class="pack-chip">📦 ' + esc(parts.join(' · ')) + '</div>';
  }
  function effDiscount(p) {
    var d = D.discountInfo(p);
    var c = D.campaignDiscount(state, p);
    if (c && (!d || c.percent > d.percent)) return c;
    return d;
  }
  function discountBadge(p) {
    var d = effDiscount(p);
    if (!d) return '';
    return '<span class="discount-badge">' + faNum(d.percent) + '٪ ' + esc(d.label) + '</span>';
  }
  // Wholesale price block: discounted price + strikethrough list price,
  // تک/کارتن prices, consumer price. Never purchase price/profit.
  function priceBlockHtml(p) {
    var base = D.sellPriceInfo(p, 'base', null, state);
    var pack = D.packInfo(p).hasPack ? D.sellPriceInfo(p, 'pack', null, state) : null;
    var main = pack || base;
    // Fixed three rows so every card aligns like table cells:
    // old price (red line) / new price / percent below.
    var html = '<div class="price-block">';
    html += '<div class="price-old">' +
      (main.discount ? '<s>' + money(main.listPrice) + '</s>' : '&nbsp;') + '</div>';
    html += '<div class="price-new">' +
      (main.discount ? '<span class="price-check">✓</span> ' : '') +
      '<strong>' + money(main.price) + '</strong>' +
      ' <span class="price-unit">/ ' + esc(main.unitLabel) + '</span></div>';
    html += '<div class="price-pct">' +
      (main.discount
        ? '<span class="discount-pct"><span class="discount-tri">▼</span> ' +
          faNum(main.discount.percent) + '٪ تخفیف</span>'
        : '&nbsp;') + '</div>';
    // Single-unit price next to the carton price, right on the card.
    html += '<div class="price-single">' +
      (pack
        ? 'تکی: <strong>' + money(base.price) + '</strong> / ' + esc(p.unit)
        : '&nbsp;') + '</div>';
    return html + '</div>';
  }
  function shopCardHtml(p, figures, addAttr) {
    var inStore = storeCart[p.id] ? storeCart[p.id].qty : 0;
    return '<div class="product-card shop-card shop-card-v2" data-open-product="' + esc(p.id) + '">' +
      '<div class="pc-photo">' + thumbHtml(p, 'thumb') + stockCornerBadge(p, figures[p.id]) +
      discountBadge(p) +
      (adminMode ? '<button type="button" class="pc-edit-btn" data-edit-product="' + esc(p.id) +
        '" aria-label="ویرایش کالا">✏️ ویرایش</button>' : '') +
      '</div>' +
      '<div class="pc-body"><div class="pc-name">' + esc(p.name) + '</div>' +
      (packChip(p) || '<span class="pack-chip pack-chip-empty">&nbsp;</span>') + priceBlockHtml(p) +
      '<div class="pc-meta">' + stockBadge(p, figures[p.id]) + '</div>' +
      (inStore
        ? '<div class="pick-stepper"><button type="button" data-store-dec="' + esc(p.id) + '">−</button>' +
          '<span class="qty-val">' + faNum(inStore) + ' ' +
          esc(storeCart[p.id].sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) + '</span>' +
          '<button type="button" data-store-inc="' + esc(p.id) + '">＋</button></div>'
        : '<div class="pc-add-row"><span class="pc-add-label">افزودن به سبد</span>' +
          '<button type="button" class="add-circle" aria-label="افزودن به سبد" ' + addAttr + '="' + esc(p.id) +
          '">＋</button></div>') +
      '</div></div>';
  }
  function bindStoreCards(root) {
    (root || $view).querySelectorAll('[data-edit-product]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        go('product-edit', { id: el.getAttribute('data-edit-product') });
      };
    });
    (root || $view).querySelectorAll('[data-store-add]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        var pid = el.getAttribute('data-store-add');
        var p = productById(pid);
        storeCart[pid] = { qty: 1, sellUnit: D.packInfo(p).hasPack ? 'pack' : 'base' };
        render();
        toast('به سبد اضافه شد ✅');
      };
    });
    (root || $view).querySelectorAll('[data-store-inc]').forEach(function (el) {
      el.onclick = function (e) { e.stopPropagation(); storeCart[el.getAttribute('data-store-inc')].qty++; render(); };
    });
    (root || $view).querySelectorAll('[data-store-dec]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        var pid = el.getAttribute('data-store-dec');
        storeCart[pid].qty--;
        if (storeCart[pid].qty <= 0) delete storeCart[pid];
        render();
      };
    });
  }
  function brandRowHtml() {
    D.ensureLists(state);
    var brands = state.lists.brands.filter(function (b) {
      return state.products.some(function (p) { return D.alive(p) && p.brand === b; });
    });
    if (!brands.length) return '';
    return '<div class="section-head"><h3>برندها</h3></div>' +
      '<div class="cat-carousel" data-cat-carousel>' +
      '<button type="button" class="cat-slide' + (!storeUi.brand ? ' active' : '') +
      '" data-brand-go="">' +
      '<span class="cat-slide-card"><img alt="" src="' + categoryImageSrc('همه') + '"></span>' +
      '<span class="cat-slide-label">همه برندها</span></button>' +
      brands.map(function (b) {
        return '<button type="button" class="cat-slide' + (storeUi.brand === b ? ' active' : '') +
          '" data-brand-go="' + esc(b) + '">' +
          '<span class="cat-slide-card"><img alt="" src="' + brandImageSrc(b) + '"></span>' +
          '<span class="cat-slide-label">' + esc(b) + '</span></button>';
      }).join('') + '</div>';
  }
  function categoryIcon(c) {
    if (/نوشیدنی|چای|قهوه/.test(c)) return '🥤';
    if (/لبنی|شیر|ماست|پنیر/.test(c)) return '🥛';
    if (/کنسرو|آماده|تن/.test(c)) return '🥫';
    if (/شوینده|پاک/.test(c)) return '🧴';
    if (/بهداشتی/.test(c)) return '🧼';
    if (/کیک|بیسکویت|شیرینی/.test(c)) return '🍪';
    if (/خوراکی|خواربار|برنج|روغن/.test(c)) return '🍚';
    return '🛒';
  }
  function categoryArt(c) {
    // Built-in transparent illustration per category keyword: several items
    // in one picture so the category is clear even without reading.
    var scenes = [
      [/کیک|بیسکویت|شیرینی/, '<circle cx="52" cy="78" r="30" fill="#d99a4e"/><circle cx="44" cy="68" r="4" fill="#7a4a21"/><circle cx="62" cy="84" r="4" fill="#7a4a21"/><circle cx="54" cy="92" r="4" fill="#7a4a21"/><path d="M92 108 L100 66 L132 66 L140 108 Z" fill="#e8b4c8"/><path d="M96 66 Q116 38 136 66 Q126 56 116 66 Q106 56 96 66" fill="#fff3f7"/><circle cx="116" cy="46" r="7" fill="#d6336c"/>'],
      [/روغن/, '<rect x="62" y="34" width="34" height="78" rx="8" fill="#c9a227"/><rect x="72" y="18" width="14" height="18" rx="3" fill="#8a6d1a"/><rect x="68" y="58" width="22" height="30" rx="3" fill="#fff8e1"/><circle cx="116" cy="96" r="11" fill="#6b8e23"/><circle cx="132" cy="104" r="9" fill="#87a93c"/><path d="M104 84 Q122 66 140 78 Q124 92 104 84" fill="#7ba23f"/>'],
      [/نوشیدنی|آبمیوه|نوشابه/, '<rect x="48" y="36" width="30" height="76" rx="9" fill="#e4572e"/><rect x="57" y="20" width="12" height="16" rx="3" fill="#b23c17"/><rect x="54" y="60" width="18" height="26" rx="3" fill="#fff"/><rect x="96" y="52" width="30" height="60" rx="7" fill="#2a9d8f"/><rect x="96" y="52" width="30" height="10" rx="5" fill="#c0c8cc"/><rect x="102" y="74" width="18" height="20" rx="3" fill="#fff"/>'],
      [/لبنی|شیر|ماست|پنیر/, '<path d="M52 112 L56 44 L72 30 L88 44 L92 112 Z" fill="#ffffff" stroke="#b9c9d6" stroke-width="3"/><path d="M56 44 L88 44 L90 70 L54 70 Z" fill="#2f7fd0"/><rect x="60" y="82" width="24" height="18" rx="3" fill="#dceefb"/><path d="M98 112 L140 92 L140 112 Z" fill="#f6c453"/><circle cx="128" cy="104" r="4" fill="#e0a93e"/><circle cx="114" cy="108" r="3" fill="#e0a93e"/>'],
      [/گوشت|مرغ|پروتئین/, '<ellipse cx="70" cy="82" rx="38" ry="26" fill="#c0392b"/><ellipse cx="70" cy="82" rx="24" ry="15" fill="#e57373"/><ellipse cx="70" cy="82" rx="10" ry="6" fill="#f6c6c6"/><circle cx="122" cy="66" r="17" fill="#f2c894"/><rect x="128" y="78" width="8" height="26" rx="4" fill="#fff3e0" transform="rotate(-24 132 90)"/>'],
      [/کنسرو|آماده|تن/, '<rect x="52" y="44" width="44" height="68" rx="7" fill="#b0bec5"/><rect x="52" y="62" width="44" height="32" fill="#e4572e"/><ellipse cx="74" cy="44" rx="22" ry="6" fill="#cfd8dc"/><rect x="108" y="60" width="34" height="52" rx="6" fill="#90a4ae"/><rect x="108" y="74" width="34" height="22" fill="#2a9d8f"/>'],
      [/شوینده|پاک|بهداشتی/, '<rect x="58" y="50" width="36" height="62" rx="9" fill="#3aa7c9"/><path d="M70 50 L70 34 L92 34 L92 44 L82 44 L82 50 Z" fill="#1f6f8b"/><rect x="66" y="72" width="20" height="24" rx="3" fill="#fff"/><circle cx="118" cy="52" r="10" fill="#cdeef7"/><circle cx="132" cy="72" r="7" fill="#cdeef7"/><circle cx="112" cy="88" r="6" fill="#cdeef7"/>'],
      [/خوراکی|خواربار|برنج|حبوبات|ماکارونی/, '<path d="M52 112 L58 52 Q80 40 102 52 L108 112 Z" fill="#e8dcc3"/><path d="M58 52 Q80 40 102 52 L100 66 Q80 56 60 66 Z" fill="#c9b48a"/><ellipse cx="80" cy="92" rx="16" ry="10" fill="#fff"/><rect x="116" y="44" width="16" height="68" rx="6" fill="#f0c75e"/><path d="M120 44 L120 112 M128 44 L128 112" stroke="#d9a83c" stroke-width="3"/>'],
      [/چای|قهوه/, '<rect x="52" y="52" width="44" height="60" rx="7" fill="#7a4a21"/><rect x="60" y="66" width="28" height="28" rx="4" fill="#f3e2c7"/><path d="M108 78 L138 78 L134 106 Q123 112 112 106 Z" fill="#fff"/><path d="M138 84 Q150 88 140 100" fill="none" stroke="#d8cfc4" stroke-width="5"/><path d="M118 66 Q114 58 118 50 M130 66 Q126 58 130 50" stroke="#b9a88f" stroke-width="4" fill="none" stroke-linecap="round"/>'],
      [/تنقلات|چیپس|پفک|شکلات/, '<path d="M56 112 L62 44 Q80 34 98 44 L104 112 Z" fill="#f4a259"/><path d="M62 44 Q80 34 98 44 L97 58 Q80 49 63 58 Z" fill="#d97b36"/><circle cx="80" cy="84" r="15" fill="#fff3e0"/><rect x="110" y="70" width="34" height="22" rx="4" fill="#6b4226"/><path d="M118 70 L118 92 M127 70 L127 92 M136 70 L136 92" stroke="#54331d" stroke-width="3"/>']
    ];
    var body = '<path d="M38 62 L146 62 L136 112 L48 112 Z" fill="#c9a86a"/><path d="M62 62 Q92 26 122 62" fill="none" stroke="#a98548" stroke-width="7"/><circle cx="72" cy="52" r="13" fill="#e4572e"/><circle cx="98" cy="46" r="13" fill="#f4a259"/><circle cx="120" cy="54" r="11" fill="#7ba23f"/>';
    for (var i = 0; i < scenes.length; i++) {
      if (scenes[i][0].test(c || '')) { body = scenes[i][1]; break; }
    }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 184 128">' + body + '</svg>';
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }
  function brandArt(b) {
    var letter = esc(String(b || '؟').trim().charAt(0) || '؟');
    var hues = ['#b08968', '#2a9d8f', '#e4572e', '#3a6ea5', '#7a4a21', '#9a5b2e'];
    var sum = 0;
    String(b || '').split('').forEach(function (ch) { sum += ch.charCodeAt(0); });
    var color = hues[sum % hues.length];
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 184 128">' +
      '<circle cx="92" cy="64" r="46" fill="' + color + '"/>' +
      '<circle cx="92" cy="64" r="46" fill="none" stroke="#ffffff" stroke-opacity=".55" stroke-width="4"/>' +
      '<text x="92" y="82" font-size="52" font-weight="bold" fill="#ffffff" ' +
      'text-anchor="middle" font-family="Tahoma, Arial, sans-serif">' + letter + '</text></svg>';
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }
  function brandImageSrc(b) {
    var custom = state.brandImages && state.brandImages[b];
    return custom || brandArt(b);
  }
  // Bundled photos (samples/cat-N.jpg, cached by the service worker) for the
  // sample categories. Exact names first, then the same keyword families as
  // categoryArt; anything else keeps the built-in illustration.
  var CATEGORY_PHOTOS = {
    'خوراکی': 'samples/cat-1.jpg', 'نوشیدنی': 'samples/cat-2.jpg',
    'کنسرو و آماده': 'samples/cat-3.jpg', 'کیک و بیسکویت': 'samples/cat-4.jpg',
    'لبنیات': 'samples/cat-5.jpg', 'بهداشتی': 'samples/cat-6.jpg',
    'شوینده': 'samples/cat-7.jpg'
  };
  var CATEGORY_PHOTO_RULES = [
    [/کیک|بیسکویت|شیرینی/, 'samples/cat-4.jpg'],
    [/نوشیدنی|آبمیوه|نوشابه/, 'samples/cat-2.jpg'],
    [/لبنی|شیر|ماست|پنیر/, 'samples/cat-5.jpg'],
    [/کنسرو|آماده|تن/, 'samples/cat-3.jpg'],
    [/شوینده|پاک/, 'samples/cat-7.jpg'],
    [/بهداشتی/, 'samples/cat-6.jpg'],
    [/خوراکی|خواربار|برنج|حبوبات|ماکارونی/, 'samples/cat-1.jpg']
  ];
  function categoryPhoto(c) {
    var name = String(c || '').trim();
    if (!name || name === 'همه') return '';
    if (CATEGORY_PHOTOS[name]) return CATEGORY_PHOTOS[name];
    // Keyword families that categoryArt draws before these (oil, meat, tea,
    // snacks) keep their own illustration.
    if (/روغن|گوشت|مرغ|پروتئین/.test(name) && !/خوراکی|خواربار/.test(name)) return '';
    for (var i = 0; i < CATEGORY_PHOTO_RULES.length; i++) {
      if (CATEGORY_PHOTO_RULES[i][0].test(name)) return CATEGORY_PHOTO_RULES[i][1];
    }
    return '';
  }
  function categoryImageSrc(c) {
    var custom = state.categoryImages && state.categoryImages[c];
    return custom || categoryPhoto(c) || categoryArt(c);
  }
  function categoryCirclesHtml(current) {
    var cats = D.categories(state);
    if (!cats.length) return '';
    var items = [{ name: '', label: 'همه' }].concat(cats.map(function (c) {
      return { name: c, label: c };
    }));
    return '<div class="cat-carousel" data-cat-carousel>' + items.map(function (it) {
      return '<button type="button" class="cat-slide' + (current === it.name ? ' active' : '') +
        '" data-cat-go="' + esc(it.name) + '">' +
        '<span class="cat-slide-card"><img alt="" src="' + categoryImageSrc(it.name || 'همه') + '"></span>' +
        '<span class="cat-slide-label">' + esc(it.label) + '</span></button>';
    }).join('') + '</div>';
  }
  function bindCategoryCarousel() {
    $view.querySelectorAll('[data-cat-carousel]').forEach(function (track) {
      function update() {
        var mid = track.scrollLeft + track.clientWidth / 2;
        track.querySelectorAll('.cat-slide').forEach(function (slide) {
          var center = slide.offsetLeft + slide.offsetWidth / 2;
          var dist = Math.min(1, Math.abs(center - mid) / (slide.offsetWidth || 1));
          var scale = 1.22 - dist * 0.34;
          var lift = (1 - dist) * -14;
          slide.style.transform = 'translateY(' + lift + 'px) scale(' + scale + ')';
          slide.style.opacity = String(1 - dist * 0.35);
          slide.style.zIndex = String(10 - Math.round(dist * 10));
        });
      }
      track.addEventListener('scroll', function () {
        window.requestAnimationFrame(update);
      }, { passive: true });
      var active = track.querySelector('.cat-slide.active');
      if (active) {
        track.scrollLeft = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
      }
      update();
    });
  }
  // Himart-style festival section: coloured band, fire title, live
  // countdown boxes (days:hours:minutes:seconds) and a horizontal row.
  function countdownHtml(endMs) {
    if (!endMs || endMs <= Date.now()) return '';
    function box(v) {
      return '<span class="cd-box">' + D.faDigits(String(v).padStart(2, '0')) + '</span>';
    }
    var diff = Math.max(0, Math.floor((endMs - Date.now()) / 1000));
    var d = Math.floor(diff / 86400), h = Math.floor(diff % 86400 / 3600);
    var m = Math.floor(diff % 3600 / 60), sec = diff % 60;
    return '<span class="countdown" data-countdown-end="' + endMs + '" dir="ltr">' +
      box(d) + '<i>:</i>' + box(h) + '<i>:</i>' + box(m) + '<i>:</i>' + box(sec) + '</span>';
  }
  function bindCountdowns() {
    if (window.__cdTimer) { clearInterval(window.__cdTimer); window.__cdTimer = null; }
    var els = $view.querySelectorAll('[data-countdown-end]');
    if (!els.length) return;
    function tick() {
      var alive = false;
      els.forEach(function (el) {
        if (!document.body.contains(el)) return;
        alive = true;
        var diff = Math.max(0, Math.floor((Number(el.getAttribute('data-countdown-end')) - Date.now()) / 1000));
        var parts = [Math.floor(diff / 86400), Math.floor(diff % 86400 / 3600),
          Math.floor(diff % 3600 / 60), diff % 60];
        el.querySelectorAll('.cd-box').forEach(function (b, i) {
          b.textContent = D.faDigits(String(parts[i]).padStart(2, '0'));
        });
      });
      if (!alive && window.__cdTimer) { clearInterval(window.__cdTimer); window.__cdTimer = null; }
    }
    window.__cdTimer = setInterval(tick, 1000);
  }
  function festivalSectionHtml(title, cls, items, figures, endMs) {
    if (!items.length) return '';
    return '<section class="festival ' + cls + '">' +
      '<div class="festival-head"><h3>🔥 ' + esc(title) + '</h3>' + countdownHtml(endMs) + '</div>' +
      '<div class="h-scroll-row">' +
      items.slice(0, 20).map(function (p) { return shopCardHtml(p, figures, 'data-store-add'); }).join('') +
      '</div></section>';
  }
  function discountEndMs(items, fallbackEndOfToday) {
    var ends = items.map(function (p) { return p.discountEnd; }).filter(Boolean).sort();
    if (ends.length) return new Date(ends[0] + 'T23:59:59').getTime();
    if (fallbackEndOfToday) {
      var t = new Date(); t.setHours(23, 59, 59, 999); return t.getTime();
    }
    return null;
  }
  function discountSectionsHtml(figures) {
    var html = '';
    // Active filters apply everywhere, including discount sections:
    // only discounted products matching the filter are shown.
    function matchesFilter(p) {
      if (storeUi.brand && p.brand !== storeUi.brand) return false;
      if (storeUi.category && p.category !== storeUi.category) return false;
      if (storeUi.committed && storeUi.committed.trim()) {
        var q = storeUi.committed.trim();
        var hay = (p.name || '') + ' ' + (p.brand || '') + ' ' + (p.category || '');
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    }
    function aliveDiscounted(p) {
      return D.alive(p) && p.active && matchesFilter(p);
    }
    // Campaigns (admin-made festivals, e.g. «جشنواره سن‌ایچ»): blue band.
    (state.campaigns || []).forEach(function (c) {
      if (!c || c.active === false) return;
      var items = state.products.filter(function (p) {
        if (!aliveDiscounted(p)) return false;
        if (c.scope === 'brand' && String(c.brand || '') !== String(p.brand || '')) return false;
        if (c.scope === 'category' && String(c.category || '') !== String(p.category || '')) return false;
        return !!D.campaignDiscount(state, p);
      });
      var endMs = c.end ? new Date(c.end + 'T23:59:59').getTime() : null;
      html += festivalSectionHtml(c.title || 'جشنواره تخفیف', 'festival-blue', items, figures, endMs);
    });
    // Product discount types, each with its own colour band.
    [['special', 'شگفت‌انگیز', 'festival-green', false],
     ['day', 'تخفیف روز', 'festival-orange', true],
     ['friday', 'تخفیف جمعه', 'festival-teal', true]
    ].forEach(function (cfg) {
      var items = state.products.filter(function (p) {
        var d = D.discountInfo(p);
        return aliveDiscounted(p) && d && d.type === cfg[0];
      });
      html += festivalSectionHtml(cfg[1], cfg[2], items, figures, discountEndMs(items, cfg[3]));
    });
    // Brand festivals: discounted products grouped by brand, blue band,
    // named «جشنواره <brand>» like Himart.
    var byBrand = {};
    state.products.forEach(function (p) {
      if (!aliveDiscounted(p) || !p.brand) return;
      if (!D.discountInfo(p) && !D.campaignDiscount(state, p)) return;
      (byBrand[p.brand] = byBrand[p.brand] || []).push(p);
    });
    Object.keys(byBrand).slice(0, 8).forEach(function (brand) {
      var items = byBrand[brand];
      html += festivalSectionHtml('جشنواره ' + brand, 'festival-blue', items, figures,
        discountEndMs(items, false));
    });
    return html;
  }
  function categoryChips(id, cats, current) {
    return '<div class="chip-row" id="' + id + '">' +
      '<button type="button" class="chip' + (!current ? ' active' : '') +
      '" data-chip-cat="">همه</button>' +
      cats.map(function (c) {
        return '<button type="button" class="chip' + (current === c ? ' active' : '') +
          '" data-chip-cat="' + esc(c) + '">' + esc(c) + '</button>';
      }).join('') + '</div>';
  }
  function bindCategoryChips(id, onPick) {
    var box = document.getElementById(id);
    if (!box) return;
    box.querySelectorAll('[data-chip-cat]').forEach(function (btn) {
      btn.onclick = function () { onPick(btn.getAttribute('data-chip-cat')); };
    });
  }
  function searchBoxHtml(id, placeholder, value) {
    return '<div class="suggest-wrap search-box"><span class="search-icon">🔍</span>' +
      '<input class="input" id="' + id + '" placeholder="' + placeholder +
      '" value="' + esc(value) + '"></div>';
  }

  // ------------------------------------------------------------ sheet/modal
  function openSheet(html) {
    $overlay.innerHTML =
      '<div class="sheet-backdrop" data-close-sheet><div class="sheet" role="dialog">' + html + '</div></div>';
    var backdrop = $overlay.firstChild;
    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop) closeSheet();
    });
    return backdrop.querySelector('.sheet');
  }
  function closeSheet() { $overlay.innerHTML = ''; }

  function confirmSheet(title, bodyHtml, confirmLabel, danger) {
    return new Promise(function (resolve) {
      var sheet = openSheet(
        '<h3>' + esc(title) + '</h3><div>' + bodyHtml + '</div>' +
        '<div class="btn-row">' +
        '<button class="btn" data-act="no">انصراف</button>' +
        '<button class="btn ' + (danger ? 'danger' : 'primary') + '" data-act="yes">' + esc(confirmLabel) + '</button>' +
        '</div>');
      sheet.querySelector('[data-act="no"]').onclick = function () { closeSheet(); resolve(false); };
      sheet.querySelector('[data-act="yes"]').onclick = function () { closeSheet(); resolve(true); };
    });
  }

  function field(label, inner) {
    return '<div class="field"><label>' + esc(label) + '</label>' + inner + '</div>';
  }
  function faDigitsPlain(n) {
    return String(n).replace(/\d/g, function (d) { return '۰۱۲۳۴۵۶۷۸۹'[d]; });
  }
  // Gregorian <-> Jalali (Shamsi) conversion
  function gregToJalali(gy, gm, gd) {
    var gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
    var jy = gy <= 1600 ? 0 : 979;
    gy -= gy <= 1600 ? 621 : 1600;
    var gy2 = gm > 2 ? gy + 1 : gy;
    var days = 365 * gy + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100) +
      Math.floor((gy2 + 399) / 400) - 80 + gd + gdm[gm - 1];
    jy += 33 * Math.floor(days / 12053);
    days %= 12053;
    jy += 4 * Math.floor(days / 1461);
    days %= 1461;
    if (days > 365) { jy += Math.floor((days - 1) / 365); days = (days - 1) % 365; }
    var jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
    var jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
    return [jy, jm, jd];
  }
  function jalaliToGreg(jy, jm, jd) {
    jy += 1595;
    var days = -355668 + 365 * jy + Math.floor(jy / 33) * 8 +
      Math.floor(((jy % 33) + 3) / 4) + jd +
      (jm < 7 ? (jm - 1) * 31 : (jm - 7) * 30 + 186);
    var gy = 400 * Math.floor(days / 146097);
    days %= 146097;
    if (days > 36524) {
      gy += 100 * Math.floor(--days / 36524);
      days %= 36524;
      if (days >= 365) days++;
    }
    gy += 4 * Math.floor(days / 1461);
    days %= 1461;
    if (days > 365) { gy += Math.floor((days - 1) / 365); days = (days - 1) % 365; }
    var gd = days + 1;
    var leap = (gy % 4 === 0 && gy % 100 !== 0) || gy % 400 === 0;
    var sal = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    var gm = 1;
    while (gm <= 12 && gd > sal[gm]) { gd -= sal[gm]; gm++; }
    return [gy, gm, gd];
  }
  var JALALI_MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
    'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
  function jalaliLabel(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '';
    var g = iso.split('-').map(Number);
    var j = gregToJalali(g[0], g[1], g[2]);
    return faDigitsPlain(j[2]) + ' ' + JALALI_MONTHS[j[1] - 1] + ' ' + faDigitsPlain(j[0]);
  }
  function dateInput(name, value) {
    return '<div class="date-wrap">' +
      '<input type="hidden" name="' + name + '" value="' + esc(value || '') + '">' +
      '<button type="button" class="input date-input" data-date-btn>' +
      (value ? esc(jalaliLabel(value)) : 'انتخاب تاریخ') + '</button>' +
      '<span class="date-icon">📅</span></div>';
  }
  function bindDateInputs(root) {
    (root || $view).querySelectorAll('[data-date-btn]').forEach(function (btn) {
      btn.onclick = function () {
        openWheelDatePicker(btn.parentNode.querySelector('input[type="hidden"]'), btn);
      };
    });
  }
  function openWheelDatePicker(hidden, btn) {
    var now = new Date();
    var cur;
    if (/^\d{4}-\d{2}-\d{2}$/.test(hidden.value)) {
      var g = hidden.value.split('-').map(Number);
      cur = gregToJalali(g[0], g[1], g[2]);
    } else {
      cur = gregToJalali(now.getFullYear(), now.getMonth() + 1, now.getDate());
    }
    var years = [];
    for (var y = cur[0] - 2; y <= cur[0] + 6; y++) years.push(y);
    function wheel(id, items, selectedIdx) {
      return '<div class="wheel" id="' + id + '"><div class="wheel-pad"></div>' +
        items.map(function (it, i) {
          return '<div class="wheel-item' + (i === selectedIdx ? ' sel' : '') +
            '" data-i="' + i + '">' + it + '</div>';
        }).join('') + '<div class="wheel-pad"></div></div>';
    }
    var days = [];
    for (var d = 1; d <= 31; d++) days.push(faDigitsPlain(d));
    var sheet = openSheet(
      '<h3>انتخاب تاریخ شمسی</h3>' +
      '<div class="wheel-wrap">' +
      '<div class="wheel-col"><div class="wheel-title">روز</div>' +
      wheel('wheel-day', days, cur[2] - 1) + '</div>' +
      '<div class="wheel-col"><div class="wheel-title">ماه</div>' +
      wheel('wheel-month', JALALI_MONTHS, cur[1] - 1) + '</div>' +
      '<div class="wheel-col"><div class="wheel-title">سال</div>' +
      wheel('wheel-year', years.map(faDigitsPlain), Math.max(0, years.indexOf(cur[0]))) + '</div>' +
      '<div class="wheel-highlight"></div></div>' +
      '<div class="btn-row">' +
      '<button type="button" class="btn" id="wheel-clear">بدون تاریخ</button>' +
      '<button type="button" class="btn" data-close>انصراف</button>' +
      '<button type="button" class="btn primary" id="wheel-ok">✓ تأیید</button></div>');
    var itemH = 44;
    ['wheel-day', 'wheel-month', 'wheel-year'].forEach(function (id) {
      var el = sheet.querySelector('#' + id);
      var sel = el.querySelector('.wheel-item.sel');
      var idx = sel ? Number(sel.getAttribute('data-i')) : 0;
      requestAnimationFrame(function () { el.scrollTop = idx * itemH; });
      el.addEventListener('scroll', function () {
        var i2 = Math.round(el.scrollTop / itemH);
        el.querySelectorAll('.wheel-item').forEach(function (it, i) {
          it.classList.toggle('sel', i === i2);
        });
      }, { passive: true });
    });
    function pick(id) {
      var el = sheet.querySelector('#' + id);
      return Math.round(el.scrollTop / itemH);
    }
    sheet.querySelector('[data-close]').onclick = closeSheet;
    sheet.querySelector('#wheel-clear').onclick = function () {
      hidden.value = ''; btn.textContent = 'انتخاب تاریخ'; closeSheet();
    };
    sheet.querySelector('#wheel-ok').onclick = function () {
      var jm = Math.min(12, Math.max(1, pick('wheel-month') + 1));
      var jy = years[Math.min(years.length - 1, Math.max(0, pick('wheel-year')))];
      var maxDay = jm <= 6 ? 31 : jm <= 11 ? 30 : 29;
      var jd = Math.min(maxDay, Math.max(1, pick('wheel-day') + 1));
      var g2 = jalaliToGreg(jy, jm, jd);
      hidden.value = g2[0] + '-' + String(g2[1]).padStart(2, '0') + '-' +
        String(g2[2]).padStart(2, '0');
      btn.textContent = jalaliLabel(hidden.value);
      closeSheet();
    };
  }
  function textInput(name, value, attrs) {
    return '<input class="input" name="' + name + '" value="' + esc(value == null ? '' : value) + '" ' + (attrs || '') + '>';
  }
  function numInput(name, value, attrs) {
    return '<input class="input" name="' + name + '" inputmode="numeric" value="' +
      esc(value == null ? '' : value) + '" ' + (attrs || '') + '>';
  }
  // Money input: grouped Persian digits while typing (۷۵٬۰۰۰), parsed back
  // to an integer by parseNum. data-money marks it for the global formatter.
  function moneyInput(name, value, attrs) {
    var shown = (value === '' || value == null) ? '' : faNum(parseNum(value));
    return '<input class="input" name="' + name + '" inputmode="numeric" data-money="1" value="' +
      esc(shown) + '" ' + (attrs || '') + '>';
  }
  function formValues(form) {
    var out = {};
    new FormData(form).forEach(function (v, k) { out[k] = v; });
    return out;
  }

  // ------------------------------------------- round 3 input UX (global)
  // 1) Tapping a field selects its whole content for easy replacement.
  //    Programmatic refocus after a search re-render must NOT select (the
  //    user is mid-typing), so search handlers set suppressSelectAll first.
  // 2) When the keyboard opens, the focused field scrolls above it.
  // 3) Money inputs reformat with ٬ separators while typing.
  var suppressSelectAll = false;
  function refocusSearch(el, pos) {
    if (!el) return;
    suppressSelectAll = true;
    el.focus();
    try { el.setSelectionRange(pos, pos); } catch (e) { /* noop */ }
    setTimeout(function () { suppressSelectAll = false; }, 50);
  }
  if (document.addEventListener) document.addEventListener('focusin', function (e) {
    var el = e.target;
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    if (['checkbox', 'radio', 'file', 'hidden', 'submit', 'button'].indexOf(type) !== -1) return;
    if (!suppressSelectAll) {
      setTimeout(function () {
        try { el.select(); } catch (err) { /* noop */ }
      }, 30);
    }
    // Keep the field + label visible above the on-screen keyboard. Sticky
    // search bars are already pinned, so leave those alone.
    if (!el.closest || !el.closest('.sticky-search')) {
      setTimeout(function () {
        if (document.activeElement === el && el.scrollIntoView) {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }, 350);
    }
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () {
      var el = document.activeElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
          !(el.closest && el.closest('.sticky-search')) && el.scrollIntoView) {
        setTimeout(function () {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }, 60);
      }
    });
  }
  if (document.addEventListener) document.addEventListener('input', function (e) {
    var el = e.target;
    if (!el || !el.getAttribute || el.getAttribute('data-money') !== '1') return;
    var raw = el.value;
    var digitsBefore = raw.slice(0, el.selectionStart || 0)
      .replace(/[^0-9۰-۹٠-٩]/g, '').length;
    var neg = /^\s*[-−]/.test(raw);
    var digits = raw.replace(/[^0-9۰-۹٠-٩]/g, '');
    if (!digits) { el.value = neg ? '−' : ''; return; }
    var formatted = (neg ? '−' : '') + faNum(parseNum(digits));
    if (formatted === raw) return;
    el.value = formatted;
    // Restore caret after the same count of digits.
    var pos = 0, seen = 0;
    while (pos < formatted.length && seen < digitsBefore) {
      if (/[0-9۰-۹]/.test(formatted[pos])) seen++;
      pos++;
    }
    try { el.setSelectionRange(pos, pos); } catch (err) { /* noop */ }
  });

  // ------------------------------------------------ search autocomplete
  // Live suggestion list under a search box, updated per typed letter.
  // getSuggestions(query) -> [{title, meta, thumbHtml, value}]
  // onPick(item) applies the choice. Views re-render on each keystroke, so
  // they call maybeShowSuggestions(input) after restoring focus.
  var lastSearchInputId = null;
  function attachAutocomplete(input, getSuggestions, onPick) {
    if (!input) return;
    var wrap = input.parentElement;
    if (!wrap || !wrap.classList.contains('suggest-wrap')) return;
    function hide() {
      var box = wrap.querySelector('.suggest-box');
      if (box) box.remove();
    }
    function show() {
      hide();
      var q = input.value.trim();
      if (!q) return;
      var items = getSuggestions(q) || [];
      if (!items.length) return;
      var box = document.createElement('div');
      box.className = 'suggest-box';
      box.innerHTML = items.map(function (it, i) {
        return '<button type="button" class="suggest-item" data-sg="' + i + '">' +
          (it.thumbHtml || '') +
          '<span class="sg-main"><span class="sg-name">' + esc(it.title) + '</span>' +
          (it.meta ? '<br><span class="sg-meta">' + esc(it.meta) + '</span>' : '') +
          '</span></button>';
      }).join('');
      wrap.appendChild(box);
      box.querySelectorAll('[data-sg]').forEach(function (btn) {
        var pick = function (ev) {
          ev.preventDefault();
          hide();
          onPick(items[Number(btn.getAttribute('data-sg'))]);
        };
        btn.addEventListener('mousedown', pick);
        btn.addEventListener('touchstart', pick, { passive: false });
      });
    }
    input.addEventListener('input', function () {
      lastSearchInputId = input.id;
      show();
    });
    input.addEventListener('focus', function () {
      lastSearchInputId = input.id;
      show();
    });
    input.addEventListener('blur', function () { setTimeout(hide, 180); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') hide();
    });
    input._showSuggestions = show;
    if (lastSearchInputId === input.id && input.value.trim()) show();
  }
  function productSuggestions(activeOnly) {
    return function (q) {
      return D.suggestProducts(state, q, 8, activeOnly).map(function (p) {
        return {
          title: p.name, value: p.name, productId: p.id,
          meta: (p.brand ? p.brand + ' · ' : '') + money(p.salePrice),
          thumbHtml: thumbHtml(p, 'thumb')
        };
      });
    };
  }

  // ------------------------------------------------------------ image utils
  function loadBitmap(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file).catch(function () { return loadViaImg(file); });
    }
    return loadViaImg(file);
  }
  function loadViaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function (e) { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }
  function drawToBlob(source, maxDim, quality) {
    var w = source.width, h = source.height;
    var scale = Math.min(1, maxDim / Math.max(w, h));
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
    return new Promise(function (resolve, reject) {
      if (typeof canvas.toBlob !== 'function') { reject(new Error('canvas.toBlob در دسترس نیست')); return; }
      canvas.toBlob(function (b) {
        if (b) resolve(b); else reject(new Error('ساخت عکس فشرده ناموفق بود'));
      }, 'image/jpeg', quality);
    });
  }
  // Compress to max 1280px JPEG q0.8 + 320px thumbnail.
  function processImageFile(file) {
    if (!file || !/^image\//.test(file.type)) {
      return Promise.reject(new Error('فایل انتخاب‌شده عکس نیست'));
    }
    if (file.size > 25 * 1024 * 1024) {
      return Promise.reject(new Error('حجم عکس بیش از حد زیاد است'));
    }
    return loadBitmap(file).then(function (bmp) {
      return Promise.all([drawToBlob(bmp, 1280, 0.8), drawToBlob(bmp, 320, 0.75)]);
    }).then(function (blobs) {
      return { blob: blobs[0], thumbBlob: blobs[1] };
    }).catch(function (e) {
      // Compression path failed on this device (canvas/WebView quirks):
      // keep the original file rather than losing the user's photo.
      if (window.console) console.warn('image compression failed, keeping original', e);
      return { blob: file, thumbBlob: file };
    });
  }
  function registerImage(record) {
    var thumbUrl = '', url = '';
    try { thumbUrl = URL.createObjectURL(record.thumbBlob || record.blob); } catch (e) { /* no preview */ }
    try { url = URL.createObjectURL(record.blob); } catch (e) { url = thumbUrl; }
    images[record.id] = { record: record, thumbUrl: thumbUrl, url: url };
  }
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }
  function base64ToBlob(b64, mime) {
    var bin = atob(b64 || '');
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'image/jpeg' });
  }
  function download(filename, blob) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  // -------------------------------------------------------------- dashboard
  function jalaliMonthStartIso() {
    var parts = new Intl.DateTimeFormat('fa-IR-u-nu-latn', {
      year: 'numeric', month: 'numeric', day: 'numeric'
    }).formatToParts(new Date());
    var day = 1;
    parts.forEach(function (p) { if (p.type === 'day') day = Number(p.value); });
    var d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - (day - 1));
    return d.toISOString();
  }
  function todayStartIso() {
    var d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString();
  }

  function viewDashboard() {
    var products = state.products.filter(D.alive);
    var figures = D.stockFiguresAll(state);
    var inStock = 0, outStock = 0;
    products.forEach(function (p) {
      var f = figures[p.id];
      if (f && f.available > 0) inStock++; else outStock++;
    });
    var low = D.lowStockProducts(state);
    var today = D.salesSummary(state, todayStartIso());
    var month = D.salesSummary(state, jalaliMonthStartIso());
    var unpaid = D.unpaidTotal(state);
    var backupWarn = '';
    var last = state.settings.lastBackupAt;
    if (products.length && (!last || (Date.now() - new Date(last).getTime()) > 7 * 864e5)) {
      backupWarn = '<div class="alert">⚠️ بیش از یک هفته از آخرین پشتیبان‌گیری گذشته است. ' +
        '<button class="btn small" data-go="settings">پشتیبان‌گیری</button></div>';
    }
    var bannerSeen = window.__bannerAnimSeen;
    window.__bannerAnimSeen = true;
    var html = '<div class="shop-banner' + (bannerSeen ? ' no-anim' : '') + '"><div class="banner-title">⭐ پیشنهاد ویژه</div>' +
      '<div class="banner-sub">خرید عمده برای مغازه‌دارها — قیمت تک و کارتن، قیمت مصرف‌کننده و تخفیف‌ها</div>' +
      '<button class="btn primary" data-go="storefront">🛍 کاتالوگ مشتری</button></div>' +
      categoryCirclesHtml('') + brandRowHtml() + discountSectionsHtml(figures) +
      '<h2 class="section-title">داشبورد' +
      (state.settings.businessName ? ' — ' + esc(state.settings.businessName) : '') + '</h2>' +
      backupWarn +
      '<div class="stat-grid">' +
      statCard('کل کالاها', faNum(products.length), 'catalog') +
      statCard('کالای موجود', faNum(inStock), 'catalog-in') +
      statCard('ناموجود', faNum(outStock), 'catalog-out', outStock ? 'danger' : '') +
      statCard('نزدیک به اتمام', faNum(low.length), 'catalog-low', low.length ? 'warn' : '') +
      statCard('سفارش‌های امروز', faNum(today.orderCount), 'orders') +
      statCard('فروش امروز', money(today.total), 'reports') +
      statCard('فروش این ماه', money(month.total), 'reports') +
      (hideCost() ? '' : statCard('سود ناخالص این ماه', money(month.grossProfit), 'reports')) +
      (hideCost() ? '' : statCard('مطالبات پرداخت‌نشده', money(unpaid), 'customers', unpaid ? 'warn' : '')) +
      (hideCost() ? '' : statCard('ارزش موجودی انبار', money(D.inventoryValue(state)), 'inventory')) +
      '</div>';
    if (low.length) {
      html += '<h3 class="sub-title">کالاهای کم‌موجود</h3>' + low.slice(0, 8).map(function (p) {
        return '<div class="card product-list-item" data-open-product="' + esc(p.id) + '">' +
          thumbHtml(p, 'thumb') +
          '<div style="flex:1"><div><strong>' + esc(p.name) + '</strong></div>' +
          '<div class="muted">حداقل موجودی: ' + faNum(p.minStock) + '</div></div>' +
          stockBadge(p, figures[p.id]) + '</div>';
      }).join('');
    }
    if (!products.length) {
      html += '<div class="empty">هنوز کالایی ثبت نشده است.<br><br>' +
        '<button class="btn primary" data-go="product-new">＋ افزودن اولین کالا</button>' +
        (hideCost() ? '' : '<br><br><button class="btn" id="dash-samples">افزودن ۲۰ کالای نمونه</button>') +
        '</div>';
    }
    $view.innerHTML = html;
    bindCommon();
    bindStoreCards($view);
    bindShopNav();
    var ds = document.getElementById('dash-samples');
    if (ds) ds.onclick = addSamplesFlow;
  }
  function statCard(label, value, goTarget, cls) {
    return '<button class="stat-card" data-go="' + goTarget + '">' +
      '<div class="stat-label">' + esc(label) + '</div>' +
      '<div class="stat-value ' + (cls || '') + '">' + esc(value) + '</div></button>';
  }

  function bindShopNav() {
    bindCategoryCarousel();
    $view.querySelectorAll('[data-brand-go]').forEach(function (el) {
      el.onclick = function () {
        if (route.name === 'storefront') { storeUi.brand = el.getAttribute('data-brand-go'); render(); }
        else { catalogUi.brand = el.getAttribute('data-brand-go'); go('catalog'); }
      };
    });
    $view.querySelectorAll('[data-cat-go]').forEach(function (el) {
      el.onclick = function () {
        if (route.name === 'storefront') { storeUi.category = el.getAttribute('data-cat-go'); render(); }
        else { catalogUi.category = el.getAttribute('data-cat-go'); go('catalog'); }
      };
    });
  }

  // Recently viewed: products this customer opened, newest first,
  // kept on this phone. Previous purchases: products from past orders.
  function recentlyViewedIds() {
    try { return JSON.parse(localStorage.getItem('ason-recently-viewed') || '[]'); }
    catch (e) { return []; }
  }
  function recordRecentlyViewed(id) {
    try {
      var ids = recentlyViewedIds().filter(function (x) { return x !== id; });
      ids.unshift(id);
      localStorage.setItem('ason-recently-viewed', JSON.stringify(ids.slice(0, 20)));
    } catch (e) {}
  }
  function previousPurchaseProducts() {
    var seen = {}, out = [];
    (state.orders || []).slice()
      .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); })
      .forEach(function (o) {
        (o.lines || []).forEach(function (l) {
          if (seen[l.productId]) return;
          seen[l.productId] = true;
          var pr = productById(l.productId);
          if (pr && D.alive(pr) && pr.active) out.push(pr);
        });
      });
    return out.slice(0, 20);
  }
  function personalSectionsHtml(figures) {
    var html = '';
    var prev = previousPurchaseProducts();
    if (prev.length) {
      html += '<section class="festival festival-yellow">' +
        '<div class="festival-head"><h3>خریدهای قبلی</h3></div>' +
        '<div class="h-scroll-row">' +
        prev.map(function (p) { return shopCardHtml(p, figures, 'data-store-add'); }).join('') +
        '</div></section>';
    }
    var recent = recentlyViewedIds().map(productById).filter(function (p) {
      return p && D.alive(p) && p.active;
    });
    if (recent.length) {
      html += '<div class="section-head cat-row-head"><h3>👀 بازدیدهای اخیر شما</h3></div>' +
        '<div class="h-scroll-row">' +
        recent.map(function (p) { return shopCardHtml(p, figures, 'data-store-add'); }).join('') +
        '</div>';
    }
    return html;
  }

  // ------------------------------------------------- customer storefront
  // Clean catalog for shopkeeper customers: wholesale + consumer prices,
  // pack info, discounts, brands/categories and an order-request cart.
  // NEVER purchase price, profit, debtors, reports or backup.
  function storeLinesArray() {
    return Object.keys(storeCart).map(function (pid) {
      return { productId: pid, qty: storeCart[pid].qty, sellUnit: storeCart[pid].sellUnit };
    }).filter(function (l) { return l.qty > 0; });
  }
  function maybeShowFabricIntro() {
    if (document.body.classList.contains('admin-mode')) return;
    try {
      if (sessionStorage.getItem('fabricIntroSeen')) return;
    } catch (e) { return; }
    var curtain = document.createElement('div');
    curtain.className = 'fabric-curtain';
    curtain.innerHTML =
      '<div class="fabric-folds"></div>' +
      '<div class="fabric-content">' +
      '<div class="fabric-title">' + esc(state.settings.businessName || 'پخش مواد غذایی') + '</div>' +
      '<div class="fabric-sub">کاتالوگ کالا</div>' +
      '<div class="fabric-hint">▲ بکش بالا</div></div>';
    document.body.appendChild(curtain);
    var startY = null, dy = 0, dragging = false;
    function setPull(px) {
      var h = window.innerHeight || 700;
      var ratio = Math.min(1, Math.max(0, px / h));
      curtain.style.transform = 'translateY(' + (-px) + 'px)';
      curtain.style.setProperty('--wrinkle', String(Math.min(1, ratio * 2.2)));
      curtain.style.borderBottomLeftRadius = (ratio * 90) + 'px';
      curtain.style.borderBottomRightRadius = (ratio * 90) + 'px';
    }
    function open() {
      try { sessionStorage.setItem('fabricIntroSeen', '1'); } catch (e) {}
      curtain.classList.add('fabric-open');
      curtain.style.transform = 'translateY(-105%)';
      setTimeout(function () { curtain.remove(); }, 750);
    }
    curtain.addEventListener('pointerdown', function (e) {
      startY = e.clientY; dy = 0; dragging = true;
      curtain.classList.remove('fabric-open');
      curtain.setPointerCapture(e.pointerId);
    });
    curtain.addEventListener('pointermove', function (e) {
      if (!dragging || startY == null) return;
      dy = Math.max(0, startY - e.clientY);
      setPull(dy);
    });
    function endDrag() {
      if (!dragging) return;
      dragging = false;
      if (dy > (window.innerHeight || 700) * 0.22) open();
      else {
        curtain.classList.add('fabric-open');
        curtain.style.transform = 'translateY(0)';
        curtain.style.setProperty('--wrinkle', '0');
      }
      startY = null;
    }
    curtain.addEventListener('pointerup', endDrag);
    curtain.addEventListener('pointercancel', endDrag);
    curtain.addEventListener('click', function () {
      if (dy < 8) open();
    });
  }
  function viewStorefront() {
    var figures = D.stockFiguresAll(state);
    var searching = !!storeUi.committed.trim();
    var list = D.searchProducts(state, {
      query: storeUi.committed, category: storeUi.category, brand: storeUi.brand, activeOnly: true
    });
    var lines = storeLinesArray();
    var norm = [];
    try { norm = lines.length ? D.orderTotals(
      lines.map(function (l) {
        var p = productById(l.productId);
        var q = D.lineQuote(p, l.sellUnit, l.qty, null, state);
        return { qty: l.qty * q.info.factor, unitPrice: 0, lineTotal: q.lineTotal, lineDiscount: 0 };
      }), 0, 0) : { total: 0, itemCount: 0 };
    } catch (e) { norm = { total: 0, itemCount: 0 }; }
    var html = '<div class="shop-banner"><span class="banner-logo-wrap"><img class="banner-word" alt="آسون" src="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20viewBox%3D%220%200%20262%20140%22%20width%3D%22262%22%20height%3D%22140%22%3E%3Cg%20transform%3D%22translate%286%2C96%29%22%3E%3Cpath%20d%3D%22M31.819999999999997%20-42.827999999999996Q28.895999999999997%20-42.827999999999996%2027.218999999999998%20-44.634Q25.541999999999998%20-46.44%2025.541999999999998%20-49.535999999999994Q25.541999999999998%20-52.717999999999996%2027.132999999999996%20-54.524Q28.723999999999997%20-56.33%2031.819999999999997%20-56.33Q34.657999999999994%20-56.33%2036.334999999999994%20-54.56699999999999Q38.012%20-52.803999999999995%2038.012%20-49.535999999999994Q38.012%20-46.354%2036.292%20-44.590999999999994Q34.571999999999996%20-42.827999999999996%2031.819999999999997%20-42.827999999999996ZM31.045999999999996%2020.811999999999998Q23.563999999999997%2020.811999999999998%2017.974%2018.145999999999997Q11.953999999999999%2014.963999999999999%208.771999999999998%208.986999999999998Q5.59%203.01%205.59%20-4.558Q5.59%20-9.373999999999999%206.837%20-14.490999999999998Q8.084%20-19.607999999999997%2010.319999999999999%20-23.563999999999997H23.048Q21.671999999999997%20-18.662%2020.897999999999996%20-13.459Q20.124%20-8.256%2020.124%20-4.3Q20.124%201.8059999999999998%2023.348999999999997%205.460999999999999Q26.573999999999998%209.116%2031.647999999999996%209.116H33.711999999999996Q40.07599999999999%209.116%2043.12899999999999%205.504Q46.181999999999995%201.892%2046.181999999999995%20-4.558V-42.913999999999994H60.715999999999994V-3.9559999999999995Q60.715999999999994%2020.811999999999998%2034.056%2020.811999999999998Z%20M92.44999999999999%2021.156Q81.442%2021.156%2073.616%2016.598L79.03399999999999%206.191999999999999Q82.56%208.256%2085.828%208.943999999999999Q89.09599999999999%209.632%2092.02%209.632Q97.26599999999999%209.632%2099.889%207.2669999999999995Q102.512%204.901999999999999%20102.512%201.634V0.0H96.148Q85.484%200.0%2079.80799999999999%20-5.417999999999999Q74.13199999999999%20-10.835999999999999%2074.13199999999999%20-20.209999999999997Q74.13199999999999%20-27.176%2077.701%20-32.25Q81.27%20-37.324%2087.806%20-40.119Q94.342%20-42.913999999999994%20103.286%20-42.913999999999994H116.96V-11.524H128.57Q129.0%20-11.524%20129.0%20-11.18V-0.42999999999999994Q129.0%200.0%20128.57%200.0H116.96V1.634Q116.96%207.31%20114.079%2011.738999999999999Q111.198%2016.168%20105.737%2018.662Q100.276%2021.156%2092.44999999999999%2021.156ZM102.42599999999999%20-11.524V-31.389999999999997H99.93199999999999Q94.85799999999999%20-31.389999999999997%2091.84799999999998%20-28.595Q88.838%20-25.799999999999997%2088.838%20-20.639999999999997Q88.838%20-16.34%2091.11699999999999%20-13.931999999999999Q93.39599999999999%20-11.524%2097.696%20-11.524Z%20M191.09199999999998%200.0Q187.48%200.0%20184.04%20-1.7199999999999998Q180.6%20-3.4399999999999995%20177.676%20-6.622Q175.096%20-3.182%20171.35500000000002%20-1.591Q167.614%200.0%20162.712%200.0H127.624Q127.194%200.0%20127.194%20-0.42999999999999994V-11.18Q127.194%20-11.524%20127.624%20-11.524H137.858V-36.205999999999996H152.564V-11.524H159.186Q163.486%20-11.524%20165.378%20-13.759999999999998Q167.26999999999998%20-15.995999999999999%20167.26999999999998%20-21.5V-36.205999999999996H181.89V-20.296Q181.89%20-17.887999999999998%20181.632%20-16.081999999999997Q183.696%20-13.501999999999999%20185.631%20-12.512999999999998Q187.566%20-11.524%20190.748%20-11.524H196.07999999999998V-42.913999999999994H210.7V0.0Z%20M226.60999999999999%20-60.199999999999996H241.23V0.0H226.60999999999999ZM217.49399999999997%20-66.048Q218.01%20-71.896%20220.54699999999997%20-74.906Q223.08399999999997%20-77.916%20226.69599999999997%20-77.916Q228.932%20-77.916%20231.21099999999998%20-76.626Q233.48999999999998%20-75.336%20235.59699999999998%20-74.089Q237.70399999999998%20-72.842%20239.50999999999996%20-72.842Q241.48799999999997%20-72.842%20242.43399999999997%20-74.003Q243.37999999999997%20-75.164%20244.15399999999997%20-78.002H248.712Q248.28199999999998%20-72.412%20245.83099999999996%20-69.273Q243.37999999999997%20-66.134%20239.50999999999996%20-66.134Q237.27399999999997%20-66.134%20235.03799999999995%20-67.381Q232.80199999999996%20-68.628%20230.69499999999996%20-69.918Q228.58799999999997%20-71.208%20226.69599999999997%20-71.208Q224.71799999999996%20-71.208%20223.68599999999998%20-70.00399999999999Q222.65399999999997%20-68.8%20222.05199999999996%20-66.048Z%22%20fill%3D%22%2312355B%22/%3E%3C/g%3E%3C/svg%3E"><img class="banner-truck" alt="" src="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20viewBox%3D%220%200%20264%20150%22%20width%3D%22264%22%20height%3D%22150%22%3E%0A%20%20%3Cg%3E%0A%20%20%20%20%3C%21--%20speed%20/%20distribution%20lines%20--%3E%0A%20%20%20%20%3Crect%20x%3D%22228%22%20y%3D%2252%22%20width%3D%2230%22%20height%3D%229%22%20rx%3D%224.5%22%20fill%3D%22%23F2994A%22/%3E%0A%20%20%20%20%3Crect%20x%3D%22236%22%20y%3D%2272%22%20width%3D%2222%22%20height%3D%229%22%20rx%3D%224.5%22%20fill%3D%22%23F2994A%22%20opacity%3D%220.65%22/%3E%0A%20%20%20%20%3Crect%20x%3D%22228%22%20y%3D%2292%22%20width%3D%2230%22%20height%3D%229%22%20rx%3D%224.5%22%20fill%3D%22%23F2994A%22%20opacity%3D%220.35%22/%3E%0A%20%20%20%20%3C%21--%20cargo%20%3D%20supermarket%20shopping%20basket%20--%3E%0A%20%20%20%20%3Cpath%20d%3D%22M118%2038%20L220%2038%20L210%20104%20Q209%20110%20202%20110%20L136%20110%20Q129%20110%20128%20104%20Z%22%20fill%3D%22%230057FF%22/%3E%0A%20%20%20%20%3Crect%20x%3D%22112%22%20y%3D%2228%22%20width%3D%22114%22%20height%3D%2214%22%20rx%3D%227%22%20fill%3D%22%230057FF%22/%3E%0A%20%20%20%20%3Cg%20fill%3D%22%23FFFFFF%22%3E%0A%20%20%20%20%20%20%3Crect%20x%3D%22134%22%20y%3D%2254%22%20width%3D%229%22%20height%3D%2242%22%20rx%3D%224.5%22%20transform%3D%22rotate%284%20138%2075%29%22/%3E%0A%20%20%20%20%20%20%3Crect%20x%3D%22152%22%20y%3D%2254%22%20width%3D%229%22%20height%3D%2242%22%20rx%3D%224.5%22%20transform%3D%22rotate%282%20156%2075%29%22/%3E%0A%20%20%20%20%20%20%3Crect%20x%3D%22170%22%20y%3D%2254%22%20width%3D%229%22%20height%3D%2242%22%20rx%3D%224.5%22/%3E%0A%20%20%20%20%20%20%3Crect%20x%3D%22188%22%20y%3D%2254%22%20width%3D%229%22%20height%3D%2242%22%20rx%3D%224.5%22%20transform%3D%22rotate%28-2%20192%2075%29%22/%3E%0A%20%20%20%20%20%20%3Crect%20x%3D%22204%22%20y%3D%2254%22%20width%3D%229%22%20height%3D%2242%22%20rx%3D%224.5%22%20transform%3D%22rotate%28-4%20208%2075%29%22/%3E%0A%20%20%20%20%3C/g%3E%0A%20%20%20%20%3C%21--%20cab%20--%3E%0A%20%20%20%20%3Cpath%20d%3D%22M112%20108%20L112%2052%20Q112%2044%20104%2044%20L88%2044%20Q80%2044%2074%2052%20L52%2080%0A%20%20%20%20%20%20%20%20%20%20%20%20%20Q36%2086%2030%2094%20Q26%20100%2030%20104%20Q33%20108%2040%20108%20Z%22%20fill%3D%22%230057FF%22/%3E%0A%20%20%20%20%3C%21--%20window%20%28negative%20space%29%20--%3E%0A%20%20%20%20%3Cpath%20d%3D%22M100%2056%20L88%2056%20Q84%2056%2080%2061%20L64%2081%20L100%2081%20Z%22%20fill%3D%22%23FFFFFF%22/%3E%0A%20%20%20%20%3C%21--%20road%20line%20--%3E%0A%20%20%20%20%3Crect%20x%3D%2214%22%20y%3D%22126%22%20width%3D%22222%22%20height%3D%228%22%20rx%3D%224%22%20fill%3D%22%230057FF%22%20opacity%3D%220.18%22/%3E%0A%20%20%20%20%3C%21--%20wheels%20--%3E%0A%20%20%20%20%3Ccircle%20cx%3D%2272%22%20cy%3D%22112%22%20r%3D%2219%22%20fill%3D%22%230057FF%22/%3E%0A%20%20%20%20%3Ccircle%20cx%3D%2272%22%20cy%3D%22112%22%20r%3D%228%22%20fill%3D%22%23FFFFFF%22/%3E%0A%20%20%20%20%3Ccircle%20cx%3D%2272%22%20cy%3D%22112%22%20r%3D%223.2%22%20fill%3D%22%23F2994A%22/%3E%0A%20%20%20%20%3Ccircle%20cx%3D%22178%22%20cy%3D%22112%22%20r%3D%2219%22%20fill%3D%22%230057FF%22/%3E%0A%20%20%20%20%3Ccircle%20cx%3D%22178%22%20cy%3D%22112%22%20r%3D%228%22%20fill%3D%22%23FFFFFF%22/%3E%0A%20%20%20%20%3Ccircle%20cx%3D%22178%22%20cy%3D%22112%22%20r%3D%223.2%22%20fill%3D%22%23F2994A%22/%3E%0A%20%20%3C/g%3E%3C/svg%3E"></span>' +
      '<div class="banner-sub">' + esc(state.settings.businessName || 'پخش مواد غذایی') +
      ' — قیمت عمده و مصرف‌کننده</div></div>' +
      '<div class="sticky-search">' + searchBoxHtml('store-search', 'جست‌وجوی کالا', storeUi.query) + '</div>' +
      categoryCirclesHtml(storeUi.category) +
      (storeUi.brand ? '<div class="alert">برند: <strong>' + esc(storeUi.brand) + '</strong> ' +
        '<button class="btn small" id="store-clear-brand">همه برندها</button></div>' : '') +
      (storeUi.category ? '<div class="alert">دسته‌بندی: <strong>' + esc(storeUi.category) + '</strong> ' +
        '<button class="btn small" id="store-clear-category">همه دسته‌بندی‌ها</button></div>' : '') +
      (searching ? '' : discountSectionsHtml(figures) + brandRowHtml() +
        ((!storeUi.brand && !storeUi.category) ? personalSectionsHtml(figures) : ''));
    var filtered = searching || storeUi.brand || storeUi.category;
    if (filtered) {
      html += '<h3 class="sub-title">' + (searching
        ? 'نتیجه جست‌وجوی «' + esc(storeUi.committed.trim()) + '»'
        : storeUi.brand && storeUi.category
          ? 'کالاهای ' + esc(storeUi.brand) + ' در ' + esc(storeUi.category)
          : storeUi.brand ? 'کالاهای ' + esc(storeUi.brand)
          : 'کالاهای ' + esc(storeUi.category)) + '</h3>';
      if (!list.length) html += '<div class="empty">کالایی پیدا نشد.</div>';
      else html += '<div class="product-grid">' + list.slice(0, 120).map(function (p) {
        return shopCardHtml(p, figures, 'data-store-add');
      }).join('') + '</div>';
      if (searching) html += discountSectionsHtml(figures) + brandRowHtml();
    } else {
      // Himart-style home: every category is its own horizontal row.
      var catsInOrder = D.categories(state);
      state.products.forEach(function (p) {
        if (D.alive(p) && p.active && p.category && catsInOrder.indexOf(p.category) === -1) {
          catsInOrder.push(p.category);
        }
      });
      var anyRow = false;
      catsInOrder.forEach(function (cat) {
        var items = list.filter(function (p) { return p.category === cat; });
        if (!items.length) return;
        anyRow = true;
        html += '<div class="section-head cat-row-head"><h3>' + categoryIcon(cat) + ' ' + esc(cat) +
          '</h3><button type="button" class="see-all" data-cat-go="' + esc(cat) +
          '">مشاهده همه ›</button></div>' +
          '<div class="h-scroll-row">' +
          items.slice(0, 20).map(function (p) { return shopCardHtml(p, figures, 'data-store-add'); }).join('') +
          '</div>';
      });
      var uncategorised = list.filter(function (p) { return !p.category; });
      if (uncategorised.length) {
        anyRow = true;
        html += '<div class="section-head cat-row-head"><h3>🛒 سایر کالاها</h3></div>' +
          '<div class="h-scroll-row">' +
          uncategorised.slice(0, 20).map(function (p) { return shopCardHtml(p, figures, 'data-store-add'); }).join('') +
          '</div>';
      }
      if (!anyRow) html += '<div class="empty">کالایی پیدا نشد.</div>';
    }
    html += '<div class="cart-bar-spacer"></div><div class="cart-sticky-bar">' +
      (lines.length
        ? '<div class="csb-info"><strong>' + faNum(lines.length) + ' قلم</strong>' +
          '<span class="muted">مبلغ قابل پرداخت: ' + money(norm.total) + '</span></div>' +
          '<button class="btn primary" id="store-open-cart">مشاهده سبد و درخواست سفارش</button>'
        : '<div class="csb-info"><strong>سبد خالی است</strong>' +
          '<span class="muted">روی افزودن هر کالا بزنید</span></div>' +
          '<button class="btn primary" disabled>مشاهده سبد و درخواست سفارش</button>') +
      '</div>';
    $view.innerHTML = html;
    bindCommon();
    bindStoreCards($view);
    bindShopNav();
    maybeShowFabricIntro();
    var search = document.getElementById('store-search');
    search.addEventListener('input', function () {
      storeUi.query = search.value;
      if (!search.value.trim() && storeUi.committed) {
        storeUi.committed = ''; render();
        refocusSearch(document.getElementById('store-search'), 0);
      }
    });
    search.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        storeUi.committed = search.value;
        render();
      }
    });
    attachAutocomplete(search, productSuggestions(true), function (it) {
      storeUi.query = it.value;
      storeUi.committed = it.value;
      render();
    });
    var cb = document.getElementById('store-clear-brand');
    if (cb) cb.onclick = function () { storeUi.brand = ''; render(); };
    var cc = document.getElementById('store-clear-category');
    if (cc) cc.onclick = function () { storeUi.category = ''; render(); };
    bindCountdowns();
    var openBtn = document.getElementById('store-open-cart');
    if (openBtn) openBtn.onclick = openStoreCartSheet;
  }
  function openStoreCartSheet() {
    var lines = storeLinesArray();
    var rows = lines.map(function (l) {
      var p = productById(l.productId);
      var q = D.lineQuote(p, l.sellUnit, l.qty, null, state);
      return { p: p, l: l, info: q.info, total: q.lineTotal };
    });
    var grand = rows.reduce(function (s2, r) { return s2 + r.total; }, 0);
    var retail = rows.every(function (r) { return r.info.retailPrice != null; })
      ? rows.reduce(function (s2, r) { return s2 + r.l.qty * r.info.retailPrice; }, 0) : null;
    var body = '<div class="row-between"><h3 style="margin:0">سبد درخواست سفارش</h3>' +
      '<button class="btn small" data-close>بازگشت</button></div>' +
      rows.map(function (r) {
        var hasPack = D.packInfo(r.p).hasPack;
        return '<div class="card cart-line" style="margin-top:12px"><div class="row">' +
          thumbHtml(r.p, 'thumb') +
          '<div style="flex:1"><strong>' + esc(r.p.name) + '</strong>' + packChip(r.p) +
          '<div class="muted">' + money(r.info.price) + ' × ' + faNum(r.l.qty) + ' ' +
          esc(r.info.unitLabel) +
          (r.info.discount ? ' <s class="old-price">' + money(r.info.listPrice) + '</s> ' +
            discountBadge(r.p) : '') + '</div>' +
          (r.info.retailPrice != null
            ? '<div class="muted">مصرف‌کننده: ' + money(r.info.retailPrice) + '</div>' : '') +
          (hasPack ? '<div class="segmented" style="margin-top:6px">' +
            '<button type="button" class="seg-btn' + (r.l.sellUnit === 'pack' ? ' active' : '') +
            '" data-store-unit="pack" data-pid="' + esc(r.p.id) + '">' + esc(D.packInfo(r.p).packUnit) + '</button>' +
            '<button type="button" class="seg-btn' + (r.l.sellUnit === 'base' ? ' active' : '') +
            '" data-store-unit="base" data-pid="' + esc(r.p.id) + '">' + esc(r.p.unit) + '</button></div>' : '') +
          '<div class="cart-line-total">' + priceHtml(r.total) + '</div></div>' +
          '<div class="qty-ctrl"><button data-store-sheet-dec="' + esc(r.p.id) + '">−</button>' +
          '<span class="qty-val">' + faNum(r.l.qty) + '</span>' +
          '<button data-store-sheet-inc="' + esc(r.p.id) + '">＋</button></div></div></div>';
      }).join('') +
      '<div class="card"><div class="totals">' +
      '<div><span>جمع قیمت مصرف‌کننده</span><span>' +
      (retail != null ? money(retail) : 'قابل محاسبه نیست') + '</span></div>' +
      '<div class="grand"><span>مبلغ قابل پرداخت</span><span>' + money(grand) + '</span></div>' +
      '</div><div class="btn-row">' +
      '<button class="btn" id="store-copy">📋 کپی درخواست سفارش</button>' +
      '<button class="btn primary" id="store-submit">ثبت درخواست سفارش</button></div></div>';
    var sheet = openSheet(body);
    sheet.querySelector('[data-close]').onclick = function () { closeSheet(); render(); };
    sheet.querySelectorAll('[data-store-sheet-inc]').forEach(function (el) {
      el.onclick = function () { storeCart[el.getAttribute('data-store-sheet-inc')].qty++; openStoreCartSheet(); };
    });
    sheet.querySelectorAll('[data-store-sheet-dec]').forEach(function (el) {
      el.onclick = function () {
        var pid = el.getAttribute('data-store-sheet-dec');
        storeCart[pid].qty--;
        if (storeCart[pid].qty <= 0) { delete storeCart[pid]; closeSheet(); render(); return; }
        openStoreCartSheet();
      };
    });
    sheet.querySelectorAll('[data-store-unit]').forEach(function (el) {
      el.onclick = function () {
        storeCart[el.getAttribute('data-pid')].sellUnit = el.getAttribute('data-store-unit');
        openStoreCartSheet();
      };
    });
    sheet.querySelector('#store-copy').onclick = function () {
      var text = 'درخواست سفارش:\n' + rows.map(function (r) {
        return r.p.name + ' — ' + r.l.qty + ' ' + r.info.unitLabel + ' — ' + r.total + ' تومان';
      }).join('\n') + '\nمبلغ قابل پرداخت: ' + grand + ' تومان';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { toast('درخواست سفارش کپی شد'); });
      } else toast('کپی خودکار در این دستگاه ممکن نیست');
    };
    sheet.querySelector('#store-submit').onclick = function () {
      mutate(function (opId) {
        return D.createOrder(state, { customerId: null, lines: lines, note: 'درخواست سفارش مشتری' }, opId);
      }, 'درخواست سفارش ثبت شد ✅').then(function (r) {
        if (!r) return;
        storeCart = {};
        closeSheet();
        go('orders');
      });
    };
  }


  // Catalog (Masoud admin) add-to-order: + registers in the order cart
  // immediately, stepper adjusts, sticky bar confirms to order screen.
  function catalogAddHtml(p) {
    var line = cart && cart.lines[p.id];
    if (line && line.qty > 0) {
      return '<div class="pick-stepper"><button type="button" data-cat-dec="' + esc(p.id) +
        '" aria-label="کم‌کردن">−</button><span class="qty-val">' + faNum(line.qty) + ' ' +
        esc(line.sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) +
        ' در سبد</span><button type="button" data-cat-inc="' + esc(p.id) +
        '" aria-label="زیادکردن">＋</button></div>';
    }
    return '<button type="button" class="btn primary big-add-btn" data-cat-add="' +
      esc(p.id) + '">＋ افزودن به سبد</button>';
  }
  function bindCatalogAdd() {
    $view.querySelectorAll('[data-cat-add]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        if (!cart) cart = newCart();
        var pid = el.getAttribute('data-cat-add');
        var p = productById(pid);
        cart.lines[pid] = { qty: 1, sellUnit: D.packInfo(p).hasPack ? 'pack' : 'base', lineDiscount: 0 };
        render();
        toast('به سبد اضافه شد ✅');
      };
    });
    $view.querySelectorAll('[data-cat-inc]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        cart.lines[el.getAttribute('data-cat-inc')].qty++;
        render();
      };
    });
    $view.querySelectorAll('[data-cat-dec]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        var pid = el.getAttribute('data-cat-dec');
        cart.lines[pid].qty--;
        if (cart.lines[pid].qty <= 0) delete cart.lines[pid];
        render();
      };
    });
  }

  function openCategoryBrandsSheet(cat) {
    var inCat = state.products.filter(function (p) {
      return D.alive(p) && p.active && p.category === cat;
    });
    var brands = [];
    inCat.forEach(function (p) {
      if (p.brand && brands.indexOf(p.brand) === -1) brands.push(p.brand);
    });
    var sheet = openSheet(
      '<div class="row-between"><h3 style="margin:0">کدام برندها را در این دسته می‌خواهید؟</h3>' +
      '<button type="button" class="sheet-close" data-close aria-label="بستن">✕</button></div>' +
      '<p class="muted">دسته‌بندی: <strong>' + esc(cat) + '</strong> — ' +
      faNum(inCat.length) + ' کالا</p>' +
      '<div class="brand-tile-grid">' +
      '<button type="button" class="brand-tile selected" data-sheet-brand="">' +
      '<span class="brand-tile-name">همه<br>برندها</span>' +
      '<span class="badge">' + faNum(inCat.length) + ' کالا</span></button>' +
      brands.map(function (b) {
        var n = inCat.filter(function (p) { return p.brand === b; }).length;
        return '<button type="button" class="brand-tile" data-sheet-brand="' + esc(b) + '">' +
          '<img alt="" src="' + brandImageSrc(b) + '">' +
          '<span class="brand-tile-name">' + esc(b) + '</span>' +
          '<span class="badge">' + faNum(n) + ' کالا</span></button>';
      }).join('') + '</div>');
    sheet.querySelector('[data-close]').onclick = closeSheet;
    sheet.querySelectorAll('[data-sheet-brand]').forEach(function (el) {
      el.onclick = function () {
        storeUi.category = cat;
        storeUi.brand = el.getAttribute('data-sheet-brand');
        closeSheet();
        go('storefront');
      };
    });
  }
  function viewCategories() {
    var cats = D.categories(state);
    var brands = [];
    state.products.forEach(function (p) {
      if (D.alive(p) && p.active && p.brand && brands.indexOf(p.brand) === -1) brands.push(p.brand);
    });
    var html = '<div class="sticky-search">' +
      searchBoxHtml('cat-search', 'جست‌وجوی دسته‌بندی یا برند', '') + '</div>' +
      '<h2 class="section-title">دسته‌بندی‌ها</h2>' +
      '<div class="cat-tile-grid" id="cat-tile-grid">' + cats.map(function (c) {
        var n = state.products.filter(function (p) {
          return D.alive(p) && p.active && p.category === c;
        }).length;
        return '<button type="button" class="cat-tile" data-cat-tile="' + esc(c) +
          '" data-search-name="' + esc(c) + '">' +
          '<img alt="" src="' + categoryImageSrc(c) + '">' +
          '<span class="cat-tile-name">' + esc(c) + '</span>' +
          '<span class="badge">' + faNum(n) + ' کالا</span></button>';
      }).join('') + '</div>' +
      (brands.length
        ? '<h2 class="section-title">برندها</h2><div class="brand-tile-grid" id="brand-tile-grid">' +
          brands.map(function (b) {
            var n = state.products.filter(function (p) {
              return D.alive(p) && p.active && p.brand === b;
            }).length;
            return '<button type="button" class="brand-tile" data-brand-tile="' + esc(b) +
              '" data-search-name="' + esc(b) + '">' +
              '<img alt="" src="' + brandImageSrc(b) + '">' +
              '<span class="brand-tile-name">' + esc(b) + '</span>' +
              '<span class="badge">' + faNum(n) + ' کالا</span></button>';
          }).join('') + '</div>'
        : '');
    $view.innerHTML = html;
    bindCommon();
    $view.querySelectorAll('[data-cat-tile]').forEach(function (el) {
      el.onclick = function () { openCategoryBrandsSheet(el.getAttribute('data-cat-tile')); };
    });
    $view.querySelectorAll('[data-brand-tile]').forEach(function (el) {
      el.onclick = function () {
        storeUi.brand = el.getAttribute('data-brand-tile');
        storeUi.category = '';
        go('storefront');
      };
    });
    var search = document.getElementById('cat-search');
    if (search) search.addEventListener('input', function () {
      var q = search.value.trim();
      $view.querySelectorAll('[data-search-name]').forEach(function (el) {
        el.style.display = (!q || el.getAttribute('data-search-name').indexOf(q) !== -1) ? '' : 'none';
      });
    });
  }

  function viewCart() {
    var storeLines = storeLinesArray();
    var orderLines = cart ? cartLinesArray() : [];
    var html = '<h2 class="section-title">سبد خرید</h2>';
    if (!storeLines.length && !orderLines.length) {
      html += '<div class="empty">سبد خالی است.<br><br>' +
        '<button class="btn primary" data-go="storefront">مشاهده کالاها</button></div>';
    }
    if (storeLines.length) {
      html += '<div class="card"><h3 class="sub-title" style="margin-top:0">سبد کاتالوگ مشتری</h3>' +
        storeLines.map(function (l) {
          var p = productById(l.productId);
          var info = D.sellPriceInfo(p, l.sellUnit, null, state);
          return '<div class="row-between"><span>' + esc(p.name) + '</span><span>' +
            faNum(l.qty) + ' ' + esc(info.unitLabel) + ' · ' + money(l.qty * info.price) +
            '</span></div>';
        }).join('') +
        '<div class="btn-row"><button class="btn" data-go="storefront">ادامه خرید</button>' +
        '<button class="btn primary" id="cart-store-submit">ثبت درخواست سفارش</button></div></div>';
    }
    if (orderLines.length) {
      var totals = D.orderTotals(cartPreviewLines(), cart.orderDiscount, cart.extraCost);
      html += '<div class="card"><h3 class="sub-title" style="margin-top:0">سبد سفارش مسعود</h3>' +
        orderLines.map(function (l) {
          var p = productById(l.productId);
          return '<div class="row-between"><span>' + esc(p ? p.name : '') + '</span><span>' +
            faNum(l.qty) + ' ' + esc(l.sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) +
            '</span></div>';
        }).join('') +
        '<div class="row-between"><strong>مبلغ نهایی</strong><strong>' + money(totals.total) +
        '</strong></div><div class="btn-row">' +
        '<button class="btn" data-go="catalog">ادامه خرید</button>' +
        '<button class="btn primary" data-go="new-order">مشاهده سبد و ثبت سفارش</button></div></div>';
    }
    $view.innerHTML = html;
    bindCommon();
    var sb = document.getElementById('cart-store-submit');
    if (sb) sb.onclick = openStoreCartSheet;
  }

  // --------------------------------------------------------------- catalog
  function viewCatalog() {
    var cats = D.categories(state);
    var list = D.searchProducts(state, {
      query: catalogUi.query, category: catalogUi.category, brand: catalogUi.brand,
      stockStatus: catalogUi.stockStatus, sort: catalogUi.sort
    });
    if (catalogUi.discount) {
      list = list.filter(function (p) {
        var has = !!(D.discountInfo(p) || D.campaignDiscount(state, p));
        if (catalogUi.discount === 'any') return has;
        if (catalogUi.discount === 'none') return !has;
        return p.discountType === catalogUi.discount;
      });
    }
    D.ensureLists(state);
    var brands = state.lists.brands;
    var shownList = list.slice(0, catalogUi.shown);
    var figures = D.stockFiguresAll(state);
    var html = '<h2 class="section-title">کاتالوگ محصولات</h2>' +
      '<div class="sticky-search"><div class="toolbar" style="margin-bottom:0">' +
      searchBoxHtml('cat-search', 'جست‌وجو در کاتالوگ', catalogUi.query) +
      '<button class="btn" id="cat-view-toggle">' + (catalogUi.view === 'grid' ? '☰ فهرستی' : '▦ عکس‌دار') + '</button>' +
      '</div>' + categoryChips('cat-category', cats, catalogUi.category) +
      '</div><div class="toolbar">' +
      '<select class="input grow" id="cat-brand"><option value="">همه برندها</option>' +
      brands.map(function (b) {
        return '<option ' + (catalogUi.brand === b ? 'selected' : '') + '>' + esc(b) + '</option>';
      }).join('') + '</select>' +
      '<select class="input grow" id="cat-stock">' +
      opt('', 'همه وضعیت‌ها', catalogUi.stockStatus) +
      opt('in', 'موجود', catalogUi.stockStatus) +
      opt('low', 'کم‌موجود', catalogUi.stockStatus) +
      opt('out', 'ناموجود', catalogUi.stockStatus) +
      '</select>' +
      '<select class="input grow" id="cat-discount">' +
      opt('', 'همه تخفیف‌ها', catalogUi.discount) +
      opt('any', '🔥 فقط تخفیف‌دار', catalogUi.discount) +
      opt('special', 'پیشنهاد ویژه', catalogUi.discount) +
      opt('day', 'تخفیف روز', catalogUi.discount) +
      opt('friday', 'تخفیف جمعه', catalogUi.discount) +
      opt('none', 'بدون تخفیف', catalogUi.discount) +
      '</select>' +
      '<select class="input grow" id="cat-sort">' +
      opt('newest', 'جدیدترین', catalogUi.sort) +
      opt('oldest', 'قدیمی‌ترین', catalogUi.sort) +
      opt('name', 'نام', catalogUi.sort) +
      opt('price-asc', 'قیمت: کم به زیاد', catalogUi.sort) +
      opt('price-desc', 'قیمت: زیاد به کم', catalogUi.sort) +
      opt('stock', 'موجودی', catalogUi.sort) +
      opt('best-selling', 'پرفروش‌ترین', catalogUi.sort) +
      '</select></div>';

    if (!list.length) {
      html += '<div class="empty">کالایی پیدا نشد.' +
        (!state.products.some(D.alive) && !hideCost()
          ? '<br><br><button class="btn primary" id="cat-samples">افزودن ۲۰ کالای نمونه</button>' : '') +
        '</div>';
    } else if (catalogUi.view === 'grid') {
      html += '<div class="product-grid">' + shownList.map(function (p) {
        return '<div class="product-card" data-open-product="' + esc(p.id) + '">' +
          '<div class="pc-photo">' + thumbHtml(p, 'thumb') + stockCornerBadge(p, figures[p.id]) + discountBadge(p) + '</div>' +
          '<div class="pc-body"><div class="pc-name">' + esc(p.name) + '</div>' +
          (packChip(p) || '<span class="pack-chip pack-chip-empty">&nbsp;</span>') +
          priceBlockHtml(p) +
          '<div class="pc-meta">' + stockBadge(p, figures[p.id]) +
          (p.active ? '' : '<span class="badge">غیرفعال</span>') + '</div>' +
          catalogAddHtml(p) + '</div></div>';
      }).join('') + '</div>';
    } else {
      html += shownList.map(function (p) {
        return '<div class="card product-list-item" data-open-product="' + esc(p.id) + '">' +
          thumbHtml(p, 'thumb') +
          '<div style="flex:1"><div><strong>' + esc(p.name) + '</strong></div>' +
          '<div class="muted">' + esc(p.sku || '') + (p.category ? ' · ' + esc(p.category) : '') + '</div>' +
          priceBlockHtml(p) + catalogAddHtml(p) +
          '</div>' +
          stockBadge(p, figures[p.id]) + '</div>';
      }).join('');
    }
    if (list.length > catalogUi.shown) {
      html += '<div class="btn-row"><button class="btn" id="cat-more">نمایش بیشتر (' +
        faNum(list.length - catalogUi.shown) + ' کالای دیگر)</button></div>';
    }
    var catLines = cart ? cartLinesArray() : [];
    if (catLines.length) {
      var catTotals = D.orderTotals(cartPreviewLines(), cart.orderDiscount, cart.extraCost);
      html += '<div class="cart-bar-spacer"></div><div class="cart-sticky-bar">' +
        '<div class="csb-info"><strong>' + faNum(catTotals.itemCount) + ' قلم در سبد</strong>' +
        '<span class="muted">مبلغ نهایی: ' + money(catTotals.total) + '</span></div>' +
        '<button class="btn primary" data-go="new-order">مشاهده سبد و ثبت سفارش</button></div>';
    }
    if (!hideCost()) html += '<button class="fab" data-go="product-new">＋ افزودن کالا</button>';
    $view.innerHTML = html;
    bindCommon();
    bindCatalogAdd();
    var cs = document.getElementById('cat-samples');
    if (cs) cs.onclick = addSamplesFlow;

    var search = document.getElementById('cat-search');
    search.addEventListener('input', function () {
      catalogUi.query = search.value; catalogUi.shown = 60;
      var pos = search.selectionStart;
      render();
      refocusSearch(document.getElementById('cat-search'), pos);
    });
    attachAutocomplete(search, productSuggestions(false), function (it) {
      catalogUi.query = it.value; catalogUi.shown = 60; render();
      refocusSearch(document.getElementById('cat-search'), it.value.length);
    });
    bindCategoryChips('cat-category', function (cat) {
      catalogUi.category = cat; catalogUi.shown = 60; render();
    });
    document.getElementById('cat-brand').onchange = function (e) {
      catalogUi.brand = e.target.value; catalogUi.shown = 60; render();
    };
    document.getElementById('cat-stock').onchange = function (e) {
      catalogUi.stockStatus = e.target.value; catalogUi.shown = 60; render();
    };
    document.getElementById('cat-discount').onchange = function (e) {
      catalogUi.discount = e.target.value; catalogUi.shown = 60; render();
    };
    document.getElementById('cat-sort').onchange = function (e) {
      catalogUi.sort = e.target.value; render();
    };
    document.getElementById('cat-view-toggle').onclick = function () {
      catalogUi.view = catalogUi.view === 'grid' ? 'list' : 'grid'; render();
    };
    var more = document.getElementById('cat-more');
    if (more) more.onclick = function () { catalogUi.shown += 60; render(); };
  }
  function opt(value, label, current) {
    return '<option value="' + value + '"' + (current === value ? ' selected' : '') + '>' + label + '</option>';
  }
  // Managed-list dropdown + quick-add button (data-list-add="kind").
  function listSelect(kind, name, value, attrs) {
    D.ensureLists(state);
    var items = state.lists[kind].slice();
    if (value && items.indexOf(value) === -1) items.push(value);
    return '<div class="list-select-row"><select class="input" name="' + name +
      '" data-list-select="' + kind + '" ' + (attrs || '') + '>' +
      '<option value="">— انتخاب کنید —</option>' +
      items.map(function (v) {
        return '<option value="' + esc(v) + '"' + (value === v ? ' selected' : '') + '>' + esc(v) + '</option>';
      }).join('') + '</select>' +
      (hideCost() ? '' : '<button type="button" class="btn small" data-list-add="' + kind +
        '" title="افزودن مورد جدید">＋ جدید</button>') + '</div>';
  }
  function bindListQuickAdd(root) {
    (root || $view).querySelectorAll('[data-list-add]').forEach(function (btn) {
      btn.onclick = function () {
        var kind = btn.getAttribute('data-list-add');
        var label = D.LIST_LABELS[kind];
        var sheet = openSheet('<h3>' + label + ' جدید</h3><form id="list-add-form">' +
          field('نام ' + label, textInput('value', '', 'required')) +
          '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
          '<button type="submit" class="btn primary">افزودن</button></div></form>');
        sheet.querySelector('[data-close]').onclick = closeSheet;
        sheet.querySelector('#list-add-form').onsubmit = function (e) {
          e.preventDefault();
          var value = formValues(e.target).value;
          mutate(function (opId) { return D.addListItem(state, kind, value, opId); },
            label + ' جدید اضافه شد', { operationId: D.uuid(), noRender: true })
            .then(function (r) {
              if (!r) return;
              closeSheet();
              // Append + select in every matching dropdown without losing the form.
              document.querySelectorAll('[data-list-select="' + kind + '"]').forEach(function (sel) {
                var o = document.createElement('option');
                o.value = r.value; o.textContent = r.value;
                sel.appendChild(o); sel.value = r.value;
                sel.dispatchEvent(new Event('change'));
              });
            });
        };
      };
    });
  }
  function warehouseSelect(name, value, attrs) {
    D.ensureLists(state);
    var items = state.lists.locations.slice();
    if (value && items.indexOf(value) === -1) items.push(value);
    return '<select class="input" name="' + name + '" ' + (attrs || '') + '>' +
      items.map(function (v) {
        return '<option value="' + esc(v) + '"' + (value === v ? ' selected' : '') + '>' + esc(v) + '</option>';
      }).join('') + '</select>';
  }
  var PAYMENT_FA = { cash: 'نقد', credit: 'نسیه', cheque: 'چک' };

  // ---- Jalali <-> Gregorian conversion (jalaali algorithm) ----
  function div(a, b) { return ~~(a / b); }
  function jalCal(jy) {
    var breaks = [-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210,
      1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178];
    var bl = breaks.length, gy = jy + 621, leapJ = -14, jp = breaks[0], jm, jump, leap, leapG, n, i;
    for (i = 1; i < bl; i += 1) {
      jm = breaks[i]; jump = jm - jp;
      if (jy < jm) break;
      leapJ += div(jump, 33) * 8 + div(jump % 33, 4);
      jp = jm;
    }
    n = jy - jp;
    leapJ += div(n, 33) * 8 + div((n % 33) + 3, 4);
    if (jump % 33 === 4 && jump - n === 4) leapJ += 1;
    leapG = div(gy, 4) - div((div(gy, 100) + 1) * 3, 4) - 150;
    var march = 20 + leapJ - leapG;
    if (jump - n < 6) n = n - jump + div(jump + 4, 33) * 33;
    leap = (((n + 1) % 33) - 1) % 4;
    if (leap === -1) leap = 4;
    return { leap: leap, gy: gy, march: march };
  }
  function g2d(gy, gm, gd) {
    var d = div((gy + div(gm - 8, 6) + 100100) * 1461, 4) +
      div(153 * ((gm + 9) % 12) + 2, 5) + gd - 34840408;
    return d - div(div(gy + 100100 + div(gm - 8, 6), 100) * 3, 4) + 752;
  }
  function d2g(jdn) {
    var j = 4 * jdn + 139361631;
    j += div(div(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
    var i = div((j % 1461), 4) * 5 + 308;
    var gd = div(i % 153, 5) + 1;
    var gm = (div(i, 153) % 12) + 1;
    var gy = div(j, 1461) - 100100 + div(8 - gm, 6);
    return { gy: gy, gm: gm, gd: gd };
  }
  function j2d(jy, jm, jd) {
    var r = jalCal(jy);
    return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - div(jm, 7) * (jm - 7) + jd - 1;
  }
  function d2j(jdn) {
    var gy = d2g(jdn).gy, jy = gy - 621, r = jalCal(jy), jdn1f = g2d(gy, 3, r.march);
    var jd, jm, k = jdn - jdn1f;
    if (k >= 0) {
      if (k <= 185) { jm = 1 + div(k, 31); jd = (k % 31) + 1; return { jy: jy, jm: jm, jd: jd }; }
      k -= 186;
    } else {
      jy -= 1; k += 179;
      if (r.leap === 1) k += 1;
    }
    jm = 7 + div(k, 30); jd = (k % 30) + 1;
    return { jy: jy, jm: jm, jd: jd };
  }
  function toJalaali(date) {
    return d2j(g2d(date.getFullYear(), date.getMonth() + 1, date.getDate()));
  }
  function jalaliInputValue(iso) {
    if (!iso) return '';
    var j = toJalaali(new Date(iso));
    return j.jy + '/' + ('0' + j.jm).slice(-2) + '/' + ('0' + j.jd).slice(-2);
  }
  function todayJalaliInput() { return jalaliInputValue(new Date().toISOString()); }
  // Parses 1405/09/21 (Latin or Persian digits) -> ISO string, or null.
  function parseJalaliInput(str) {
    var s2 = String(str || '')
      .replace(/[۰-۹]/g, function (d) { return '۰۱۲۳۴۵۶۷۸۹'.indexOf(d); })
      .replace(/[٠-٩]/g, function (d) { return '٠١٢٣٤٥٦٧٨٩'.indexOf(d); })
      .trim();
    if (!s2) return null;
    var m = s2.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/);
    if (!m) return undefined; // invalid marker
    var jy = Number(m[1]), jm = Number(m[2]), jd = Number(m[3]);
    if (jm < 1 || jm > 12 || jd < 1 || jd > 31) return undefined;
    var g = d2g(j2d(jy, jm, jd));
    return new Date(g.gy, g.gm - 1, g.gd, 12).toISOString();
  }
  function jalaliDateField(label, name, iso, attrs) {
    return field(label + ' (شمسی، مثل ۱۴۰۵/۰۹/۲۱)',
      '<input class="input" name="' + name + '" inputmode="numeric" dir="ltr" ' +
      'style="text-align:left" placeholder="1405/09/21" value="' +
      esc(iso ? jalaliInputValue(iso) : '') + '" ' + (attrs || '') + '>');
  }

  // --------------------------------------------------------- product detail
  function viewCustomerProduct(p) {
    recordRecentlyViewed(p.id);
    var figures = D.stockFiguresAll(state);
    var f = figures[p.id] || D.stockFigures(state, p.id);
    var base = D.sellPriceInfo(p, 'base', null, state);
    var pack = D.packInfo(p).hasPack ? D.sellPriceInfo(p, 'pack', null, state) : null;
    var main = pack || base;
    var inCart = storeCart[p.id];
    var mainId = p.mainImageId || (p.imageIds && p.imageIds[0]);
    var mainUrl = mainId && images[mainId] ? images[mainId].url : null;
    var html = '<button type="button" class="btn small" id="pd-back">› بازگشت</button>' +
      '<div class="pd-gallery">' +
      (mainUrl
        ? '<img class="gallery-main" id="pd-main-img" src="' + mainUrl + '" alt="' + esc(p.name) + '">'
        : '<div class="gallery-main thumb-placeholder" style="display:flex;align-items:center;justify-content:center;font-size:72px;color:var(--muted)">📦</div>') +
      discountBadge(p) + '</div>';
    if (mainUrl && p.imageIds.length > 1) {
      html += '<div class="photo-strip">' + p.imageIds.map(function (imgId, i) {
        return images[imgId]
          ? '<div class="photo-item"><img src="' + images[imgId].thumbUrl + '" data-gallery-idx="' + i + '" alt=""></div>'
          : '';
      }).join('') + '</div>';
    }
    html += '<h2 class="pd-name">' + esc(p.name) + '</h2>' +
      '<div class="pd-chips">' +
      (p.brand ? '<span class="badge">برند: ' + esc(p.brand) + '</span>' : '') +
      (p.category ? '<span class="badge">دسته‌بندی: ' + esc(p.category) + '</span>' : '') +
      stockBadge(p, f) + '</div>' +
      '<div class="card pd-price-card"><div class="totals">' +
      '<div><span>پایه:</span><strong>' + money(main.price) + ' / ' + esc(main.unitLabel) + '</strong></div>' +
      (main.discount
        ? '<div><span>قیمت قبل از تخفیف</span><span><s class="old-price">' + money(main.listPrice) +
          '</s> ' + discountBadge(p) + '</span></div>' +
          (p.discountEnd ? '<div><span>پایان تخفیف</span><span>' + fmtDate(p.discountEnd) + '</span></div>' : '')
        : '') +
      (pack
        ? '<div><span>بسته‌بندی</span><span>' + esc(D.packLabel(p)) + '</span></div>' +
          '<div><span>قیمت ' + esc(D.packInfo(p).packUnit) + '</span><span>' + money(pack.price) + '</span></div>' +
          '<div><span>قیمت تک</span><span>' + money(base.price) + ' / ' + esc(p.unit) + '</span></div>'
        : '') +
      '<div><span>مصرف‌کننده:</span><span>' +
      (p.retailPrice != null ? money(p.retailPrice) : 'ثبت نشده') + '</span></div>' +
      (p.sku ? '<div><span>کد کالا</span><span>' + esc(p.sku) + '</span></div>' : '') +
      (p.barcode ? '<div><span>بارکد</span><span>' + esc(p.barcode) + '</span></div>' : '') +
      '</div>' +
      (p.description ? '<p class="pd-desc">' + esc(p.description) + '</p>' : '') +
      '</div>';
    // Same-brand row, then similar (same category) row.
    function rowHtml(title, items, seeAllAttr) {
      if (!items.length) return '';
      return '<div class="section-head cat-row-head"><h3>' + esc(title) + '</h3>' +
        (seeAllAttr ? '<button type="button" class="see-all" ' + seeAllAttr + '>مشاهده همه ›</button>' : '') +
        '</div><div class="h-scroll-row">' +
        items.slice(0, 20).map(function (x) { return shopCardHtml(x, figures, 'data-store-add'); }).join('') +
        '</div>';
    }
    var sameBrand = p.brand ? state.products.filter(function (x) {
      return D.alive(x) && x.active && x.id !== p.id && x.brand === p.brand;
    }) : [];
    var similar = state.products.filter(function (x) {
      return D.alive(x) && x.active && x.id !== p.id && x.category === p.category &&
        sameBrand.indexOf(x) === -1;
    });
    html += rowHtml('محصولات ' + (p.brand || ''), sameBrand,
      p.brand ? 'data-pd-brand-all="' + esc(p.brand) + '"' : '');
    html += rowHtml('کالاهای مشابه', similar,
      p.category ? 'data-pd-cat-all="' + esc(p.category) + '"' : '');
    // Sticky buy bar like Himart: price + big blue buy button / stepper.
    html += '<div class="cart-bar-spacer"></div><div class="cart-sticky-bar pd-buy-bar">' +
      '<div class="csb-info"><strong>' + money(main.price) + '</strong>' +
      '<span class="muted">/ ' + esc(main.unitLabel) + '</span></div>' +
      (inCart
        ? '<div class="pick-stepper pd-stepper"><button type="button" data-store-dec="' + esc(p.id) + '">−</button>' +
          '<span class="qty-val">' + faNum(inCart.qty) + ' ' +
          esc(inCart.sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) + '</span>' +
          '<button type="button" data-store-inc="' + esc(p.id) + '">＋</button></div>'
        : '<button type="button" class="btn primary pd-buy-btn" data-store-add="' + esc(p.id) +
          '">＋ خرید</button>') +
      '</div>';
    $view.innerHTML = html;
    bindCommon();
    bindStoreCards($view);
    document.getElementById('pd-back').onclick = function () { go('storefront'); };
    var mainImg = document.getElementById('pd-main-img');
    if (mainImg) mainImg.onclick = function () { openGallery(p, p.imageIds.indexOf(mainId)); };
    $view.querySelectorAll('[data-gallery-idx]').forEach(function (el) {
      el.onclick = function () { openGallery(p, Number(el.getAttribute('data-gallery-idx'))); };
    });
    $view.querySelectorAll('[data-pd-brand-all]').forEach(function (el) {
      el.onclick = function () {
        storeUi.brand = el.getAttribute('data-pd-brand-all'); storeUi.category = '';
        go('storefront');
      };
    });
    $view.querySelectorAll('[data-pd-cat-all]').forEach(function (el) {
      el.onclick = function () {
        storeUi.category = el.getAttribute('data-pd-cat-all'); storeUi.brand = '';
        go('storefront');
      };
    });
    if (window.__pdId !== p.id) { window.__pdId = p.id; window.scrollTo(0, 0); }
  }
  function viewProduct(id) {
    var p = productById(id);
    if (!p || !D.alive(p)) { $view.innerHTML = '<div class="empty">کالا پیدا نشد.</div>'; return; }
    if (!adminMode) { viewCustomerProduct(p); return; }
    var f = D.stockFigures(state, p.id);
    var mainId = p.mainImageId || (p.imageIds && p.imageIds[0]);
    var mainUrl = mainId && images[mainId] ? images[mainId].url : null;
    var html = '<div class="row-between"><h2 class="section-title">' + esc(p.name) + '</h2>' +
      stockBadge(p) + '</div>';
    if (mainUrl) {
      html += '<img class="gallery-main" id="pd-main-img" src="' + mainUrl + '" alt="' + esc(p.name) + '">';
      if (p.imageIds.length > 1) {
        html += '<div class="photo-strip">' + p.imageIds.map(function (imgId, i) {
          return images[imgId]
            ? '<div class="photo-item"><img src="' + images[imgId].thumbUrl + '" data-gallery-idx="' + i + '" alt=""></div>'
            : '';
        }).join('') + '</div>';
      }
    } else {
      html += '<div class="gallery-main thumb-placeholder" style="display:flex;align-items:center;justify-content:center;font-size:64px;color:var(--muted)">📦</div>';
    }
    html += '<div class="card"><div class="totals">' +
      '<div><span>قیمت فروش</span><strong>' + money(p.salePrice) + '</strong></div>' +
      (p.retailPrice != null
        ? '<div><span>قیمت مصرف‌کننده</span><span>' + money(p.retailPrice) + '</span></div>'
        : '<div><span>قیمت مصرف‌کننده</span><span class="muted">ثبت نشده</span></div>') +
      (D.packInfo(p).hasPack
        ? '<div><span>بسته‌بندی</span><span>' + esc(D.packLabel(p)) + '</span></div>' +
          '<div><span>قیمت فروش ' + esc(D.packInfo(p).packUnit) + '</span><span>' +
          money(D.sellPriceInfo(p, 'pack', null, state).listPrice) + '</span></div>' +
          '<div><span>قیمت تک</span><span>' + money(p.salePrice) + ' / ' + esc(p.unit) + '</span></div>'
        : '') +
      (D.discountInfo(p)
        ? '<div><span>تخفیف فعال</span><span>' + discountBadge(p) + '</span></div>' : '') +
      (hideCost() ? '' :
        '<div><span>قیمت خرید (آخرین)</span><span>' + money(p.purchasePrice) + '</span></div>' +
        '<div><span>میانگین بهای تمام‌شده</span><span>' + money(Math.round(p.avgCost)) + '</span></div>') +
      '<div><span>موجودی فیزیکی (کل)</span><span>' + faNum(f.physical) + ' ' + esc(p.unit) + '</span></div>' +
      '<div><span>رزروشده (کل)</span><span>' + faNum(f.reserved) + ' ' + esc(p.unit) + '</span></div>' +
      '<div><span>قابل فروش (کل)</span><strong>' + faNum(f.available) + ' ' + esc(p.unit) + '</strong></div>' +
      warehouseRowsHtml(p) +
      (p.sku ? '<div><span>کد کالا</span><span>' + esc(p.sku) + '</span></div>' : '') +
      (p.barcode ? '<div><span>بارکد</span><span>' + esc(p.barcode) + '</span></div>' : '') +
      (p.category ? '<div><span>دسته‌بندی</span><span>' + esc(p.category) + '</span></div>' : '') +
      (p.brand ? '<div><span>برند</span><span>' + esc(p.brand) + '</span></div>' : '') +
      (p.location ? '<div><span>محل نگهداری</span><span>' + esc(p.location) + '</span></div>' : '') +
      '<div><span>حداقل موجودی</span><span>' + faNum(p.minStock) + '</span></div>' +
      '<div><span>وضعیت</span><span>' + (p.active ? 'فعال' : 'غیرفعال') + '</span></div>' +
      '</div>' +
      (p.description ? '<p>' + esc(p.description) + '</p>' : '') +
      (hideCost() ? '' :
      '<div class="btn-row">' +
      '<button class="btn primary" id="pd-edit">ویرایش</button>' +
      '<button class="btn" id="pd-stock">ورود / اصلاح موجودی</button>' +
      '<button class="btn danger" id="pd-delete">حذف کالا</button>' +
      '</div>') + '</div>';

    var history = state.ledger.filter(function (e) { return e.productId === p.id; }).slice(-15).reverse();
    if (history.length) {
      html += '<h3 class="sub-title">گردش موجودی اخیر</h3><div class="card table-wrap"><table class="simple">' +
        '<tr><th>تاریخ</th><th>عملیات</th><th>انبار</th><th>تغییر</th><th>دلیل</th></tr>' +
        history.map(function (e) {
          var delta = e.physicalDelta !== 0 ? e.physicalDelta : e.reservedDelta;
          return '<tr><td>' + fmtDate(e.createdAt) + '</td><td>' + ledgerKindFa(e.kind) + '</td>' +
            '<td>' + esc(e.location || 'انبار خودم') + '</td>' +
            '<td>' + (delta > 0 ? '+' : '') + faNum(delta) + '</td><td>' + esc(e.reason || '') + '</td></tr>';
        }).join('') + '</table></div>';
    }
    $view.innerHTML = html;
    bindCommon();
    var mainImg = document.getElementById('pd-main-img');
    if (mainImg) mainImg.onclick = function () { openGallery(p, p.imageIds.indexOf(mainId)); };
    $view.querySelectorAll('[data-gallery-idx]').forEach(function (el) {
      el.onclick = function () { openGallery(p, Number(el.getAttribute('data-gallery-idx'))); };
    });
    if (!hideCost()) {
      document.getElementById('pd-edit').onclick = function () { go('product-edit', { id: p.id }); };
      document.getElementById('pd-stock').onclick = function () { stockAdjustSheet(p); };
      document.getElementById('pd-delete').onclick = function () {
        confirmSheet('حذف کالا',
          '«' + esc(p.name) + '» از کاتالوگ حذف شود؟ سابقه سفارش‌ها و گردش انبار حفظ می‌شود.',
          'حذف', true).then(function (yes) {
          if (!yes) return;
          mutate(function (opId) { return D.softDeleteProduct(state, p.id, opId); },
            'کالا حذف شد', { operationId: 'delete-product:' + p.id })
            .then(function (r) { if (r) go('catalog'); });
        });
      };
    }
  }
  function warehouseRowsHtml(p) {
    D.ensureLists(state);
    var byLoc = D.stockFiguresByLocation(state, p.id);
    var locs = state.lists.locations.slice();
    Object.keys(byLoc).forEach(function (l) { if (locs.indexOf(l) === -1) locs.push(l); });
    return locs.map(function (loc) {
      var f = byLoc[loc] || { physical: 0, reserved: 0, available: 0 };
      return '<div><span>🏬 ' + esc(loc) + '</span><span>فیزیکی ' + faNum(f.physical) +
        ' · رزرو ' + faNum(f.reserved) + ' · قابل فروش <strong>' + faNum(f.available) +
        '</strong> ' + esc(p.unit) + '</span></div>';
    }).join('');
  }
  function ledgerKindFa(kind) {
    return { in: 'ورود', out: 'خروج/فروش', adjust: 'اصلاح', reserve: 'رزرو', release: 'آزادسازی رزرو', return: 'مرجوعی سالم', 'return-defective': 'مرجوعی معیوب' }[kind] || kind;
  }

  function stockAdjustSheet(p) {
    var f = D.stockFigures(state, p.id);
    var sheet = openSheet('<h3>ورود / اصلاح موجودی — ' + esc(p.name) + '</h3>' +
      '<p class="muted">موجودی کل: فیزیکی ' + faNum(f.physical) + ' ' + esc(p.unit) +
      ' · قابل فروش ' + faNum(f.available) + ' ' + esc(p.unit) + '</p>' +
      '<div class="card" style="margin-bottom:12px"><div class="totals">' + warehouseRowsHtml(p) + '</div></div>' +
      '<form id="adj-form">' +
      field('انبار', warehouseSelect('location', p.location || 'انبار خودم')) +
      field('تعداد (مثبت = ورود، منفی = اصلاح کاهشی)',
        '<div class="row" style="gap:6px">' + numInput('qty', '', 'required style="flex:1"') +
        '<span class="badge" style="font-size:14px;padding:10px 14px">' + esc(p.unit) + '</span></div>') +
      field('دلیل', textInput('reason', '', 'placeholder="مثلاً: ورود اولیه، شمارش انبار، ضایعات"')) +
      '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
      '<button type="submit" class="btn primary">ثبت</button></div></form>');
    sheet.querySelector('[data-close]').onclick = closeSheet;
    var intentId = D.uuid();
    sheet.querySelector('#adj-form').onsubmit = function (e) {
      e.preventDefault();
      var v = formValues(e.target);
      mutate(function (opId) {
        return D.adjustStockAt(state, p.id, parseNum(v.qty), v.reason, v.location, opId);
      }, 'موجودی ثبت شد', { operationId: intentId })
        .then(function (r) { if (r) closeSheet(); });
    };
  }

  // ----------------------------------------------------------- product form
  // draftPhotos: [{id, blob, thumbBlob, isNew}] in display order; mainId.
  function viewProductForm(existingId) {
    var p = existingId ? productById(existingId) : null;
    var pd = state.settings.productDefaults || {};
    var draft = p ? Object.assign({}, p) : {
      name: '', sku: '', barcode: '',
      category: pd.category || '', brand: pd.brand || '',
      unit: pd.unit || 'عدد',
      purchasePrice: '', salePrice: '', retailPrice: '',
      minStock: pd.minStock != null ? pd.minStock : 0,
      location: pd.location || '', description: '', active: true
    };
    var draftPhotos = (p && p.imageIds ? p.imageIds : [])
      .filter(function (id) { return images[id]; })
      .map(function (id) {
        return { id: id, blob: images[id].record.blob, thumbBlob: images[id].record.thumbBlob, isNew: false };
      });
    var mainId = p ? (p.mainImageId || (draftPhotos[0] && draftPhotos[0].id)) : null;
    var removedIds = [];

    function photoStripHtml() {
      if (!draftPhotos.length) return '<p class="muted">هنوز عکسی اضافه نشده است.</p>';
      return '<div class="photo-strip">' + draftPhotos.map(function (ph, i) {
        var url = URL.createObjectURL(ph.thumbBlob || ph.blob);
        return '<div class="photo-item">' +
          (ph.id === mainId ? '<span class="main-tag">اصلی</span>' : '') +
          '<img src="' + url + '" alt="">' +
          '<div class="photo-tools">' +
          '<button type="button" data-ph="main" data-i="' + i + '" title="عکس اصلی">★</button>' +
          '<button type="button" data-ph="right" data-i="' + i + '" title="جابه‌جایی">→</button>' +
          '<button type="button" data-ph="left" data-i="' + i + '" title="جابه‌جایی">←</button>' +
          '<button type="button" data-ph="del" data-i="' + i + '" title="حذف عکس">✕</button>' +
          '</div></div>';
      }).join('') + '</div>';
    }

    $view.innerHTML = '<h2 class="section-title">' + (p ? 'ویرایش کالا' : 'افزودن کالا') + '</h2>' +
      '<form id="product-form"><div class="card">' +
      '<h3 class="sub-title" style="margin-top:0">عکس‌های کالا</h3>' +
      '<div id="pf-photos">' + photoStripHtml() + '</div>' +
      '<div class="btn-row">' +
      '<label class="btn primary" style="flex:1">🖼 افزودن عکس از گالری' +
      '<input type="file" id="pf-gallery" accept="image/*" multiple hidden></label>' +
      '<label class="btn" style="flex:1">📷 عکس با دوربین' +
      '<input type="file" id="pf-camera" accept="image/*" capture="environment" hidden></label>' +
      '</div></div>' +
      '<div class="card">' +
      field('نام کالا *', textInput('name', draft.name, 'required')) +
      '<div class="form-grid">' +
      field('کد کالا (SKU)', textInput('sku', draft.sku)) +
      field('بارکد', textInput('barcode', draft.barcode)) +
      '<div class="span2">' + field('دسته‌بندی ★', listSelect('categories', 'category', draft.category)) + '</div>' +
      '<div class="span2">' + field('برند ★', listSelect('brands', 'brand', draft.brand)) + '</div>' +
      '<div class="span2">' + field('محل نگهداری', listSelect('locations', 'location', draft.location || 'انبار خودم')) + '</div>' +
      field('قیمت فروش ★★ (' + esc(state.settings.currencyLabel) + ')',
        moneyInput('salePriceInput', draft.oldPrice || draft.salePrice)) +
      field('قیمت مصرف‌کننده ★★', moneyInput('retailPrice', draft.retailPrice)) +
      '</div>' +
      field('واحد اصلی (مثلاً کارتن، بسته، رول)', listSelect('units', 'unit', draft.packUnit || draft.unit || 'عدد')) +
      field(p ? 'حداقل موجودی (هشدار) ★' : 'موجودی فعلی هنگام ثبت ★',
        numInput(p ? 'minStock' : 'initialStock', p ? draft.minStock : (pd.initialStock != null ? pd.initialStock : 0))) +
      (p ? '' : field('انبار این موجودی', warehouseSelect('initialLocation', 'انبار خودم'))) +
      (p ? '' : field('حداقل موجودی (هشدار) ★',
        '<div class="row" style="gap:6px">' + numInput('minStock', draft.minStock, 'style="flex:1"') +
        '<span class="badge" id="pf-unit-label" style="font-size:14px;padding:10px 14px">' +
        esc(draft.unit || 'عدد') + '</span></div>')) +
      '<h3 class="sub-title">بسته‌بندی دو واحدی (اختیاری)</h3>' +
      '<div class="form-grid">' +
      '<div class="span2">' + field('واحد فرعی (عدد، متر، لیتر، کیلوگرم، گرم یا واحد دلخواه)', listSelect('units', 'secondaryUnit', draft.unit || 'عدد')) + '</div>' +
      field('تعداد داخل واحد اصلی', numInput('packCount', draft.packCount || 0)) +
      field('قیمت فروش واحد اصلی (خالی = تک × تعداد)', moneyInput('packSalePrice', draft.packSalePrice)) +
      field('قیمت مصرف‌کننده واحد اصلی (خالی = خودکار)', moneyInput('packRetailPrice', draft.packRetailPrice)) +
      '</div>' +
      '<p class="muted">مثال‌ها: کارتن (۶ عددی)، بسته (۵ کیلوگرمی)، رول (۱۰ متری). واحد فرعی را از فهرست انتخاب کنید یا با «＋ جدید» واحد دلخواه بسازید؛ قیمت و موجودی و فاکتور با همان واحد فرعی حساب می‌شود.</p>' +
      '<h3 class="sub-title">تخفیف (اختیاری)</h3>' +
      field('نوع تخفیف', '<select class="input" name="discountType" id="pf-discount-type">' +
        '<option value="">بدون تخفیف</option>' +
        [['special', 'پیشنهاد ویژه'], ['day', 'تخفیف روز'], ['friday', 'تخفیف جمعه']].map(function (o) {
          return '<option value="' + o[0] + '"' + (draft.discountType === o[0] ? ' selected' : '') +
            '>' + o[1] + '</option>';
        }).join('') + '</select>') +
      '<div id="pf-discount-fields" style="display:' + (draft.discountType ? 'block' : 'none') + '">' +
      '<div class="form-grid">' +
      field('قیمت قبل از تخفیف (' + esc(state.settings.currencyLabel) + ')',
        moneyInput('oldPrice', draft.oldPrice || draft.salePrice)) +
      field('قیمت بعد از تخفیف (' + esc(state.settings.currencyLabel) + ')',
        moneyInput('currentPrice', draft.discountType ? draft.salePrice : '')) +
      '</div>' +
      '<div id="pf-discount-preview" class="discount-preview"></div>' +
      '<div class="form-grid">' +
      field('شروع تخفیف (اختیاری)', dateInput('discountStart', draft.discountStart || '')) +
      field('پایان تخفیف (اختیاری)', dateInput('discountEnd', draft.discountEnd || '')) +
      field('سقف تعداد تخفیف‌دار (۰ = بدون سقف)', numInput('discountMaxQty', draft.discountMaxQty || 0)) +
      field('حداقل مبلغ سفارش (۰ = بدون شرط)', moneyInput('discountMinOrder', draft.discountMinOrder || 0)) +
      '</div></div>' +
      field('توضیحات', '<textarea class="input" name="description" rows="3">' + esc(draft.description) + '</textarea>') +
      '<div class="switch-row"><span>کالا فعال است</span>' +
      '<label class="switch"><input type="checkbox" name="active" ' + (draft.active ? 'checked' : '') +
      '><span class="track"></span></label></div>' +
      '<div class="btn-row"><button type="button" class="btn" id="pf-cancel">انصراف</button>' +
      '<button type="submit" class="btn primary">' + (p ? 'ذخیره تغییرات' : 'ثبت کالا') + '</button></div>' +
      '</div></form>';

    function refreshPhotos() {
      document.getElementById('pf-photos').innerHTML = photoStripHtml();
      bindPhotoTools();
    }
    function bindPhotoTools() {
      $view.querySelectorAll('[data-ph]').forEach(function (btn) {
        btn.onclick = function () {
          var i = Number(btn.getAttribute('data-i'));
          var act = btn.getAttribute('data-ph');
          if (act === 'main') mainId = draftPhotos[i].id;
          if (act === 'del') {
            if (!draftPhotos[i].isNew) removedIds.push(draftPhotos[i].id);
            if (mainId === draftPhotos[i].id) mainId = null;
            draftPhotos.splice(i, 1);
            if (!mainId && draftPhotos.length) mainId = draftPhotos[0].id;
          }
          // RTL: "right" arrow moves the photo earlier in the strip.
          if (act === 'right' && i > 0) {
            var t = draftPhotos[i - 1]; draftPhotos[i - 1] = draftPhotos[i]; draftPhotos[i] = t;
          }
          if (act === 'left' && i < draftPhotos.length - 1) {
            var t2 = draftPhotos[i + 1]; draftPhotos[i + 1] = draftPhotos[i]; draftPhotos[i] = t2;
          }
          refreshPhotos();
        };
      });
    }
    bindPhotoTools();
    bindDateInputs($view);
    bindListQuickAdd($view);
    (function bindUnitLabel() {
      var mainSel = $view.querySelector('[name="unit"]');
      var subSel = $view.querySelector('[name="secondaryUnit"]');
      var countInp = $view.querySelector('[name="packCount"]');
      function updateUnitLabel() {
        var lbl = document.getElementById('pf-unit-label');
        if (!lbl) return;
        var hasPack = countInp && parseNum(countInp.value) > 1;
        lbl.textContent = (hasPack && subSel ? subSel.value : mainSel && mainSel.value) || 'عدد';
      }
      [mainSel, subSel, countInp].forEach(function (el) {
        if (el) { el.addEventListener('change', updateUnitLabel); el.addEventListener('input', updateUnitLabel); }
      });
      updateUnitLabel();
    })();

    function handleFiles(fileList) {
      var files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      toast('در حال پردازش عکس‌ها…');
      var chain = Promise.resolve();
      files.forEach(function (file) {
        chain = chain.then(function () {
          return processImageFile(file).then(function (blobs) {
            var id = D.uuid();
            draftPhotos.push({ id: id, blob: blobs.blob, thumbBlob: blobs.thumbBlob, isNew: true });
            if (!mainId) mainId = id;
          }).catch(function (e) { toast(e.message || 'خطا در پردازش عکس'); });
        });
      });
      chain.then(refreshPhotos);
    }
    document.getElementById('pf-gallery').addEventListener('change', function (e) {
      handleFiles(e.target.files); e.target.value = '';
    });
    document.getElementById('pf-camera').addEventListener('change', function (e) {
      handleFiles(e.target.files); e.target.value = '';
    });
    (function bindDiscountPreview() {
      var form = document.getElementById('product-form');
      var box = document.getElementById('pf-discount-preview');
      function update() {
        var oldP = parseNum(form.elements.oldPrice.value);
        var curP = parseNum(form.elements.currentPrice.value);
        if (oldP > curP && curP > 0) {
          var pct = Math.round((oldP - curP) * 100 / oldP);
          box.innerHTML = '<s class="old-price">' + money(oldP) + '</s><br>' +
            '<span class="price-check">✓</span> <strong>' + money(curP) + '</strong> ' +
            '<span class="discount-pct"><span class="discount-tri">▼</span> ' +
            faNum(pct) + '٪ تخفیف</span>';
        } else if (oldP > 0 && curP > 0) {
          box.innerHTML = '<span class="muted">قیمت قبلی باید از قیمت فعلی بیشتر باشد.</span>';
        } else {
          box.innerHTML = '';
        }
      }
      form.elements.oldPrice.addEventListener('input', update);
      form.elements.currentPrice.addEventListener('input', update);
      var typeSel = document.getElementById('pf-discount-type');
      var fieldsBox = document.getElementById('pf-discount-fields');
      typeSel.addEventListener('change', function () {
        var on = !!typeSel.value;
        fieldsBox.style.display = on ? 'block' : 'none';
        if (on) {
          // old price defaults to the sale price; editable afterwards
          var sale = form.elements.salePriceInput.value;
          if (sale) form.elements.oldPrice.value = sale;
          update();
        }
      });
      update();
    })();
    document.getElementById('pf-cancel').onclick = function () {
      go(p ? 'product' : 'catalog', p ? { id: p.id } : {});
    };

    var formIntentId = D.uuid();
    var stockIntentId = D.uuid();
    document.getElementById('product-form').onsubmit = function (e) {
      e.preventDefault();
      var v = formValues(e.target);
      var effSale = parseNum(v.discountType ? v.currentPrice : v.salePriceInput);
      if (!(effSale > 0)) { toast('قیمت فروش ★★ باید پر شود'); return; }
      if (!(parseNum(v.retailPrice) > 0)) {
        toast('قیمت مصرف‌کننده ★★ باید پر شود'); return;
      }
      if (effSale > parseNum(v.retailPrice)) {
        toast('قیمت فروش نباید از قیمت مصرف‌کننده بیشتر باشد'); return;
      }
      var softMissing = [];
      if (!v.category) softMissing.push({ key: 'category', label: 'دسته‌بندی ★', kind: 'categories' });
      if (!v.brand) softMissing.push({ key: 'brand', label: 'برند ★', kind: 'brands' });
      if (!p && !(parseNum(v.initialStock) > 0)) {
        softMissing.push({ key: 'initialStock', label: 'موجودی فعلی ★', num: true });
      }
      if (!(parseNum(v.minStock) > 0)) {
        softMissing.push({ key: 'minStock', label: 'حداقل موجودی (هشدار) ★', num: true });
      }
      if (softMissing.length && !v.__softOk) {
        D.ensureLists(state);
        var sheet = openSheet('<h3>این موارد مهم خالی مانده‌اند ★</h3>' +
          '<p class="muted">می‌توانید همین‌جا دانه‌دانه پرشان کنید، یا بدون آن‌ها ادامه دهید.</p>' +
          softMissing.map(function (m) {
            var input = m.num
              ? '<input class="input" type="number" min="0" data-soft="' + m.key + '" placeholder="۰">'
              : '<select class="input" data-soft="' + m.key + '"><option value="">— انتخاب کنید —</option>' +
                state.lists[m.kind].map(function (x) {
                  return '<option value="' + esc(x) + '">' + esc(x) + '</option>';
                }).join('') + '</select>';
            return field(m.label, input);
          }).join('') +
          '<div class="btn-row">' +
          '<button type="button" class="btn" id="soft-skip">ادامه بدون این‌ها</button>' +
          '<button type="button" class="btn primary" id="soft-fill">ثبت کالا</button></div>');
        var formEl = e.target;
        function proceed(fill) {
          if (fill) {
            sheet.querySelectorAll('[data-soft]').forEach(function (inp) {
              var key = inp.getAttribute('data-soft');
              if (inp.value !== '' && formEl.elements[key]) {
                formEl.elements[key].value = inp.value;
              }
            });
          }
          closeSheet();
          var v2 = formValues(formEl);
          v2.__softOk = true;
          submitProduct(v2);
        }
        sheet.querySelector('#soft-skip').onclick = function () { proceed(false); };
        sheet.querySelector('#soft-fill').onclick = function () { proceed(true); };
        return;
      }
      submitProduct(v);
    };
    function submitProduct(v) {
      if (!hideCost() && D.needsPriceWarning(parseNum(v.purchasePrice), parseNum(v.discountType ? v.currentPrice : v.salePriceInput))) {
        confirmSheet('قیمت خرید بیشتر از قیمت فروش است',
          '<p>قیمت خرید (' + money(parseNum(v.purchasePrice)) + ') از قیمت فروش (' +
          money(parseNum(v.discountType ? v.currentPrice : v.salePriceInput)) + ') بیشتر است؛ مطمئن هستید؟</p>',
          'بله، ثبت کن').then(function (yes) {
          if (yes) saveProduct(v); // cancel: form stays intact for editing
        });
        return;
      }
      saveProduct(v);
    }
    function saveProduct(v) {
      if (parseNum(v.salePriceInput) < 0 || parseNum(v.currentPrice) < 0 ||
          (!hideCost() && v.purchasePrice !== undefined && parseNum(v.purchasePrice) < 0) ||
          (v.retailPrice !== '' && v.retailPrice != null && parseNum(v.retailPrice) < 0) ||
          parseNum(v.initialStock) < 0 || parseNum(v.minStock) < 0) {
        toast('قیمت و موجودی نمی‌توانند منفی باشند');
        return;
      }
      var data = {
        name: v.name, sku: v.sku, barcode: v.barcode, category: v.category,
        brand: v.brand,
        unit: parseNum(v.packCount) > 1 ? (v.secondaryUnit || 'عدد') : (v.unit || 'عدد'),
        location: v.location,
        description: v.description,
        salePrice: v.discountType ? parseNum(v.currentPrice) : parseNum(v.salePriceInput),
        oldPrice: (!v.discountType || v.oldPrice === '' || v.oldPrice == null || parseNum(v.oldPrice) <= 0)
          ? null : parseNum(v.oldPrice),
        retailPrice: (v.retailPrice === '' || v.retailPrice == null)
          ? null : parseNum(v.retailPrice),
        packUnit: parseNum(v.packCount) > 1 ? (v.unit || '') : '',
        packCount: parseNum(v.packCount),
        packSalePrice: (v.packSalePrice === '' || v.packSalePrice == null) ? null : parseNum(v.packSalePrice),
        packRetailPrice: (v.packRetailPrice === '' || v.packRetailPrice == null) ? null : parseNum(v.packRetailPrice),
        discountType: v.discountType || '',
        discountPercent: 0,
        discountStart: v.discountStart || null, discountEnd: v.discountEnd || null,
        discountMaxQty: parseNum(v.discountMaxQty),
        discountMinOrder: parseNum(v.discountMinOrder),
        minStock: parseNum(v.minStock), active: !!v.active,
        imageIds: draftPhotos.map(function (ph) { return ph.id; }),
        mainImageId: mainId
      };
      if (!hideCost() && v.purchasePrice !== undefined) data.purchasePrice = parseNum(v.purchasePrice);
      else if (p) data.purchasePrice = p.purchasePrice;

      // Persist new image blobs first, then the product record.
      var saves = draftPhotos.filter(function (ph) { return ph.isNew; }).map(function (ph) {
        var record = {
          id: ph.id, productId: p ? p.id : null,
          blob: ph.blob, thumbBlob: ph.thumbBlob, createdAt: new Date().toISOString()
        };
        registerImage(record);
        return window.AppDB.putImage(record);
      });
      var deletes = removedIds.map(function (id) {
        delete images[id];
        return window.AppDB.deleteImage(id);
      });
      setBusy(true);
      Promise.all(saves.concat(deletes)).then(function () {
        if (p) {
          return mutate(function (opId) { return D.updateProduct(state, p.id, data, opId); },
            'تغییرات ذخیره شد', { operationId: formIntentId })
            .then(function (r) {
              if (r) go('product', { id: p.id });
              else { setBusy(false); formIntentId = D.uuid(); }
            });
        }
        var created = null;
        return mutate(function (opId) {
          var res = D.addProductWithStock(state, data,
            parseNum(v.initialStock), v.initialLocation || data.location, opId);
          created = res.product;
          return res;
        }, 'کالا ثبت شد', { operationId: formIntentId }).then(function (r2) {
          if (!r2 || !created) { setBusy(false); formIntentId = D.uuid(); return null; }
          draftPhotos.forEach(function (ph) {
            if (images[ph.id]) {
              images[ph.id].record.productId = created.id;
              window.AppDB.putImage(images[ph.id].record);
            }
          });
          go('product', { id: created.id });
          return null;
        });
      }).catch(function (err) {
        setBusy(false);
        toast('خطا در ذخیره عکس‌ها: ' + err.message);
      });
    };
  }

  // --------------------------------------------------------- gallery viewer
  function openGallery(product, startIndex) {
    var ids = (product.imageIds || []).filter(function (id) { return images[id]; });
    if (!ids.length) return;
    var idx = Math.min(Math.max(startIndex || 0, 0), ids.length - 1);
    var scale = 1;
    $overlay.innerHTML =
      '<div class="viewer">' +
      '<div class="viewer-top"><span id="gv-counter"></span>' +
      '<button id="gv-close" aria-label="بستن">✕</button></div>' +
      '<div class="viewer-stage" id="gv-stage"><img id="gv-img" alt=""></div>' +
      '<div class="viewer-nav">' +
      '<button id="gv-prev" aria-label="قبلی">›</button>' +
      '<span class="muted" style="color:#ccc">برای بزرگ‌نمایی دوبار ضربه بزنید</span>' +
      '<button id="gv-next" aria-label="بعدی">‹</button>' +
      '</div></div>';
    var img = document.getElementById('gv-img');
    var counter = document.getElementById('gv-counter');
    function show() {
      img.src = images[ids[idx]].url;
      img.style.transform = 'scale(1)';
      scale = 1;
      counter.textContent = faNum(idx + 1) + ' از ' + faNum(ids.length);
    }
    function next() { idx = (idx + 1) % ids.length; show(); }
    function prev() { idx = (idx - 1 + ids.length) % ids.length; show(); }
    document.getElementById('gv-close').onclick = closeSheet;
    document.getElementById('gv-next').onclick = next;
    document.getElementById('gv-prev').onclick = prev;
    var stage = document.getElementById('gv-stage');
    var touchX = null, lastTap = 0;
    stage.addEventListener('touchstart', function (e) {
      touchX = e.touches[0].clientX;
    }, { passive: true });
    stage.addEventListener('touchend', function (e) {
      var dx = e.changedTouches[0].clientX - touchX;
      var now = Date.now();
      if (Math.abs(dx) > 50 && scale === 1) {
        // RTL reading direction: swipe left = next photo.
        if (dx < 0) next(); else prev();
      } else if (now - lastTap < 300) {
        scale = scale === 1 ? 2.2 : 1;
        img.style.transform = 'scale(' + scale + ')';
      }
      lastTap = now;
    }, { passive: true });
    img.addEventListener('dblclick', function () {
      scale = scale === 1 ? 2.2 : 1;
      img.style.transform = 'scale(' + scale + ')';
    });
    show();
  }

  // ------------------------------------------------------------ new order
  function newCart() {
    return { customerId: null, lines: {}, orderDiscount: 0, extraCost: 0, note: '',
      editingOrderId: null, query: '', warehouse: 'انبار خودم',
      paymentType: 'cash', paidAmount: '', cheque: { number: '', bank: '', dueDate: '', amount: '' },
      orderDate: todayJalaliInput(), deliveryDate: '' };
  }
  function cartLinesArray() {
    return Object.keys(cart.lines).map(function (pid) {
      var l = cart.lines[pid];
      return { productId: pid, qty: l.qty, sellUnit: l.sellUnit || 'base',
        lineDiscount: l.lineDiscount || 0 };
    }).filter(function (l) { return l.qty > 0; });
  }
  // Preview-normalized lines for cart totals (discounts + pack prices),
  // exactly as domain will snapshot them on save.
  function cartPreviewLines() {
    var lines = cartLinesArray();
    if (!lines.length) return [];
    try { return D.normalizeLinesPreview(state, lines); }
    catch (e) { return lines; }
  }

  function viewNewOrder() {
    if (!cart) cart = newCart();
    var customers = state.customers.filter(D.alive);
    var products = D.searchProducts(state, {
      query: cart.query, category: orderUi.category, brand: orderUi.brand, activeOnly: true
    });
    D.ensureLists(state);
    var figures = D.stockFiguresAll(state, cart.warehouse);
    var totalFigures = D.stockFiguresAll(state);
    var lines = cartLinesArray();
    var totals = D.orderTotals(cartPreviewLines(), cart.orderDiscount, cart.extraCost);

    var html = '<h2 class="section-title">' +
      (cart.editingOrderId ? 'ویرایش پیش‌نویس سفارش' : 'سفارش جدید') + '</h2>' +
      '<div class="card"><div class="row">' +
      '<select class="input" id="co-customer" style="flex:1">' +
      '<option value="">مشتری حضوری (بدون نام)</option>' +
      customers.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (cart.customerId === c.id ? ' selected' : '') + '>' +
          esc(c.name) + (c.phone ? ' — ' + esc(c.phone) : '') + '</option>';
      }).join('') + '</select>' +
      '<button class="btn" id="co-new-customer">＋ مشتری</button></div>' +
      '<div class="row" style="margin-top:10px;gap:6px"><span class="muted">محل خروج کالا:</span>' +
      warehouseSelect('warehouse', cart.warehouse, 'id="co-warehouse" style="flex:1"') + '</div></div>' +
      '<div class="sticky-search"><div class="card">' +
      searchBoxHtml('co-search', 'جست‌وجو در کاتالوگ', cart.query) +
      categoryChips('co-category', state.lists.categories, orderUi.category) +
      '<div class="toolbar" style="margin:8px 0 0">' +
      '<select class="input grow" id="co-brand"><option value="">همه برندها</option>' +
      state.lists.brands.map(function (b) {
        return '<option ' + (orderUi.brand === b ? 'selected' : '') + '>' + esc(b) + '</option>';
      }).join('') + '</select></div>' +
      '<div class="view-toggle" style="margin-top:8px">' +
      '<button class="btn small' + (orderUi.view === 'grid' ? ' active' : '') + '" id="co-view-grid">▦ عکس‌دار</button>' +
      '<button class="btn small' + (orderUi.view === 'list' ? ' active' : '') + '" id="co-view-list">☰ فهرستی</button>' +
      '</div></div></div>' +
      '<p class="muted" style="margin:2px 2px 10px">روی هر کالا ضربه بزنید تا به سبد اضافه شود.</p>';

    if (!products.length) {
      html += '<div class="empty">کالایی با این جست‌وجو/فیلتر پیدا نشد.</div>';
    } else if (orderUi.view === 'list') {
      html += products.slice(0, 120).map(function (p) {
        var inCart = cart.lines[p.id] ? cart.lines[p.id].qty : 0;
        return '<div class="card row pick-row" data-pick="' + esc(p.id) + '" role="button" tabindex="0">' +
          thumbHtml(p, 'thumb') +
          '<div style="flex:1"><strong>' + esc(p.name) + '</strong>' +
          (packChip(p) || '<span class="pack-chip pack-chip-empty">&nbsp;</span>') + priceBlockHtml(p) + discountBadge(p) +
          stockBadge(p, figures[p.id]) +
          (inCart ? ' <span class="in-cart-badge">' + faNum(inCart) + ' عدد در سبد</span>' : '') +
          '</div>' +
          (inCart
            ? '<div class="pick-stepper">' +
              '<button type="button" data-cart-dec="' + esc(p.id) + '" aria-label="کم‌کردن">−</button>' +
              '<span class="qty-val">' + faNum(inCart) + ' ' + esc(cart.lines[p.id] && cart.lines[p.id].sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) + '</span>' +
              '<button type="button" data-cart-inc="' + esc(p.id) + '" aria-label="زیادکردن">＋</button></div>'
            : '<div class="pick-add big-add" role="button" aria-label="افزودن به سبد" title="افزودن به سبد">＋</div>') +
          '</div>';
      }).join('');
      if (products.length > 120) {
        html += '<p class="muted" style="text-align:center">برای دیدن بقیه کالاها جست‌وجو کنید.</p>';
      }
    } else {
      html += '<div class="product-grid">' + products.slice(0, 120).map(function (p) {
        var inCart = cart.lines[p.id] ? cart.lines[p.id].qty : 0;
        return '<div class="product-card pick-card" data-pick="' + esc(p.id) + '" role="button" tabindex="0">' +
          '<div class="pc-photo">' + thumbHtml(p, 'thumb') + stockCornerBadge(p, figures[p.id]) +
          (inCart ? '<span class="qty-badge">' + faNum(inCart) + '</span>' : '') + '</div>' +
          '<div class="pc-body"><div class="pc-name">' + esc(p.name) + '</div>' +
          (packChip(p) || '<span class="pack-chip pack-chip-empty">&nbsp;</span>') +
          priceBlockHtml(p) +
          '<div class="pc-meta">' + stockBadge(p, figures[p.id]) +
          '<span class="muted">کل: ' + faNum((totalFigures[p.id] || {}).available || 0) + '</span></div>' +
          (inCart ? '<div class="in-cart-badge">' + faNum(inCart) + ' عدد در سبد</div>' : '') +
          (inCart
            ? '<div class="pick-stepper">' +
              '<button type="button" data-cart-dec="' + esc(p.id) + '" aria-label="کم‌کردن">−</button>' +
              '<span class="qty-val">' + faNum(inCart) + ' ' + esc(cart.lines[p.id] && cart.lines[p.id].sellUnit === 'pack' ? D.packInfo(p).packUnit : p.unit) + '</span>' +
              '<button type="button" data-cart-inc="' + esc(p.id) + '" aria-label="زیادکردن">＋</button></div>'
            : '<div class="pick-add big-add" role="button" aria-label="افزودن به سبد" title="افزودن به سبد">＋</div>') +
          '</div></div>';
      }).join('') + '</div>';
      if (products.length > 120) {
        html += '<p class="muted" style="text-align:center">برای دیدن بقیه کالاها جست‌وجو کنید.</p>';
      }
    }

    // Sticky cart bar: sits above the bottom nav and never covers the grid
    // (a spacer below keeps the last row scrollable into full view).
    html += '<div class="cart-bar-spacer"></div>' +
      '<div class="cart-sticky-bar">' +
      (lines.length
        ? '<div class="csb-info"><strong>' + faNum(totals.itemCount) + ' عدد</strong>' +
          '<span class="muted">مبلغ نهایی: ' + money(totals.total) + '</span></div>' +
          '<button class="btn primary" id="co-open-cart">مشاهده سبد و ثبت سفارش</button>'
        : '<div class="csb-info"><strong>سبد خالی است</strong>' +
          '<span class="muted">روی کالا ضربه بزنید تا اضافه شود</span></div>' +
          '<button class="btn primary" id="co-open-cart" disabled>مشاهده سبد و ثبت سفارش</button>') +
      '</div>';

    $view.innerHTML = html;
    bindCommon();

    document.getElementById('co-customer').onchange = function (e) {
      cart.customerId = e.target.value || null;
      var selCust = cart.customerId ? customerById(cart.customerId) : null;
      if (selCust && selCust.discountPercent) {
        var sub = D.orderTotals(cartPreviewLines(), 0, 0).subtotal;
        cart.orderDiscount = Math.round(sub * selCust.discountPercent / 100);
      }
    };
    document.getElementById('co-warehouse').onchange = function (e) {
      cart.warehouse = e.target.value; render();
    };
    document.getElementById('co-new-customer').onclick = function () {
      customerFormSheet(null, function (c) { cart.customerId = c.id; render(); });
    };
    var search = document.getElementById('co-search');
    search.addEventListener('input', function () {
      cart.query = search.value;
      var pos = search.selectionStart;
      render();
      refocusSearch(document.getElementById('co-search'), pos);
    });
    attachAutocomplete(search, productSuggestions(true), function (it) {
      cart.query = it.value; render();
      refocusSearch(document.getElementById('co-search'), it.value.length);
    });
    bindCategoryChips('co-category', function (cat) {
      orderUi.category = cat; render();
    });
    document.getElementById('co-brand').onchange = function (e) {
      orderUi.brand = e.target.value; render();
    };
    document.getElementById('co-view-grid').onclick = function () {
      orderUi.view = 'grid'; render();
    };
    document.getElementById('co-view-list').onclick = function () {
      orderUi.view = 'list'; render();
    };
    function addToCart(pid) {
      var p = productById(pid);
      if (!p) return;
      if (!cart.lines[pid]) cart.lines[pid] = { qty: 0, sellUnit: D.packInfo(p).hasPack ? 'pack' : 'base', lineDiscount: 0 };
      cart.lines[pid].qty++;
      render();
    }
    $view.querySelectorAll('[data-pick]').forEach(function (el) {
      el.onclick = function () { addToCart(el.getAttribute('data-pick')); };
    });
    $view.querySelectorAll('[data-cart-inc]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        cart.lines[el.getAttribute('data-cart-inc')].qty++;
        render();
      };
    });
    $view.querySelectorAll('[data-cart-dec]').forEach(function (el) {
      el.onclick = function (e) {
        e.stopPropagation();
        var pid = el.getAttribute('data-cart-dec');
        cart.lines[pid].qty--;
        if (cart.lines[pid].qty <= 0) delete cart.lines[pid];
        render();
      };
    });
    var openBtn = document.getElementById('co-open-cart');
    if (openBtn && lines.length) openBtn.onclick = function () { openCartSheet(); };

    // Cart sheet: lines, discounts, totals and the three save actions.
    // Closing it returns to the grid with the cart intact.
    function openCartSheet() {
      var sheetLines = cartLinesArray();
      var sheetPreview = cartPreviewLines();
      var sheetTotals = D.orderTotals(sheetPreview, cart.orderDiscount, cart.extraCost);
      var body = '<div class="row-between"><h3 style="margin:0">سبد سفارش</h3>' +
        '<button class="btn small" data-close>بازگشت به انتخاب کالا</button></div>';
      if (!sheetLines.length) {
        body += '<div class="empty" style="padding:28px 16px">سبد خالی است؛ اول از صفحه سفارش روی کالا ضربه بزنید تا اضافه شود.</div>';
      } else {
        body += sheetLines.map(function (l) {
          var p = productById(l.productId);
          var info = D.sellPriceInfo(p, l.sellUnit, null, state);
          // Same pricing the domain snapshots on save (min-order rule +
          // rounding rule: line total = qty × unit price).
          var pv = null;
          sheetPreview.forEach(function (x) { if (x.productId === l.productId && x.sellQty != null) pv = x; });
          var lineTotal = pv ? pv.lineTotal : D.lineQuote(p, l.sellUnit, l.qty, null, state).lineTotal;
          if (pv && !pv.discountType && info.discount) {
            info = D.sellPriceInfo(p, l.sellUnit, null, state, { noProductDiscount: true });
          }
          return '<div class="card cart-line" style="margin-top:12px"><div class="row">' +
            '<div class="cart-thumb-wrap">' + thumbHtml(p, 'thumb') +
            '<span class="qty-badge">' + faNum(l.qty) + '</span></div>' +
            '<div style="flex:1"><strong>' + esc(p.name) + '</strong>' + packChip(p) +
            '<div class="muted">' + money(pv ? pv.sellUnitPrice : info.price) + ' × ' + faNum(l.qty) + ' ' + esc(info.unitLabel) +
            (info.discount ? ' <s class="old-price">' + money(info.listPrice) + '</s> ' + discountBadge(p) : '') + '</div>' +
            (info.retailPrice != null
              ? '<div class="muted">مصرف‌کننده: ' + money(info.retailPrice) + '</div>' +
                shopkeeperNoteHtml(p, info.price, info.retailPrice)
              : '') +
            (D.packInfo(p).hasPack ? '<div class="segmented" style="margin-top:6px">' +
              '<button type="button" class="seg-btn' + (l.sellUnit === 'pack' ? ' active' : '') +
              '" data-cart-unit="pack" data-pid="' + esc(p.id) + '">' + esc(D.packInfo(p).packUnit) + '</button>' +
              '<button type="button" class="seg-btn' + (l.sellUnit === 'base' ? ' active' : '') +
              '" data-cart-unit="base" data-pid="' + esc(p.id) + '">' + esc(p.unit) + '</button></div>' : '') +
            '<div class="cart-line-total">' + priceHtml(lineTotal - (l.lineDiscount || 0)) + '</div></div>' +
            '<button type="button" class="icon-btn danger-icon" data-sheet-remove="' + esc(p.id) +
            '" aria-label="حذف از سبد">🗑</button>' +
            '<div class="qty-ctrl">' +
            '<button data-sheet-dec="' + esc(p.id) + '">−</button>' +
            '<span class="qty-val">' + faNum(l.qty) + '</span>' +
            '<button data-sheet-inc="' + esc(p.id) + '">＋</button></div></div>' +
            '<div class="form-grid" style="margin-top:10px">' +
            field('تخفیف این قلم', moneyInput('disc-' + p.id, l.lineDiscount || 0, 'data-sheet-disc="' + p.id + '"')) +
            '</div></div>';
        }).join('');
        body += '<div class="card">' +
          field('محل خروج کالا (انبار)', warehouseSelect('warehouse', cart.warehouse, 'id="co-sheet-warehouse"')) +
          '<div class="form-grid">' +
          jalaliDateField('تاریخ ثبت سفارش *', 'orderDate', parseJalaliInput(cart.orderDate), 'id="co-order-date"') +
          jalaliDateField('تاریخ تحویل', 'deliveryDate', parseJalaliInput(cart.deliveryDate), 'id="co-delivery-date"') +
          '</div>' +
          field('نوع پرداخت',
            '<div class="segmented" id="co-payment-type">' +
            ['cash', 'credit', 'cheque'].map(function (t) {
              return '<button type="button" class="seg-btn' +
                (cart.paymentType === t ? ' active' : '') +
                '" data-pay-type="' + t + '">' + PAYMENT_FA[t] + '</button>';
            }).join('') + '</div>') +
          field('مبلغ پرداخت‌شده نقدی (خالی = ' + (cart.paymentType === 'cash' ? 'پرداخت کامل' : 'صفر') + ')',
            moneyInput('paidAmount', cart.paidAmount, 'id="co-paid"')) +
          (cart.paymentType === 'cheque'
            ? '<div class="form-grid">' +
              field('شماره چک', textInput('chequeNumber', cart.cheque.number, 'id="co-ch-number"')) +
              field('بانک', textInput('chequeBank', cart.cheque.bank, 'id="co-ch-bank"')) +
              jalaliDateField('تاریخ سررسید چک', 'chequeDue', parseJalaliInput(cart.cheque.dueDate), 'id="co-ch-due"') +
              field('مبلغ چک (خالی = مانده سفارش)', moneyInput('chequeAmount', cart.cheque.amount, 'id="co-ch-amount"')) +
              '</div>'
            : '') +
          '<div class="form-grid">' +
          field('تخفیف کل سفارش' + (function () {
            var cc = cart.customerId ? customerById(cart.customerId) : null;
            return cc && cc.discountPercent
              ? ' (تخفیف همیشگی ' + esc(cc.name) + ': ' + faNum(cc.discountPercent) + '٪)'
              : '';
          })(), moneyInput('orderDiscount', cart.orderDiscount, 'id="co-order-discount"')) +
          field('هزینه اضافی (ارسال و…)', moneyInput('extraCost', cart.extraCost, 'id="co-extra"')) +
          '</div>' +
          field('🎁 تخفیف لحظه‌ای همین خرید (درصد)', numInput('instantPercent', cart.instantPercent || 0, 'id="co-instant-pct"')) +
          field('توضیحات سفارش', textInput('note', cart.note, 'id="co-note"')) +
          '<div class="totals">' +
          '<div><span>جمع اقلام (' + faNum(sheetTotals.itemCount) + ' عدد، ' + faNum(sheetTotals.distinctCount) + ' قلم)</span><span>' + money(sheetTotals.subtotal) + '</span></div>' +
          '<div><span>مجموع تخفیف</span><span>' + money(sheetTotals.lineDiscounts + sheetTotals.orderDiscount) + '</span></div>' +
          '<div><span>هزینه اضافی</span><span>' + money(sheetTotals.extraCost) + '</span></div>' +
          retailTotalsRow(sheetLines, true) +
          '<div class="grand"><span>مبلغ کل</span><span>' + money(sheetTotals.total) + '</span></div>' +
          cartFooterHtml(sheetTotals.total) + '</div>' +
          '<div class="btn-row">' +
          '<button class="btn" id="co-draft">ذخیره پیش‌نویس</button>' +
          '<button class="btn" id="co-confirm">تأیید و رزرو</button>' +
          '</div>' +
          '<div class="cart-sheet-footer">' +
          '<div class="csf-payable"><span>مبلغ قابل پرداخت:</span>' +
          '<strong>' + priceHtml(sheetTotals.total) + '</strong></div>' +
          '<button class="btn primary big-cta" id="co-complete">ثبت فروش نهایی</button>' +
          '</div>' +
          '<div class="btn-row"><button class="btn danger" id="co-clear">خالی‌کردن سبد</button></div>' +
          '</div>';
      }
      var sheet = openSheet(body);
      sheet.querySelector('[data-close]').onclick = function () { closeSheet(); render(); };
      sheet.querySelectorAll('[data-sheet-inc]').forEach(function (el) {
        el.onclick = function () {
          cart.lines[el.getAttribute('data-sheet-inc')].qty++;
          openCartSheet();
        };
      });
      sheet.querySelectorAll('[data-sheet-dec]').forEach(function (el) {
        el.onclick = function () {
          var pid = el.getAttribute('data-sheet-dec');
          cart.lines[pid].qty--;
          if (cart.lines[pid].qty <= 0) delete cart.lines[pid];
          openCartSheet();
        };
      });
      sheet.querySelectorAll('[data-cart-unit]').forEach(function (el) {
        el.onclick = function () {
          cart.lines[el.getAttribute('data-pid')].sellUnit = el.getAttribute('data-cart-unit');
          openCartSheet();
        };
      });
      sheet.querySelectorAll('[data-sheet-disc]').forEach(function (el) {
        el.onchange = function () {
          cart.lines[el.getAttribute('data-sheet-disc')].lineDiscount = Math.max(0, parseNum(el.value));
          openCartSheet();
        };
      });
      var od = sheet.querySelector('#co-order-discount');
      if (od) od.onchange = function (e) {
        cart.orderDiscount = Math.max(0, parseNum(e.target.value));
        cart.instantPercent = 0;
        openCartSheet();
      };
      var ip = sheet.querySelector('#co-instant-pct');
      if (ip) ip.onchange = function (e) {
        var pct = Math.min(90, Math.max(0, parseNum(e.target.value)));
        cart.instantPercent = pct;
        var sub2 = D.orderTotals(cartPreviewLines(), 0, 0).subtotal;
        cart.orderDiscount = Math.round(sub2 * pct / 100);
        openCartSheet();
      };
      var ex = sheet.querySelector('#co-extra');
      if (ex) ex.onchange = function (e) {
        cart.extraCost = Math.max(0, parseNum(e.target.value)); openCartSheet();
      };
      var note = sheet.querySelector('#co-note');
      if (note) note.onchange = function (e) { cart.note = e.target.value; };
      var clearBtn = sheet.querySelector('#co-clear');
      if (clearBtn) clearBtn.onclick = function () {
        cart = newCart(); closeSheet(); render();
      };
      function syncSheetFields() {
        var w = sheet.querySelector('#co-sheet-warehouse');
        if (w) cart.warehouse = w.value;
        var od2 = sheet.querySelector('#co-order-date');
        if (od2) cart.orderDate = od2.value;
        var dd = sheet.querySelector('#co-delivery-date');
        if (dd) cart.deliveryDate = dd.value;
        // payment type lives in cart.paymentType (segmented control)
        var paid = sheet.querySelector('#co-paid');
        if (paid) cart.paidAmount = paid.value;
        var chn = sheet.querySelector('#co-ch-number');
        if (chn) cart.cheque.number = chn.value;
        var chb = sheet.querySelector('#co-ch-bank');
        if (chb) cart.cheque.bank = chb.value;
        var chd = sheet.querySelector('#co-ch-due');
        if (chd) cart.cheque.dueDate = chd.value;
        var cha = sheet.querySelector('#co-ch-amount');
        if (cha) cart.cheque.amount = cha.value;
      }
      var paidInp = sheet.querySelector('#co-paid');
      if (paidInp) paidInp.onchange = function () { syncSheetFields(); openCartSheet(); };
      sheet.querySelectorAll('[data-pay-type]').forEach(function (el) {
        el.onclick = function () {
          syncSheetFields();
          cart.paymentType = el.getAttribute('data-pay-type');
          openCartSheet();
        };
      });
      sheet.querySelectorAll('[data-sheet-remove]').forEach(function (el) {
        el.onclick = function () {
          delete cart.lines[el.getAttribute('data-sheet-remove')];
          openCartSheet();
        };
      });
      var wSel = sheet.querySelector('#co-sheet-warehouse');
      if (wSel) wSel.onchange = function () { cart.warehouse = wSel.value; };
      var draftBtn = sheet.querySelector('#co-draft');
      sheet._sync = syncSheetFields;
      if (draftBtn) draftBtn.onclick = function () { syncSheetFields(); saveCart('draft'); };
      var confirmBtn = sheet.querySelector('#co-confirm');
      if (confirmBtn) confirmBtn.onclick = function () { syncSheetFields(); saveCart('confirm'); };
      var completeBtn = sheet.querySelector('#co-complete');
      if (completeBtn) completeBtn.onclick = function () { syncSheetFields(); saveCart('complete'); };
    }

    function saveCart(mode) {
      var orderDateIso = parseJalaliInput(cart.orderDate);
      var deliveryIso = parseJalaliInput(cart.deliveryDate);
      var chequeDueIso = parseJalaliInput(cart.cheque.dueDate);
      if (orderDateIso === undefined || deliveryIso === undefined || chequeDueIso === undefined) {
        toast('تاریخ شمسی را درست وارد کنید؛ مثل 1405/09/21'); return;
      }
      var data = {
        customerId: cart.customerId, lines: cartLinesArray(),
        orderDiscount: cart.orderDiscount, extraCost: cart.extraCost, note: cart.note,
        warehouse: cart.warehouse,
        orderDate: orderDateIso || new Date().toISOString(),
        deliveryDate: deliveryIso || null,
        paymentType: cart.paymentType,
        paidAmount: cart.paidAmount === '' || cart.paidAmount == null
          ? (cart.paymentType === 'cash' && mode === 'complete' ? null : 0)
          : parseNum(cart.paidAmount),
        cheque: cart.paymentType === 'cheque' ? {
          number: cart.cheque.number, bank: cart.cheque.bank,
          dueDate: chequeDueIso || null,
          amount: cart.cheque.amount === '' ? null : parseNum(cart.cheque.amount)
        } : null
      };
      // Cash + complete + no explicit amount = paid in full (domain settles it).
      if (data.paidAmount === null) data.paidAmount = 0;
      try { D.validateOrderRegistration(state, data); }
      catch (e) { toast(e.message); return; }
      var orderId = cart.editingOrderId;
      // Stable ids per intent: a double-tap or retry after a failed save
      // reuses the same id, so the sale can never be recorded twice.
      if (!cart._opSave) cart._opSave = D.uuid();
      if (!cart._opFinal) cart._opFinal = D.uuid();
      mutate(function (opId) {
        if (orderId) return D.updateDraftOrder(state, orderId, data, opId);
        var res = D.createOrder(state, data, opId);
        if (res.order) orderId = res.order.id;
        return res;
      }, null, { operationId: cart._opSave }).then(function (ok) {
        if (!ok) return; // cart + sheet stay intact for correction/retry
        cart._opSave = null; // next edit is a new intent
        if (mode === 'draft') {
          toast('پیش‌نویس ذخیره شد');
          cart = newCart();
          closeSheet();
          showInvoice(orderId);
          return;
        }
        mutate(function (opId) {
          return mode === 'confirm'
            ? D.confirmOrder(state, orderId, opId)
            : D.completeOrder(state, orderId, opId);
        }, mode === 'confirm' ? 'سفارش تأیید و موجودی رزرو شد' : 'فروش ثبت شد ✅',
        { operationId: cart._opFinal }).then(function (r) {
          closeSheet();
          if (!r) { go('order', { id: orderId }); return; }
          cart = newCart();
          showInvoice(orderId);
        });
      });
    }
  }

  // Cart footer: مبلغ کل is above; here پرداخت‌شده + مانده بدهکار/بستانکار.
  // Consumer-price totals row (phase 1). In the cart the «same moment»
  // retail price is the product's current retailPrice; in the invoice the
  // stored retailPriceSnapshot is used. Missing on any line → «قابل محاسبه
  // نیست», never a partial sum. Display-only — not part of payable amount.
  function retailTotalsRow(lines, enrichWithProduct) {
    var enriched = (lines || []).map(function (l) {
      if (!enrichWithProduct) return l;
      var p = productById(l.productId);
      var factor = l.sellUnit === 'pack' ? D.packInfo(p).count : 1;
      return { qty: l.qty * factor, retailPriceSnapshot: p && p.retailPrice != null ? p.retailPrice : null };
    });
    var rt = D.retailTotals(enriched);
    return '<div><span>جمع قیمت مصرف‌کننده</span><span>' +
      (rt.computable ? money(rt.retailTotal) : 'قابل محاسبه نیست') + '</span></div>';
  }
  // Per-unit shopkeeper markup line for cart/cart-sheet contexts (product's
  // current retail price vs the line's editable wholesale price).
  function shopkeeperNoteHtml(p, unitPrice, retailPrice) {
    var sp = D.shopkeeperProfit({ retailPriceSnapshot: retailPrice != null ? retailPrice : p.retailPrice, unitPrice: unitPrice });
    if (!sp.computable) return '';
    var warn = sp.amount < 0 ? ' warn-text' : '';
    return '<div class="muted' + warn + '">سود تقریبی هر واحد، پیش از تخفیف: ' + money(sp.amount) +
      ' <span class="muted">(درصد سود روی قیمت خرید شما: ' + faNum(sp.markupPercent) + '٪)</span></div>';
  }

  function cartFooterHtml(total) {
    var paidEntered = !(cart.paidAmount === '' || cart.paidAmount == null);
    var paid = paidEntered ? parseNum(cart.paidAmount)
      : (cart.paymentType === 'cash' ? total : 0);
    var remaining = total - paid;
    var html = '<div><span>پرداخت‌شده</span><span>' + money(paid) + '</span></div>';
    if (cart.paymentType === 'cheque') {
      var chequeAmt = cart.cheque.amount === '' || cart.cheque.amount == null
        ? Math.max(0, remaining) : parseNum(cart.cheque.amount);
      html += '<div><span>مبلغ چک (در جریان)</span><span>' + money(chequeAmt) + '</span></div>';
    }
    if (remaining > 0) {
      html += '<div><span>مانده (بدهکار)</span><strong>' + money(remaining) + '</strong></div>';
    } else if (remaining < 0) {
      html += '<div><span>بستانکار</span><strong>' + money(-remaining) + '</strong></div>';
    } else {
      html += '<div><span>مانده</span><strong>تسویه ✅</strong></div>';
    }
    return html;
  }

  // --------------------------------------------------------------- invoice
  function invoiceHtml(o) {
    var c = o.customerId ? customerById(o.customerId) : null;
    var remaining = D.orderRemaining(state, o);
    var paid = o.total - D.returnsAmount(o) - remaining;
    var rows = o.lines.map(function (l) {
      var p = productById(l.productId);
      // Retail snapshot per line (schema v3). Old lines without it show «—»;
      // history is never rebuilt from today's product prices.
      var sp = D.shopkeeperProfit(l);
      var retailCell = l.retailPriceSnapshot != null
        ? money(l.retailSellUnitPrice != null ? l.retailSellUnitPrice : l.retailPriceSnapshot) +
          (sp.computable ? '<br><span class="muted">سود تقریبی هر واحد، پیش از تخفیف: ' + money(sp.amount) + '</span>' : '')
        : '<span class="muted">—</span>';
      return '<tr><td>' + faNum(o.lines.indexOf(l) + 1) + '</td>' +
        '<td>' + esc(p ? p.name : 'کالای حذف‌شده') +
        (l.packLabel ? '<br><span class="muted">' + esc(l.packLabel) + '</span>' : '') +
        (l.discountPercent ? '<br><span class="discount-badge">' + faNum(l.discountPercent) + '٪ ' +
          esc(l.discountLabel || 'تخفیف') + '</span>' : '') + '</td>' +
        '<td>' + esc(l.sellUnitLabel || (p ? p.unit : '')) + '</td>' +
        '<td>' + faNum(l.sellQty != null ? l.sellQty : l.qty) + '</td>' +
        '<td>' + money(l.sellUnitPrice != null ? l.sellUnitPrice : l.unitPrice) +
        (l.discountPercent && l.listSellUnitPrice ? '<br><s class="old-price">' +
          money(l.listSellUnitPrice) + '</s>' : '') + '</td>' +
        '<td>' + retailCell + '</td>' +
        '<td>' + money(l.lineDiscount || 0) + '</td>' +
        '<td>' + money(D.lineGross(l) - (l.lineDiscount || 0)) + '</td></tr>';
    }).join('');
    return '<div class="invoice invoice-formal" id="invoice-print-area">' +
      '<div class="inv-head"><div class="inv-shop">' +
      esc(state.settings.businessName || 'فروشگاه مسعود') + '</div>' +
      '<div class="inv-title">فاکتور فروش رسمی</div></div>' +
      '<div class="totals" style="margin-top:12px">' +
      '<div><span>شماره سفارش</span><span dir="ltr">' + esc(String(o.id).slice(0, 8)) + '</span></div>' +
      '<div><span>وضعیت</span><span>' + esc(STATUS_FA[o.status] || o.status) + '</span></div>' +
      '<div><span>مشتری</span><span>' + esc(c ? c.name : 'مشتری حضوری') +
      (c && c.phone ? ' — ' + esc(c.phone) : '') + '</span></div>' +
      '<div><span>تاریخ ثبت سفارش</span><span>' + fmtDate(o.orderDate || o.createdAt) + '</span></div>' +
      (o.deliveryDate ? '<div><span>تاریخ تحویل</span><span>' + fmtDate(o.deliveryDate) + '</span></div>' : '') +
      '<div><span>محل خروج کالا</span><span>' + esc(o.warehouse || 'انبار خودم') + '</span></div>' +
      '<div><span>نوع پرداخت</span><span>' + esc(PAYMENT_FA[o.paymentType] || 'نسیه') + '</span></div>' +
      (o.paymentType === 'cheque' && o.cheque
        ? '<div><span>چک</span><span>شماره ' + esc(o.cheque.number || '—') +
          (o.cheque.bank ? ' · بانک ' + esc(o.cheque.bank) : '') +
          (o.cheque.dueDate ? ' · سررسید ' + fmtDate(o.cheque.dueDate) : '') +
          ' · مبلغ ' + money(o.cheque.amount) + '</span></div>' : '') +
      '</div>' +
      '<div class="table-wrap" style="margin-top:10px"><table class="simple invoice-table">' +
      '<thead><tr><th>ردیف</th><th>کالا</th><th>واحد</th><th>تعداد</th><th>قیمت واحد عمده</th><th>قیمت مصرف‌کننده</th><th>تخفیف</th><th>مبلغ</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>' +
      '<div class="totals" style="margin-top:10px">' +
      '<div><span>مبلغ کل</span><span>' + money(o.subtotal) + '</span></div>' +
      '<div><span>مجموع تخفیف</span><span>' + money(o.lineDiscounts + o.orderDiscount) + '</span></div>' +
      '<div><span>هزینه اضافی</span><span>' + money(o.extraCost) + '</span></div>' +
      retailTotalsRow(o.lines, false) +
      (D.returnsAmount(o) ? '<div><span>مرجوعی</span><span>−' + money(D.returnsAmount(o)) + '</span></div>' : '') +
      '<div class="grand"><span>مبلغ نهایی</span><span>' + money(o.total - D.returnsAmount(o)) + '</span></div>' +
      '<div><span>پرداخت‌شده</span><span>' + money(Math.max(0, paid)) + '</span></div>' +
      (remaining > 0
        ? '<div><span>مانده (بدهکار)</span><strong>' + money(remaining) + '</strong></div>'
        : remaining < 0
          ? '<div><span>بستانکار</span><strong>' + money(-remaining) + '</strong></div>'
          : '<div><span>مانده</span><strong>تسویه ✅</strong></div>') +
      '</div>' +
      (o.note ? '<p class="muted">' + esc(o.note) + '</p>' : '') +
      '<div class="inv-sign"><span>امضای فروشنده</span><span>امضای خریدار</span></div>' +
      '</div>';
  }
  function showInvoice(orderId) {
    var o = D.findById(state.orders, orderId);
    if (!o) { go('orders'); return; }
    var sheet = openSheet(invoiceHtml(o) +
      '<div class="btn-row no-print">' +
      '<button class="btn" id="inv-print">🖨 چاپ / اشتراک‌گذاری</button>' +
      '<button class="btn" id="inv-new">سفارش جدید</button>' +
      '<button class="btn primary" id="inv-ok">تأیید</button></div>');
    sheet.querySelector('#inv-ok').onclick = function () { closeSheet(); go('orders'); };
    sheet.querySelector('#inv-new').onclick = function () {
      closeSheet(); cart = newCart(); go('new-order');
    };
    sheet.querySelector('#inv-print').onclick = function () { window.print(); };
  }

  // ---------------------------------------------------------------- orders
  var STATUS_FA = {
    draft: 'پیش‌نویس', confirmed: 'تأییدشده (رزرو)', completed: 'تکمیل‌شده',
    cancelled: 'لغوشده', returned: 'مرجوع‌شده'
  };
  function statusBadge(status) {
    var cls = status === 'completed' ? 'ok' : status === 'confirmed' ? 'info'
      : status === 'cancelled' || status === 'returned' ? 'danger' : 'warn';
    return '<span class="badge ' + cls + '">' + esc(STATUS_FA[status] || status) + '</span>';
  }

  function viewOrders() {
    var list = state.orders.filter(D.alive)
      .filter(function (o) {
        if (ordersUi.status === 'active') return o.status !== 'cancelled' && o.status !== 'returned';
        return !ordersUi.status || o.status === ordersUi.status;
      })
      .slice().sort(function (a, b) { return a.createdAt > b.createdAt ? -1 : 1; });
    var html = '<h2 class="section-title">سفارش‌ها و فروش‌ها</h2>' +
      '<div class="toolbar"><select class="input grow" id="ord-status">' +
      opt('active', 'سفارش‌های فعال (بدون لغوشده)', ordersUi.status) +
      opt('', 'همه وضعیت‌ها', ordersUi.status) +
      Object.keys(STATUS_FA).map(function (k) { return opt(k, STATUS_FA[k], ordersUi.status); }).join('') +
      '</select></div>';
    if (!list.length) html += '<div class="empty">سفارشی ثبت نشده است.</div>';
    html += list.slice(0, 100).map(function (o) {
      var c = o.customerId ? customerById(o.customerId) : null;
      var items = o.lines.reduce(function (s, l) { return s + l.qty; }, 0);
      return '<div class="card" data-open-order="' + esc(o.id) + '" style="cursor:pointer">' +
        '<div class="row-between"><strong>' + esc(c ? c.name : 'مشتری حضوری') + '</strong>' +
        statusBadge(o.status) + '</div>' +
        '<div class="row-between muted"><span>' + fmtDateTime(o.completedAt || o.createdAt) +
        ' · ' + faNum(items) + ' عدد</span><strong style="color:var(--text)">' + money(o.total) + '</strong></div></div>';
    }).join('');
    $view.innerHTML = html;
    bindCommon();
    document.getElementById('ord-status').onchange = function (e) {
      ordersUi.status = e.target.value; render();
    };
    $view.querySelectorAll('[data-open-order]').forEach(function (el) {
      el.onclick = function () { go('order', { id: el.getAttribute('data-open-order') }); };
    });
  }

  function viewOrder(id) {
    var o = D.findById(state.orders, id);
    if (!o || !D.alive(o)) { $view.innerHTML = '<div class="empty">سفارش پیدا نشد.</div>'; return; }
    var c = o.customerId ? customerById(o.customerId) : null;
    var paid = state.payments
      .filter(function (p) { return p.orderId === o.id && p.kind === 'payment' && !p.deletedAt; })
      .reduce(function (s, p) { return s + p.amount; }, 0);
    var html = '<div class="row-between"><h2 class="section-title">سفارش ' +
      esc(c ? c.name : 'مشتری حضوری') + '</h2>' + statusBadge(o.status) + '</div>' +
      '<p class="muted">تاریخ ثبت سفارش: ' + fmtDate(o.orderDate || o.createdAt) +
      (o.deliveryDate ? ' · تحویل: ' + fmtDate(o.deliveryDate) : '') +
      (o.completedAt ? ' · تکمیل: ' + fmtDateTime(o.completedAt) : '') + '<br>' +
      'محل خروج کالا: ' + esc(o.warehouse || 'انبار خودم') +
      ' · نوع پرداخت: ' + esc(PAYMENT_FA[o.paymentType] || 'نسیه') +
      (o.paymentType === 'cheque' && o.cheque
        ? ' (چک ' + esc(o.cheque.number || '') +
          (o.cheque.dueDate ? '، سررسید ' + fmtDate(o.cheque.dueDate) : '') + ')' : '') +
      ' · مانده: ' + money(Math.max(0, D.orderRemaining(state, o))) + '</p>' +
      '<div class="card">' + o.lines.map(function (l) {
        var p = productById(l.productId);
        return '<div class="row" style="padding:6px 0">' +
          (p ? thumbHtml(p, 'thumb') : '') +
          '<div style="flex:1"><strong>' + esc(p ? p.name : 'کالای حذف‌شده') + '</strong>' +
          '<div class="muted">' + money(l.sellUnitPrice != null ? l.sellUnitPrice : l.unitPrice) +
          ' × ' + faNum(l.sellQty != null ? l.sellQty : l.qty) + ' ' +
          esc(l.sellUnitLabel || (p ? p.unit : '')) +
          (l.discountPercent ? ' · ' + faNum(l.discountPercent) + '٪ ' + esc(l.discountLabel || 'تخفیف') : '') +
          (l.lineDiscount ? ' − تخفیف ' + money(l.lineDiscount) : '') + '</div></div>' +
          '<strong>' + money(D.lineGross(l) - (l.lineDiscount || 0)) + '</strong></div>';
      }).join('') +
      '<div class="totals" style="margin-top:10px">' +
      '<div><span>جمع اقلام</span><span>' + money(o.subtotal) + '</span></div>' +
      '<div><span>مجموع تخفیف</span><span>' + money(o.lineDiscounts + o.orderDiscount) + '</span></div>' +
      '<div><span>هزینه اضافی</span><span>' + money(o.extraCost) + '</span></div>' +
      '<div class="grand"><span>مبلغ نهایی</span><span>' + money(o.total) + '</span></div>' +
      ((o.status === 'completed' || o.status === 'returned') && !hideCost()
        ? '<div><span>سود ناخالص این سفارش</span><span>' + money(D.orderProfitNet(o)) + '</span></div>' : '') +
      ((o.returns && o.returns.length)
        ? '<div><span>مرجوعی‌ها</span><span>' + o.returns.map(function (r) {
            return (r.condition === 'defective' ? 'معیوب' : 'سالم') + ' · ' + money(r.amount);
          }).join('، ') + '</span></div>' : '') +
      (paid ? '<div><span>پرداخت‌شده برای این سفارش</span><span>' + money(paid) + '</span></div>' : '') +
      (function () {
        var rem = D.orderRemaining(state, o);
        if (rem > 0) return '<div><span>مانده (بدهکار)</span><strong>' + money(rem) + '</strong></div>';
        if (rem < 0) return '<div><span>بستانکار</span><strong>' + money(-rem) + '</strong></div>';
        return '<div><span>مانده</span><strong>تسویه ✅</strong></div>';
      })() +
      '</div>' +
      (o.note ? '<p>' + esc(o.note) + '</p>' : '') +
      '<div class="btn-row" id="ord-actions"></div></div>';
    $view.innerHTML = html;
    bindCommon();

    var actions = document.getElementById('ord-actions');
    var invBtn = document.createElement('button');
    invBtn.className = 'btn';
    invBtn.textContent = '🧾 مشاهده فاکتور';
    invBtn.onclick = function () { showInvoice(o.id); };
    actions.appendChild(invBtn);
    function addBtn(label, cls, fn) {
      var b = document.createElement('button');
      b.className = 'btn ' + (cls || '');
      b.textContent = label;
      b.onclick = fn;
      actions.appendChild(b);
    }
    if (o.status === 'draft') {
      addBtn('ویرایش پیش‌نویس', '', function () {
        cart = newCart();
        cart.editingOrderId = o.id;
        cart.customerId = o.customerId;
        cart.orderDiscount = o.orderDiscount;
        cart.extraCost = o.extraCost;
        cart.note = o.note;
        cart.warehouse = o.warehouse || 'انبار خودم';
        cart.paymentType = o.paymentType || 'credit';
        cart.paidAmount = o.paidAmount || '';
        cart.orderDate = jalaliInputValue(o.orderDate || o.createdAt);
        cart.deliveryDate = o.deliveryDate ? jalaliInputValue(o.deliveryDate) : '';
        cart.cheque = o.cheque ? {
          number: o.cheque.number || '', bank: o.cheque.bank || '',
          dueDate: o.cheque.dueDate ? jalaliInputValue(o.cheque.dueDate) : '',
          amount: o.cheque.amount == null ? '' : o.cheque.amount
        } : { number: '', bank: '', dueDate: '', amount: '' };
        o.lines.forEach(function (l) {
          cart.lines[l.productId] = { qty: l.sellQty != null ? l.sellQty : l.qty, sellUnit: l.sellUnit || 'base', lineDiscount: l.lineDiscount || 0 };
        });
        go('new-order');
      });
      addBtn('تأیید و رزرو', '', function () {
        mutate(function (opId) { return D.confirmOrder(state, o.id, opId); },
          'سفارش تأیید و رزرو شد', { operationId: 'confirm:' + o.id })
          .then(function (r) { if (r) showInvoice(o.id); });
      });
      addBtn('ثبت فروش نهایی', 'primary', function () {
        mutate(function (opId) { return D.completeOrder(state, o.id, opId); },
          'فروش ثبت شد ✅', { operationId: 'complete:' + o.id })
          .then(function (r) { if (r) showInvoice(o.id); });
      });
      addBtn('لغو سفارش', 'danger', cancelFlow);
    }
    if (o.status === 'confirmed') {
      addBtn('ثبت فروش نهایی', 'primary', function () {
        mutate(function (opId) { return D.completeOrder(state, o.id, opId); },
          'فروش ثبت شد ✅', { operationId: 'complete:' + o.id })
          .then(function (r) { if (r) showInvoice(o.id); });
      });
      addBtn('لغو و آزادسازی رزرو', 'danger', cancelFlow);
    }
    if (o.status === 'completed') {
      if (c) addBtn('ثبت پرداخت مشتری', 'primary', function () { paymentSheet(c, o); });
      addBtn('ثبت مرجوعی', 'danger', function () {
        var returned = {};
        (o.returns || []).forEach(function (r) {
          (r.lines || []).forEach(function (l) {
            returned[l.productId] = (returned[l.productId] || 0) + l.qty;
          });
        });
        var soldBy = {};
        o.lines.forEach(function (l) { soldBy[l.productId] = (soldBy[l.productId] || 0) + l.qty; });
        var rows = Object.keys(soldBy).map(function (pid) {
          var p = productById(pid);
          var remaining = soldBy[pid] - (returned[pid] || 0);
          return '<div class="row" style="padding:6px 0"><div style="flex:1">' +
            '<strong>' + esc(p ? p.name : 'کالای حذف‌شده') + '</strong>' +
            '<div class="muted">فروخته‌شده: ' + faNum(soldBy[pid]) +
            ' · باقی‌مانده برای مرجوعی: ' + faNum(remaining) + '</div></div>' +
            numInput('ret-' + pid, remaining, 'data-ret-qty="' + esc(pid) +
              '" style="width:90px" min="0" max="' + remaining + '"') + '</div>';
        }).join('');
        var sheet = openSheet('<h3>مرجوعی سفارش</h3>' +
          '<p class="muted">تعداد مرجوعی هر قلم را مشخص کنید (برای مرجوعی کامل همان عدد بماند).</p>' +
          rows +
          field('وضعیت کالای برگشتی',
            '<select class="input" id="ret-condition">' +
            '<option value="healthy">سالم — برگشت به انبار</option>' +
            '<option value="defective">معیوب — ضایعات، بدون برگشت به انبار</option>' +
            '</select>') +
          '<div class="btn-row"><button class="btn" data-close>انصراف</button>' +
          '<button class="btn primary" id="ret-submit">ثبت مرجوعی</button></div>');
        sheet.querySelector('[data-close]').onclick = closeSheet;
        var intentId = D.uuid();
        sheet.querySelector('#ret-submit').onclick = function () {
          var lines = [];
          sheet.querySelectorAll('[data-ret-qty]').forEach(function (el) {
            var qty = parseNum(el.value);
            if (qty > 0) lines.push({ productId: el.getAttribute('data-ret-qty'), qty: qty });
          });
          if (!lines.length) { toast('تعداد مرجوعی را مشخص کنید'); return; }
          var condition = sheet.querySelector('#ret-condition').value;
          mutate(function (opId) {
            return D.returnOrder(state, o.id, { condition: condition, lines: lines }, opId);
          }, condition === 'healthy' ? 'مرجوعی ثبت و کالا به انبار برگشت' : 'مرجوعی معیوب ثبت شد',
          { operationId: intentId }).then(function (r) { if (r) closeSheet(); });
        };
      });
    }
    function cancelFlow() {
      confirmSheet('لغو سفارش', 'این سفارش لغو شود؟' +
        (o.status === 'confirmed' ? ' رزرو موجودی آزاد می‌شود.' : ''), 'لغو سفارش', true)
        .then(function (yes) {
          if (yes) mutate(function (opId) { return D.cancelOrder(state, o.id, opId); },
            'سفارش لغو شد', { operationId: 'cancel:' + o.id });
        });
    }
  }

  // ------------------------------------------------------------- customers
  function customerFormSheet(existing, onSaved) {
    var c = existing || { name: '', phone: '', address: '', note: '' };
    var sheet = openSheet('<h3>' + (existing ? 'ویرایش مشتری' : 'مشتری جدید') + '</h3>' +
      '<form id="cust-form">' +
      field('نام *', textInput('name', c.name, 'required')) +
      field('شماره تماس', textInput('phone', c.phone, 'inputmode="tel"')) +
      field('آدرس', textInput('address', c.address)) +
      field('درصد تخفیف همیشگی این مشتری (۰ = ندارد)', numInput('discountPercent', c.discountPercent || 0)) +
      field('توضیحات', textInput('note', c.note)) +
      '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
      '<button type="submit" class="btn primary">ذخیره</button></div></form>');
    sheet.querySelector('[data-close]').onclick = closeSheet;
    var intentId = D.uuid();
    sheet.querySelector('#cust-form').onsubmit = function (e) {
      e.preventDefault();
      var v = formValues(e.target);
      var saved = null;
      mutate(function (opId) {
        var res = existing
          ? D.updateCustomer(state, existing.id, v, opId)
          : D.addCustomer(state, v, opId);
        saved = res.customer;
        return res;
      }, 'مشتری ذخیره شد', { operationId: intentId }).then(function (r) {
        if (r) { closeSheet(); if (onSaved && saved) onSaved(saved); else render(); }
      });
    };
  }

  function paymentSheet(customer, order) {
    var balance = D.customerBalance(state, customer.id);
    var sheet = openSheet('<h3>ثبت پرداخت — ' + esc(customer.name) + '</h3>' +
      '<p class="muted">مانده حساب فعلی: <strong>' + money(balance) + '</strong></p>' +
      '<form id="pay-form">' +
      field('مبلغ پرداخت (' + esc(state.settings.currencyLabel) + ')', moneyInput('amount', '', 'required')) +
      field('توضیحات', textInput('note', '')) +
      '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
      '<button type="submit" class="btn primary">ثبت پرداخت</button></div></form>');
    sheet.querySelector('[data-close]').onclick = closeSheet;
    var intentId = D.uuid();
    sheet.querySelector('#pay-form').onsubmit = function (e) {
      e.preventDefault();
      var v = formValues(e.target);
      mutate(function (opId) {
        return D.recordPayment(state, {
          customerId: customer.id, orderId: order ? order.id : null,
          amount: parseNum(v.amount), note: v.note
        }, opId);
      }, 'پرداخت ثبت شد', { operationId: intentId })
        .then(function (r) { if (r) closeSheet(); });
    };
  }

  function viewCustomers() {
    var q = route.params.query || '';
    var list = state.customers.filter(D.alive).filter(function (c) {
      return !q || (c.name + ' ' + c.phone).indexOf(q) !== -1;
    });
    var html = '<h2 class="section-title">مشتریان</h2>' +
      '<div class="sticky-search"><div class="toolbar" style="margin-bottom:0">' +
      '<div class="suggest-wrap"><input class="input" id="cust-search" placeholder="جست‌وجوی مشتری…" value="' + esc(q) + '"></div>' +
      '</div></div>';
    if (!list.length) html += '<div class="empty">مشتری‌ای ثبت نشده است.</div>';
    html += list.map(function (c) {
      var bal = D.customerBalance(state, c.id);
      return '<div class="card" data-open-customer="' + esc(c.id) + '" style="cursor:pointer">' +
        '<div class="row-between"><strong>' + esc(c.name) + '</strong>' +
        (bal > 0 ? '<span class="badge warn">بدهکار: ' + money(bal) + '</span>'
          : bal < 0 ? '<span class="badge ok">بستانکار: ' + money(-bal) + '</span>'
          : '<span class="badge ok">تسویه</span>') + '</div>' +
        (c.phone ? '<div class="muted">' + esc(c.phone) + '</div>' : '') + '</div>';
    }).join('') + '<button class="fab" id="cust-add">＋ مشتری جدید</button>';
    $view.innerHTML = html;
    bindCommon();
    var search = document.getElementById('cust-search');
    search.addEventListener('input', function () {
      route.params.query = search.value;
      var pos = search.selectionStart;
      render();
      refocusSearch(document.getElementById('cust-search'), pos);
    });
    attachAutocomplete(search, function (qq) {
      return D.suggestCustomers(state, qq, 8).map(function (c) {
        var bal = D.customerBalance(state, c.id);
        return {
          title: c.name, value: c.name, customerId: c.id,
          meta: (c.phone ? c.phone + ' · ' : '') +
            (bal > 0 ? 'بدهکار: ' + money(bal) : bal < 0 ? 'بستانکار: ' + money(-bal) : 'تسویه')
        };
      });
    }, function (it) { go('customer', { id: it.customerId }); });
    document.getElementById('cust-add').onclick = function () { customerFormSheet(null); };
    $view.querySelectorAll('[data-open-customer]').forEach(function (el) {
      el.onclick = function () { go('customer', { id: el.getAttribute('data-open-customer') }); };
    });
  }

  function viewCustomer(id) {
    var c = customerById(id);
    if (!c || !D.alive(c)) { $view.innerHTML = '<div class="empty">مشتری پیدا نشد.</div>'; return; }
    var stats = D.customerStats(state, c.id);
    var payments = state.payments
      .filter(function (p) { return p.customerId === c.id && !p.deletedAt; })
      .slice().sort(function (a, b) { return a.createdAt > b.createdAt ? -1 : 1; });
    var html = '<h2 class="section-title">' + esc(c.name) + '</h2>' +
      '<div class="card"><div class="totals">' +
      (c.phone ? '<div><span>تلفن</span><span>' + esc(c.phone) + '</span></div>' : '') +
      (c.address ? '<div><span>آدرس</span><span>' + esc(c.address) + '</span></div>' : '') +
      '<div><span>تعداد خرید تکمیل‌شده</span><span>' + faNum(stats.orderCount) + '</span></div>' +
      '<div><span>مجموع خرید</span><span>' + money(stats.totalPurchases) + '</span></div>' +
      '<div><span>مجموع پرداخت</span><span>' + money(stats.totalPaid) + '</span></div>' +
      '<div class="grand"><span>مانده حساب</span><span>' +
      (stats.balance >= 0 ? money(stats.balance) + ' بدهکار' : money(-stats.balance) + ' بستانکار') +
      '</span></div></div>' +
      (c.note ? '<p>' + esc(c.note) + '</p>' : '') +
      '<div class="btn-row">' +
      '<button class="btn primary" id="cu-pay">ثبت پرداخت</button>' +
      '<button class="btn" id="cu-debt">ثبت بدهی/اصلاح مانده</button>' +
      '<button class="btn" id="cu-edit">ویرایش</button>' +
      '<button class="btn danger" id="cu-delete">حذف</button></div></div>';

    if (stats.cheques && stats.cheques.length) {
      html += '<h3 class="sub-title">چک‌های در جریان</h3>' + stats.cheques.map(function (ch) {
        return '<div class="card row-between" data-open-order="' + esc(ch.order.id) +
          '" style="cursor:pointer"><span>چک ' + esc(ch.cheque.number || '—') +
          (ch.cheque.bank ? ' · بانک ' + esc(ch.cheque.bank) : '') +
          (ch.cheque.dueDate ? ' · سررسید ' + fmtDate(ch.cheque.dueDate) : '') +
          '</span><strong>' + money(ch.remaining) + '</strong></div>';
      }).join('');
    }
    html += '<h3 class="sub-title">سفارش‌های مشتری</h3>';
    html += stats.orders.length ? stats.orders.slice().reverse().map(function (o) {
      return '<div class="card" data-open-order="' + esc(o.id) + '" style="cursor:pointer">' +
        '<div class="row-between"><span>' + fmtDateTime(o.createdAt) + '</span>' + statusBadge(o.status) + '</div>' +
        '<div class="row-between muted"><span>' + faNum(o.lines.length) + ' قلم</span>' +
        '<strong style="color:var(--text)">' + money(o.total) + '</strong></div></div>';
    }).join('') : '<div class="card empty" style="padding:20px">سفارشی ندارد.</div>';

    if (payments.length) {
      html += '<h3 class="sub-title">پرداخت‌ها و اصلاحات</h3><div class="card table-wrap">' +
        '<table class="simple"><tr><th>تاریخ</th><th>نوع</th><th>مبلغ</th><th>توضیح</th></tr>' +
        payments.map(function (p) {
          return '<tr><td>' + fmtDate(p.createdAt) + '</td><td>' +
            (p.kind === 'payment' ? 'پرداخت' : 'اصلاح مانده') + '</td><td>' +
            money(p.amount) + '</td><td>' + esc(p.note || '') + '</td></tr>';
        }).join('') + '</table></div>';
    }
    $view.innerHTML = html;
    bindCommon();
    document.getElementById('cu-pay').onclick = function () { paymentSheet(c, null); };
    document.getElementById('cu-edit').onclick = function () { customerFormSheet(c); };
    document.getElementById('cu-delete').onclick = function () {
      confirmSheet('حذف مشتری', '«' + esc(c.name) + '» حذف شود؟ سابقه سفارش‌ها حفظ می‌شود.', 'حذف', true)
        .then(function (yes) {
          if (!yes) return;
          mutate(function (opId) { return D.softDeleteCustomer(state, c.id, opId); },
            'مشتری حذف شد', { operationId: 'delete-customer:' + c.id })
            .then(function (r) { if (r) go('customers'); });
        });
    };
    document.getElementById('cu-debt').onclick = function () {
      var sheet = openSheet('<h3>ثبت بدهی / اصلاح مانده — ' + esc(c.name) + '</h3>' +
        '<p class="muted">عدد مثبت یعنی بدهی مشتری بیشتر شود؛ عدد منفی یعنی کمتر شود.</p>' +
        '<form id="debt-form">' +
        field('مبلغ اصلاح (' + esc(state.settings.currencyLabel) + ')', moneyInput('amount', '', 'required')) +
        field('دلیل', textInput('note', '', 'required placeholder="مثلاً: بدهی قبلی"')) +
        '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
        '<button type="submit" class="btn primary">ثبت</button></div></form>');
      sheet.querySelector('[data-close]').onclick = closeSheet;
      var intentId = D.uuid();
      sheet.querySelector('#debt-form').onsubmit = function (e) {
        e.preventDefault();
        var v = formValues(e.target);
        mutate(function (opId) {
          return D.recordPayment(state, {
            customerId: c.id, amount: parseNum(v.amount), kind: 'debt-adjust', note: v.note
          }, opId);
        }, 'اصلاح مانده ثبت شد', { operationId: intentId })
          .then(function (r) { if (r) closeSheet(); });
      };
    };
    $view.querySelectorAll('[data-open-order]').forEach(function (el) {
      el.onclick = function () { go('order', { id: el.getAttribute('data-open-order') }); };
    });
  }

  // ------------------------------------------------------------- purchases
  function viewPurchases() {
    var list = state.purchases.filter(D.alive).slice()
      .sort(function (a, b) { return a.createdAt > b.createdAt ? -1 : 1; });
    var html = '<h2 class="section-title">خرید و تأمین‌کنندگان</h2>';
    if (!list.length) html += '<div class="empty">خریدی ثبت نشده است.</div>';
    html += list.map(function (pu) {
      var sup = pu.supplierId ? D.findById(state.suppliers, pu.supplierId) : null;
      return '<div class="card"><div class="row-between"><strong>' +
        esc(sup ? sup.name : 'بدون تأمین‌کننده') + '</strong>' +
        '<span class="badge ' + (pu.status === 'received' ? 'ok' : 'warn') + '">' +
        (pu.status === 'received' ? 'دریافت‌شده' : 'پیش‌نویس') + '</span></div>' +
        '<div class="row-between muted"><span>' + fmtDate(pu.createdAt) +
        (pu.invoiceNo ? ' · فاکتور ' + esc(pu.invoiceNo) : '') + ' · ' + faNum(pu.lines.length) +
        ' قلم · ورود به ' + esc(pu.warehouse || 'انبار خودم') + '</span>' +
        '<strong style="color:var(--text)">' + money(pu.total) + '</strong></div>' +
        '<div class="muted">' + pu.lines.map(function (l) {
          var p = productById(l.productId);
          return esc(p ? p.name : '؟') + ' × ' + faNum(l.qty);
        }).join('، ') + '</div>' +
        (pu.status === 'draft'
          ? '<div class="btn-row"><button class="btn primary" data-receive="' + esc(pu.id) + '">تأیید ورود به انبار</button></div>'
          : '') +
        '</div>';
    }).join('') + '<button class="fab" id="pu-add">＋ ثبت خرید</button>';
    $view.innerHTML = html;
    bindCommon();
    document.getElementById('pu-add').onclick = function () { go('purchase-new'); };
    $view.querySelectorAll('[data-receive]').forEach(function (el) {
      el.onclick = function () {
        var puId = el.getAttribute('data-receive');
        mutate(function (opId) {
          return D.receivePurchase(state, puId, opId);
        }, 'کالاها وارد انبار شدند', { operationId: 'receive:' + puId });
      };
    });
  }

  function viewPurchaseForm() {
    var lines = []; // {productId, qty, unitPurchasePrice}
    function linesHtml() {
      if (!lines.length) return '<p class="muted">قلمی اضافه نشده است.</p>';
      return lines.map(function (l, i) {
        var p = productById(l.productId);
        return '<div class="row" style="padding:6px 0"><div style="flex:1"><strong>' +
          esc(p ? p.name : '؟') + '</strong><div class="muted">' + faNum(l.qty) + ' × ' +
          money(l.unitPurchasePrice) + ' = ' + money(l.qty * l.unitPurchasePrice) + '</div></div>' +
          '<button type="button" class="btn small danger" data-del-line="' + i + '">حذف</button></div>';
      }).join('');
    }
    var products = state.products.filter(D.alive);
    var suppliers = state.suppliers.filter(D.alive);
    $view.innerHTML = '<h2 class="section-title">ثبت خرید جدید</h2>' +
      '<form id="pu-form"><div class="card">' +
      '<div class="row"><select class="input" name="supplierId" style="flex:1">' +
      '<option value="">بدون تأمین‌کننده</option>' +
      suppliers.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + '</option>'; }).join('') +
      '</select><button type="button" class="btn" id="pu-new-supplier">＋ تأمین‌کننده</button></div>' +
      '<div style="margin-top:10px" class="form-grid">' +
      field('شماره فاکتور خرید', textInput('invoiceNo', '')) +
      field('انبار ورود کالا', warehouseSelect('warehouse', 'انبار خودم')) + '</div>' +
      '</div><div class="card"><h3 class="sub-title" style="margin-top:0">اقلام خرید</h3>' +
      '<div id="pu-lines">' + linesHtml() + '</div>' +
      '<div class="form-grid">' +
      field('کالا', '<select class="input" id="pu-product">' +
        products.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>'; }).join('') +
        '</select>') +
      field('تعداد', '<div class="row" style="gap:6px">' +
        numInput('qty', '', 'id="pu-qty" style="flex:1"') +
        '<span class="badge" id="pu-unit" style="padding:10px 12px">واحد</span></div>') +
      field('قیمت خرید واحد', moneyInput('price', '', 'id="pu-price"')) +
      '<div class="field"><label>&nbsp;</label><button type="button" class="btn block" id="pu-add-line">＋ افزودن قلم</button></div>' +
      '</div></div>' +
      '<div class="card"><div class="form-grid">' +
      field('تخفیف خرید', moneyInput('discount', 0)) +
      field('هزینه جانبی (حمل و…)', moneyInput('extraCost', 0)) +
      '</div>' + field('توضیحات', textInput('note', '')) +
      '<div class="btn-row"><button type="button" class="btn" id="pu-cancel">انصراف</button>' +
      '<button type="submit" class="btn" data-mode="draft">ذخیره پیش‌نویس</button>' +
      '<button type="submit" class="btn primary" data-mode="receive">ثبت و ورود به انبار</button></div>' +
      '</div></form>';
    bindCommon();

    function refreshLines() {
      document.getElementById('pu-lines').innerHTML = linesHtml();
      $view.querySelectorAll('[data-del-line]').forEach(function (el) {
        el.onclick = function () { lines.splice(Number(el.getAttribute('data-del-line')), 1); refreshLines(); };
      });
    }
    var puProdSel = document.getElementById('pu-product');
    function syncPuUnit() {
      var pr = productById(puProdSel.value);
      var lbl = document.getElementById('pu-unit');
      if (lbl) lbl.textContent = pr ? pr.unit : 'واحد';
    }
    puProdSel.onchange = syncPuUnit; syncPuUnit();
    document.getElementById('pu-add-line').onclick = function () {
      var pid = document.getElementById('pu-product').value;
      var qty = parseNum(document.getElementById('pu-qty').value);
      var price = parseNum(document.getElementById('pu-price').value);
      if (!pid) { toast('اول کالا ثبت کنید'); return; }
      if (qty <= 0) { toast('تعداد را وارد کنید'); return; }
      if (price < 0) { toast('قیمت خرید نمی‌تواند منفی باشد'); return; }
      var prod = productById(pid);
      function pushLine() {
        lines.push({ productId: pid, qty: qty, unitPurchasePrice: price });
        document.getElementById('pu-qty').value = '';
        document.getElementById('pu-price').value = '';
        refreshLines();
      }
      if (prod && D.needsPriceWarning(price, prod.salePrice)) {
        confirmSheet('قیمت خرید بیشتر از قیمت فروش است',
          '<p>قیمت خرید «' + esc(prod.name) + '» (' + money(price) +
          ') از قیمت فروش آن (' + money(prod.salePrice) + ') بیشتر است؛ مطمئن هستید؟</p>',
          'بله، اضافه کن').then(function (yes) { if (yes) pushLine(); });
        return;
      }
      pushLine();
    };
    document.getElementById('pu-new-supplier').onclick = function () {
      var sheet = openSheet('<h3>تأمین‌کننده جدید</h3><form id="sup-form">' +
        field('نام *', textInput('name', '', 'required')) +
        field('تلفن', textInput('phone', '', 'inputmode="tel"')) +
        '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
        '<button type="submit" class="btn primary">ذخیره</button></div></form>');
      sheet.querySelector('[data-close]').onclick = closeSheet;
      sheet.querySelector('#sup-form').onsubmit = function (e) {
        e.preventDefault();
        var v = formValues(e.target);
        mutate(function (opId) { return D.addSupplier(state, v, opId); },
          'تأمین‌کننده ثبت شد', { operationId: D.uuid() })
          .then(function (r) { if (r) { closeSheet(); render(); } });
      };
    };
    document.getElementById('pu-cancel').onclick = function () { go('purchases'); };
    var submitMode = 'draft';
    $view.querySelectorAll('#pu-form [type="submit"]').forEach(function (b) {
      b.onclick = function () { submitMode = b.getAttribute('data-mode'); };
    });
    var createIntentId = D.uuid();
    var receiveIntentId = D.uuid();
    document.getElementById('pu-form').onsubmit = function (e) {
      e.preventDefault();
      if (!lines.length) { toast('حداقل یک قلم به خرید اضافه کنید'); return; }
      var v = formValues(e.target);
      if (parseNum(v.discount) < 0 || parseNum(v.extraCost) < 0) {
        toast('تخفیف و هزینه جانبی نمی‌توانند منفی باشند');
        return;
      }
      var purchaseId = null;
      mutate(function (opId) {
        var res = D.createPurchase(state, {
          supplierId: v.supplierId || null, invoiceNo: v.invoiceNo,
          warehouse: v.warehouse || 'انبار خودم',
          lines: lines, discount: parseNum(v.discount),
          extraCost: parseNum(v.extraCost), note: v.note
        }, opId);
        if (res.purchase) purchaseId = res.purchase.id;
        return res;
      }, null, { operationId: createIntentId }).then(function (r) {
        if (!r) return;
        if (submitMode === 'receive' && purchaseId) {
          return mutate(function (opId) { return D.receivePurchase(state, purchaseId, opId); },
            'خرید ثبت و کالاها وارد انبار شدند', { operationId: receiveIntentId })
            .then(function () { go('purchases'); });
        }
        toast('پیش‌نویس خرید ذخیره شد');
        go('purchases');
      });
    };
  }

  // ------------------------------------------------------------- inventory
  function warehouseSummaryText(p) {
    var byLoc = D.stockFiguresByLocation(state, p.id);
    var parts = Object.keys(byLoc).map(function (loc) {
      return esc(loc) + ': ' + faNum(byLoc[loc].available);
    });
    return parts.length ? '<br>' + parts.join(' · ') : '';
  }
  function viewInventory() {
    var products = state.products.filter(D.alive);
    var html = '<h2 class="section-title">انبار و گردش موجودی</h2>' +
      (hideCost() ? '' : '<button class="btn primary block" data-go="bulk-stock" style="margin-bottom:12px">🚚 ورود و خروج گروهی انبار</button>');
    if (!hideCost()) {
      html += '<div class="card"><div class="row-between"><span>ارزش موجودی انبار</span>' +
        '<strong>' + money(D.inventoryValue(state)) + '</strong></div></div>';
    }
    var figures = D.stockFiguresAll(state);
    html += products.map(function (p) {
      var f = figures[p.id] || { physical: 0, reserved: 0, available: 0 };
      return '<div class="card"><div class="row">' + thumbHtml(p, 'thumb') +
        '<div style="flex:1"><strong>' + esc(p.name) + '</strong>' +
        '<div class="muted">فیزیکی: ' + faNum(f.physical) + ' · رزرو: ' + faNum(f.reserved) +
        ' · قابل فروش: ' + faNum(f.available) + ' ' + esc(p.unit) +
        warehouseSummaryText(p) + '</div></div>' +
        stockBadge(p, f) + '</div>' +
        '<div class="btn-row">' +
        (hideCost() ? '' : '<button class="btn small" data-adjust="' + esc(p.id) + '">ورود / اصلاح موجودی</button>') +
        '<button class="btn small" data-open-product="' + esc(p.id) + '">مشاهده کالا</button></div></div>';
    }).join('');
    var recent = state.ledger.slice(-30).reverse();
    if (recent.length) {
      html += '<h3 class="sub-title">آخرین گردش‌های انبار</h3><div class="card table-wrap">' +
        '<table class="simple"><tr><th>تاریخ</th><th>کالا</th><th>عملیات</th><th>انبار</th><th>تغییر</th><th>دلیل</th></tr>' +
        recent.map(function (e) {
          var p = productById(e.productId);
          var delta = e.physicalDelta !== 0 ? e.physicalDelta : e.reservedDelta;
          return '<tr><td>' + fmtDate(e.createdAt) + '</td><td>' + esc(p ? p.name : '؟') +
            '</td><td>' + ledgerKindFa(e.kind) + '</td><td>' + esc(e.location || 'انبار خودم') +
            '</td><td>' + (delta > 0 ? '+' : '') + faNum(delta) + '</td><td>' + esc(e.reason || '') + '</td></tr>';
        }).join('') + '</table></div>';
    }
    $view.innerHTML = html;
    bindCommon();
    $view.querySelectorAll('[data-adjust]').forEach(function (el) {
      el.onclick = function () { stockAdjustSheet(productById(el.getAttribute('data-adjust'))); };
    });
  }

  // ---------------------------------------------------------- bulk stock
  var bulkState = { warehouse: 'انبار خودم', mode: 'in', reason: '', query: '', qty: {}, shown: 60 };
  function viewBulkStock() {
    if (hideCost()) return sellerBlocked();
    var products = D.searchProducts(state, { query: bulkState.query, activeOnly: true });
    var whFigures = D.stockFiguresAll(state, bulkState.warehouse);
    var totalFigures = D.stockFiguresAll(state);
    var shown = products.slice(0, bulkState.shown);
    var filled = Object.keys(bulkState.qty).filter(function (id) {
      return parseNum(bulkState.qty[id]) > 0;
    }).length;
    var html = '<h2 class="view-title">ورود و خروج گروهی انبار</h2>' +
      '<div class="card">' +
      field('انبار', warehouseSelect('warehouse', bulkState.warehouse, 'id="bulk-warehouse"')) +
      field('نوع عملیات',
        '<select class="input" id="bulk-mode">' +
        opt('in', 'ورود به انبار', bulkState.mode) +
        opt('out', 'خروج از انبار', bulkState.mode) + '</select>') +
      field('دلیل', textInput('reason', bulkState.reason,
        'id="bulk-reason" placeholder="مثلاً: بار تریلی"')) +
      '<div class="suggest-wrap"><input class="input" id="bulk-search" placeholder="جست‌وجوی کالا (نام، کد، برند)…" value="' +
      esc(bulkState.query) + '"></div>' +
      '<p class="muted">فقط ردیف‌هایی که تعدادشان را وارد کنید ثبت می‌شوند. تعداد واردشده با جست‌وجو پاک نمی‌شود.</p></div>' +
      shown.map(function (p) {
        var wf = whFigures[p.id] || { available: 0, physical: 0 };
        var tf = totalFigures[p.id] || { available: 0 };
        return '<div class="card row-between">' +
          '<div class="row" style="gap:10px;flex:1">' + thumbHtml(p, 'thumb') +
          '<div><strong>' + esc(p.name) + '</strong>' +
          '<p class="muted">' + esc(bulkState.warehouse) + ': ' + faNum(wf.available) +
          ' · کل: ' + faNum(tf.available) + ' ' + esc(p.unit) + '</p></div></div>' +
          '<div class="row" style="gap:6px;flex-shrink:0">' +
          '<input class="input" inputmode="numeric" dir="ltr" style="width:90px;text-align:left" ' +
          'data-bulk-qty="' + p.id + '" placeholder="تعداد" value="' +
          esc(bulkState.qty[p.id] || '') + '">' +
          '<span class="badge">' + esc(p.unit) + '</span></div></div>';
      }).join('') +
      (products.length > bulkState.shown
        ? '<button class="btn" id="bulk-more">نمایش بیشتر (' +
          faNum(products.length - bulkState.shown) + ' کالای دیگر)</button>' : '') +
      '<div style="height:76px"></div>' +
      '<div class="cart-bar"><div class="row-between">' +
      '<span>' + faNum(filled) + ' ردیف آماده ثبت</span>' +
      '<button class="btn primary" id="bulk-submit">ثبت همه</button></div></div>';
    $view.innerHTML = html;
    bindCommon();
    document.getElementById('bulk-warehouse').onchange = function (e) {
      bulkState.warehouse = e.target.value; render();
    };
    document.getElementById('bulk-mode').onchange = function (e) {
      bulkState.mode = e.target.value;
    };
    document.getElementById('bulk-reason').oninput = function (e) {
      bulkState.reason = e.target.value;
    };
    var searchTimer;
    document.getElementById('bulk-search').oninput = function (e) {
      var val = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(function () {
        bulkState.query = val; bulkState.shown = 60; render();
        var el = document.getElementById('bulk-search');
        if (el) refocusSearch(el, el.value.length);
      }, 250);
    };
    attachAutocomplete(document.getElementById('bulk-search'),
      productSuggestions(true), function (it) {
        bulkState.query = it.value; bulkState.shown = 60; render();
        var el = document.getElementById('bulk-search');
        if (el) refocusSearch(el, el.value.length);
      });
    $view.querySelectorAll('[data-bulk-qty]').forEach(function (inp) {
      inp.oninput = function () {
        bulkState.qty[inp.getAttribute('data-bulk-qty')] = inp.value;
      };
    });
    var more = document.getElementById('bulk-more');
    if (more) more.onclick = function () { bulkState.shown += 60; render(); };
    document.getElementById('bulk-submit').onclick = function () {
      var lines = Object.keys(bulkState.qty)
        .filter(function (id) { return parseNum(bulkState.qty[id]) > 0; })
        .map(function (id) { return { productId: id, qty: parseNum(bulkState.qty[id]) }; });
      if (!lines.length) { toast('برای دست‌کم یک کالا تعداد وارد کنید'); return; }
      mutate(function (opId) {
        return D.bulkAdjustStock(state, {
          location: bulkState.warehouse, direction: bulkState.mode,
          reason: bulkState.reason || (bulkState.mode === 'in' ? 'ورود گروهی' : 'خروج گروهی'),
          lines: lines
        }, opId);
      }, null, { operationId: D.uuid() }).then(function (r) {
        if (!r) return;
        var summary = r.applied.map(function (a) {
          var p = productById(a.productId);
          return '<div class="row-between"><span>' + esc(p ? p.name : '') + '</span><strong>' +
            (a.delta > 0 ? '+' : '') + faNum(a.delta) + ' ' + esc(p ? p.unit : '') +
            ' ← موجودی این انبار: ' + faNum(a.figures.available) + '</strong></div>';
        }).join('');
        bulkState.qty = {};
        var sheet = openSheet('<h3>ثبت شد ✅ — ' + esc(r.location) + '</h3>' + summary +
          '<div class="btn-row"><button class="btn primary" data-close>تأیید</button></div>');
        sheet.querySelector('[data-close]').onclick = function () { closeSheet(); render(); };
      });
    };
  }

  function saveCategoryImage(name, file, kind) {
    var reader = new FileReader();
    reader.onload = function () {
      var img = new Image();
      img.onload = function () {
        var max = 480;
        var scale = Math.min(1, max / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        var store = kind === 'brands' ? 'brandImages' : 'categoryImages';
        if (!state[store]) state[store] = {};
        state[store][name] = canvas.toDataURL('image/png');
        persist().then(function (ok) {
          if (ok) { toast('عکس دسته‌بندی ذخیره شد'); render(); }
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  // ------------------------------------------------------------ lists mgmt
  function viewLists() {
    if (hideCost()) return sellerBlocked();
    D.ensureLists(state);
    var html = '<h2 class="view-title">مدیریت فهرست‌ها</h2>';
    Object.keys(D.LIST_LABELS).forEach(function (kind) {
      html += '<div class="card"><h3 style="margin-bottom:10px">' + D.LIST_LABELS[kind] + '</h3>' +
        state.lists[kind].map(function (v) {
          var used = D.listUsageCount(state, kind, v);
          return '<div class="row-between" style="padding:6px 0;border-bottom:1px solid var(--border)">' +
            '<span style="flex:1">' + esc(v) + (used ? ' <span class="muted">(در ' + faNum(used) + ' مورد استفاده شده)</span>' : '') +
            '</span><span class="row" style="gap:6px;flex:none">' +
            (kind === 'categories' || kind === 'brands'
              ? '<img alt="" src="' + (kind === 'brands' ? brandImageSrc(v) : categoryImageSrc(v)) +
                '" style="width:44px;height:32px;object-fit:contain">' +
                '<label class="btn small" style="cursor:pointer">🖼 عکس<input type="file" accept="image/*" ' +
                (kind === 'brands' ? 'data-brand-image="' : 'data-cat-image="') +
                esc(v) + '" style="display:none"></label>'
              : '') +
            '<button class="btn small" data-list-rename="' + kind +
            '" data-value="' + esc(v) + '">ویرایش</button>' +
            '<button class="btn small danger" data-list-remove="' + kind +
            '" data-value="' + esc(v) + '">حذف</button></span></div>';
        }).join('') +
        '<form data-list-form="' + kind + '" class="row" style="margin-top:10px;gap:6px">' +
        '<input class="input" name="value" placeholder="' + D.LIST_LABELS[kind] + ' جدید…" style="flex:1">' +
        (kind === 'categories' || kind === 'brands'
          ? '<label class="btn" style="cursor:pointer">🖼 عکس بدون پس‌زمینه<input type="file" accept="image/*" name="catimage" style="display:none"></label>'
          : '') +
        '<button type="submit" class="btn primary">＋ افزودن</button></form></div>';
    });
    $view.innerHTML = html;
    bindCommon();
    $view.querySelectorAll('[data-list-form]').forEach(function (form) {
      form.onsubmit = function (e) {
        e.preventDefault();
        var kind = form.getAttribute('data-list-form');
        var value = formValues(form).value;
        var fileInput = form.querySelector('input[name="catimage"]');
        var file = fileInput && fileInput.files && fileInput.files[0];
        mutate(function (opId) { return D.addListItem(state, kind, value, opId); },
          'به فهرست اضافه شد', { operationId: D.uuid() }).then(function (r) {
          if (r && (kind === 'categories' || kind === 'brands') && file && value && value.trim()) {
            saveCategoryImage(value.trim(), file, kind);
          }
        });
      };
    });
    $view.querySelectorAll('[data-list-rename]').forEach(function (btn) {
      btn.onclick = function () {
        var kind = btn.getAttribute('data-list-rename');
        var oldValue = btn.getAttribute('data-value');
        var sheet = openSheet('<h3>ویرایش ' + D.LIST_LABELS[kind] + '</h3>' +
          '<form id="list-rename-form">' +
          field('نام جدید', textInput('value', oldValue, 'required')) +
          '<p class="muted">نام جدید روی همه کالاهایی که از «' + esc(oldValue) +
          '» استفاده می‌کنند اعمال می‌شود' +
          (kind === 'locations' ? ' و گردش انبار و سفارش‌های این انبار هم به‌روز می‌شوند' : '') + '.</p>' +
          '<div class="btn-row"><button type="button" class="btn" data-close>انصراف</button>' +
          '<button type="submit" class="btn primary">ذخیره نام جدید</button></div></form>');
        sheet.querySelector('[data-close]').onclick = closeSheet;
        sheet.querySelector('#list-rename-form').onsubmit = function (e) {
          e.preventDefault();
          var newValue = formValues(e.target).value;
          mutate(function (opId) {
            return D.renameListItem(state, kind, oldValue, newValue, opId);
          }, 'نام به‌روز شد', { operationId: D.uuid() }).then(function (r) {
            if (!r) return;
            closeSheet();
            if (kind === 'locations') {
              if (cart && cart.warehouse === oldValue) cart.warehouse = r.value;
              if (bulkState.warehouse === oldValue) bulkState.warehouse = r.value;
            }
          });
        };
      };
    });
    $view.querySelectorAll('[data-brand-image]').forEach(function (input) {
      input.addEventListener('change', function () {
        if (input.files && input.files[0]) {
          saveCategoryImage(input.getAttribute('data-brand-image'), input.files[0], 'brands');
        }
      });
    });
    $view.querySelectorAll('[data-cat-image]').forEach(function (input) {
      input.onchange = function () {
        if (input.files && input.files[0]) {
          saveCategoryImage(input.getAttribute('data-cat-image'), input.files[0]);
        }
      };
    });
    $view.querySelectorAll('[data-list-remove]').forEach(function (btn) {
      btn.onclick = function () {
        var kind = btn.getAttribute('data-list-remove');
        var value = btn.getAttribute('data-value');
        mutate(function (opId) { return D.removeListItem(state, kind, value, opId); },
          'از فهرست حذف شد', { operationId: D.uuid() });
      };
    });
  }

  // --------------------------------------------------------------- samples
  // Placeholder tile for a sample product. NEVER rejects: canvas/toBlob
  // failures (seen on some Android WebViews) fall back to an SVG blob, and
  // if even that fails, resolve null so seeding continues without a photo.
  function sampleTileBlob(name, color) {
    function svgFallback() {
      try {
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640">' +
          '<rect width="640" height="640" fill="' + color + '"/>' +
          '<text x="320" y="300" font-family="Tahoma,sans-serif" font-size="56" ' +
          'font-weight="bold" fill="#ffffff" text-anchor="middle">' + esc(name) + '</text>' +
          '<text x="320" y="390" font-family="Tahoma,sans-serif" font-size="36" ' +
          'fill="#ffffff" text-anchor="middle">کالای نمونه</text></svg>';
        return new Blob([svg], { type: 'image/svg+xml' });
      } catch (e) { return null; }
    }
    return new Promise(function (resolve) {
      try {
        var canvas = document.createElement('canvas');
        canvas.width = 640; canvas.height = 640;
        var ctx = canvas.getContext('2d');
        if (!ctx || typeof canvas.toBlob !== 'function') { resolve(svgFallback()); return; }
        ctx.fillStyle = color; ctx.fillRect(0, 0, 640, 640);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 64px Vazirmatn, Tahoma, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(name, 320, 300, 560);
        ctx.font = '36px Vazirmatn, Tahoma, sans-serif';
        ctx.fillText('کالای نمونه', 320, 390);
        canvas.toBlob(function (b) { resolve(b || svgFallback()); }, 'image/jpeg', 0.85);
      } catch (e) {
        if (window.console) console.warn('sample tile canvas failed, using SVG', e);
        resolve(svgFallback());
      }
    });
  }
  // Real product photo shipped with the app (samples/p01.jpg … p20.jpg, in
  // D.SAMPLE_PRODUCTS order). NEVER rejects: resolves null when the file is
  // missing, offline and uncached, or not an image, so callers fall back.
  function bundledSampleBlob(i) {
    var nn = (i + 1 < 10 ? '0' : '') + (i + 1);
    try {
      if (typeof fetch !== 'function') return Promise.resolve(null);
      return fetch('samples/p' + nn + '.jpg').then(function (resp) {
        if (!resp || !resp.ok) return null;
        return resp.blob().then(function (b) {
          if (!b || !b.size) return null;
          if (b.type && !/^image\//.test(b.type)) return null;
          return b.type ? b : new Blob([b], { type: 'image/jpeg' });
        });
      }).catch(function (e) {
        if (window.console) console.warn('bundled sample photo unavailable', nn, e);
        return null;
      });
    } catch (e) { return Promise.resolve(null); }
  }
  // Index of a sample product in D.SAMPLE_PRODUCTS (by its SAMPLE-n sku, else
  // by its seeded name), or -1.
  function sampleIndexOf(p) {
    var m = /^SAMPLE-(\d+)$/.exec(String(p.sku || '').trim());
    if (m) {
      var k = Number(m[1]) - 1;
      if (k >= 0 && k < D.SAMPLE_PRODUCTS.length) return k;
    }
    for (var i = 0; i < D.SAMPLE_PRODUCTS.length; i++) {
      if (p.name === D.SAMPLE_PRODUCTS[i].name + ' (نمونه)') return i;
    }
    return -1;
  }
  // Swap the generated placeholder tiles of existing sample products for the
  // bundled photos. Only products flagged isSample are touched; photos the
  // user added to a sample product themselves (records saved with a
  // productId by the product form) are kept after the bundled photo.
  function refreshSamplePhotosFlow() {
    if (hideCost()) { toast('در حالت فروشنده در دسترس نیست'); return; }
    var targets = state.products.filter(function (p) {
      return D.alive(p) && p.isSample && sampleIndexOf(p) >= 0;
    });
    if (!targets.length) { toast('کالای نمونه‌ای وجود ندارد'); return; }
    setBusy(true);
    var plan = []; // {productId, newId, removeIds, keepIds}
    var chain = Promise.resolve();
    targets.forEach(function (p) {
      chain = chain.then(function () {
        return bundledSampleBlob(sampleIndexOf(p)).then(function (blob) {
          if (!blob) return null;
          var rec = {
            id: D.uuid(), productId: p.id, sampleBundled: true,
            blob: blob, thumbBlob: blob, createdAt: new Date().toISOString()
          };
          var removeIds = [], keepIds = [];
          (p.imageIds || []).forEach(function (id) {
            var im = images[id];
            var r = im && im.record;
            // Placeholder = seeded tile (no productId), an earlier bundled
            // photo, or a dangling id whose image no longer exists.
            if (!r || r.productId == null || r.sampleBundled) removeIds.push(id);
            else keepIds.push(id);
          });
          return window.AppDB.putImage(rec).then(function () {
            registerImage(rec);
            plan.push({ productId: p.id, newId: rec.id, removeIds: removeIds, keepIds: keepIds });
          });
        }).catch(function (e) {
          if (window.console) console.warn('sample photo refresh skipped for', p.name, e);
          return null;
        });
      });
    });
    chain.then(function () {
      setBusy(false);
      if (!plan.length) { toast('عکس‌های نمونه در دسترس نیست؛ یک بار با اینترنت باز کنید'); return null; }
      var done = 0;
      return mutate(function (opId) {
        plan.forEach(function (it) {
          try {
            var ids = [it.newId].concat(it.keepIds);
            D.updateProduct(state, it.productId, { imageIds: ids, mainImageId: it.newId }, opId);
            done++;
          } catch (e) {
            it.failed = true;
            if (window.console) console.warn('sample photo update failed', it.productId, e);
          }
        });
        return { updated: done };
      }, null, { operationId: D.uuid() }).then(function (r) {
        if (!r) {
          // Not saved: drop the new records, keep the old photos.
          plan.forEach(function (it) {
            delete images[it.newId];
            window.AppDB.deleteImage(it.newId).catch(function () {});
          });
          return null;
        }
        plan.forEach(function (it) {
          var dropIds = it.failed ? [it.newId] : it.removeIds;
          dropIds.forEach(function (id) {
            if (images[id]) {
              try { URL.revokeObjectURL(images[id].url); URL.revokeObjectURL(images[id].thumbUrl); } catch (e) { /* ignore */ }
              delete images[id];
            }
            window.AppDB.deleteImage(id).catch(function () {});
          });
        });
        toast('عکس ' + faNum(done) + ' کالای نمونه به‌روزرسانی شد ✅');
        render();
        return r;
      });
    }).catch(function (e) {
      setBusy(false);
      if (window.console) console.error('refreshSamplePhotosFlow failed', e);
      toast('به‌روزرسانی عکس‌ها ناموفق بود' + (e && e.message ? ': ' + e.message : ''));
    });
  }
  function addSamplesFlow() {
    if (hideCost()) { toast('در حالت فروشنده در دسترس نیست'); return; }
    if (D.hasSamples(state)) { toast('کالاهای نمونه قبلاً اضافه شده‌اند'); return; }
    var colors = ['#2e7d32', '#1565c0', '#6a1b9a', '#ad1457', '#ef6c00',
      '#00838f', '#4527a0', '#c62828', '#558b2f', '#5d4037'];
    var imageIdsByIndex = {};
    var chain = Promise.resolve();
    D.SAMPLE_PRODUCTS.forEach(function (sp, i) {
      // Each product's photo is best-effort: any failure (tile generation,
      // IndexedDB blob write, object URL) is logged and seeding continues
      // for that product without a photo. Seeding itself must not fail
      // because of placeholder images.
      chain = chain.then(function () {
        var bundled = false;
        return bundledSampleBlob(i).then(function (photo) {
          if (photo) { bundled = true; return photo; }
          return sampleTileBlob(sp.name, colors[i % colors.length]);
        }).then(function (blob) {
          if (!blob) return null;
          var rec = {
            id: D.uuid(), productId: null,
            blob: blob, thumbBlob: blob, createdAt: new Date().toISOString()
          };
          if (bundled) rec.sampleBundled = true;
          return window.AppDB.putImage(rec).then(function () {
            registerImage(rec);
            imageIdsByIndex[i] = [rec.id];
          });
        }).catch(function (e) {
          if (window.console) console.warn('sample image skipped for', sp.name, e);
          return null;
        });
      });
    });
    chain.then(function () {
      return mutate(function (opId) {
        return D.seedSamples(state, { imageIdsByIndex: imageIdsByIndex }, opId);
      }, '۲۰ کالای نمونه با موجودی هر دو انبار اضافه شد ✅', { operationId: D.uuid() });
    }).catch(function (e) {
      if (window.console) console.error('addSamplesFlow failed', e);
      toast('افزودن نمونه‌ها ناموفق بود' + (e && e.message ? ': ' + e.message : ''));
    });
  }
  function deleteSamplesFlow() {
    if (!D.hasSamples(state)) { toast('کالای نمونه‌ای وجود ندارد'); return; }
    if (!confirm('هر ۲۰ کالای نمونه حذف شوند؟ کالاهای واقعی دست نمی‌خورند.')) return;
    mutate(function (opId) { return D.deleteSamples(state, opId); },
      'کالاهای نمونه حذف شدند', { operationId: D.uuid() });
  }

  // --------------------------------------------------------------- reports
  function csvEscape(v) {
    var s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function downloadCsv(filename, rows) {
    var text = '﻿' + rows.map(function (r) { return r.map(csvEscape).join(','); }).join('\r\n');
    download(filename, new Blob([text], { type: 'text/csv;charset=utf-8' }));
  }

  function viewReports() {
    var range = route.params.range || 'month';
    var from = null;
    if (range === 'today') from = todayStartIso();
    if (range === 'week') from = new Date(Date.now() - 7 * 864e5).toISOString();
    if (range === 'month') from = jalaliMonthStartIso();
    if (range === 'year') from = new Date(Date.now() - 365 * 864e5).toISOString();
    var s = D.salesSummary(state, from);
    var best = D.bestSellers(state, 10);
    var low = D.lowStockProducts(state);
    var debtors = D.debtors(state);

    var html = '<h2 class="section-title">گزارش‌ها</h2>' +
      '<div class="toolbar"><select class="input grow" id="rep-range">' +
      opt('today', 'امروز', range) + opt('week', '۷ روز اخیر', range) +
      opt('month', 'این ماه (شمسی)', range) + opt('year', 'یک سال اخیر', range) +
      opt('all', 'همه زمان‌ها', range) + '</select></div>' +
      '<div class="stat-grid">' +
      statCard('تعداد فروش', faNum(s.orderCount), 'orders') +
      statCard('مجموع فروش', money(s.total), 'orders') +
      (hideCost() ? '' : statCard('سود ناخالص', money(s.grossProfit), 'reports')) +
      (hideCost() ? '' : statCard('ارزش موجودی انبار', money(D.inventoryValue(state)), 'inventory')) +
      (hideCost() ? '' : statCard('مطالبات پرداخت‌نشده', money(D.unpaidTotal(state)), 'customers')) +
      statCard('کالاهای کم‌موجود/ناموجود', faNum(low.length), 'catalog-low') +
      '</div>';

    html += '<h3 class="sub-title">پرفروش‌ترین کالاها</h3>';
    html += best.length ? '<div class="card table-wrap"><table class="simple">' +
      '<tr><th>کالا</th><th>تعداد فروش</th><th>مبلغ فروش</th></tr>' +
      best.map(function (b) {
        var p = productById(b.productId);
        return '<tr><td>' + esc(p ? p.name : 'کالای حذف‌شده') + '</td><td>' +
          faNum(b.qty) + '</td><td>' + money(b.revenue) + '</td></tr>';
      }).join('') + '</table></div>'
      : '<div class="card empty" style="padding:20px">هنوز فروشی ثبت نشده است.</div>';

    if (!hideCost()) {
      var pendingCheques = state.orders.filter(function (o) {
        return o.status === 'completed' && o.paymentType === 'cheque' && o.cheque &&
          D.orderRemaining(state, o) > 0;
      });
      if (pendingCheques.length) {
        html += '<h3 class="sub-title">چک‌های در جریان</h3>' + pendingCheques.map(function (o) {
          var c = o.customerId ? customerById(o.customerId) : null;
          return '<div class="card row-between"><span>' + esc(c ? c.name : '—') +
            ' · چک ' + esc(o.cheque.number || '—') +
            (o.cheque.bank ? ' · بانک ' + esc(o.cheque.bank) : '') +
            (o.cheque.dueDate ? ' · سررسید ' + fmtDate(o.cheque.dueDate) : '') +
            '</span><strong>' + money(D.orderRemaining(state, o)) + '</strong></div>';
        }).join('');
      }
      html += '<h3 class="sub-title">مشتریان بدهکار</h3>';
      html += debtors.length ? debtors.map(function (d) {
        return '<div class="card row-between" data-open-customer="' + esc(d.customer.id) + '" style="cursor:pointer">' +
          '<strong>' + esc(d.customer.name) + '</strong><span class="badge warn">' + money(d.balance) + '</span></div>';
      }).join('') : '<div class="card empty" style="padding:20px">بدهکاری وجود ندارد. 🎉</div>';

      html += '<h3 class="sub-title">خروجی اکسل (CSV)</h3><div class="card"><div class="btn-row">' +
        '<button class="btn" id="csv-products">کالاها</button>' +
        '<button class="btn" id="csv-orders">سفارش‌ها</button>' +
        '<button class="btn" id="csv-customers">مشتریان</button></div></div>';
    }

    $view.innerHTML = html;
    bindCommon();
    document.getElementById('rep-range').onchange = function (e) {
      route.params.range = e.target.value; render();
    };
    $view.querySelectorAll('[data-open-customer]').forEach(function (el) {
      el.onclick = function () { go('customer', { id: el.getAttribute('data-open-customer') }); };
    });
    if (hideCost()) return;
    document.getElementById('csv-products').onclick = function () {
      var rows = [['نام', 'کد', 'بارکد', 'دسته', 'برند', 'واحد', 'قیمت فروش',
        'قیمت مصرف‌کننده', 'بسته‌بندی', 'قیمت فروش واحد اصلی', 'تخفیف', hideCost() ? '' : 'قیمت خرید', 'موجودی فیزیکی', 'قابل فروش']];
      var figures = D.stockFiguresAll(state);
      state.products.filter(D.alive).forEach(function (p) {
        var f = figures[p.id] || { physical: 0, available: 0 };
        rows.push([p.name, p.sku, p.barcode, p.category, p.brand, p.unit, p.salePrice,
          p.retailPrice == null ? '' : p.retailPrice, D.packLabel(p),
          D.packInfo(p).hasPack ? D.sellPriceInfo(p, 'pack', null, state).listPrice : '',
          D.discountInfo(p) ? D.discountInfo(p).label + ' ' + D.discountInfo(p).percent + '٪' : '',
          hideCost() ? '' : p.purchasePrice, f.physical, f.available]);
      });
      downloadCsv('products.csv', rows);
    };
    document.getElementById('csv-orders').onclick = function () {
      var rows = [['تاریخ ثبت', 'تاریخ تحویل', 'مشتری', 'وضعیت', 'انبار', 'نوع پرداخت',
        'مبلغ نهایی', 'تخفیف', 'هزینه اضافی', 'جمع قیمت مصرف‌کننده', 'مانده']];
      state.orders.filter(D.alive).forEach(function (o) {
        var c = o.customerId ? customerById(o.customerId) : null;
        var rt = D.retailTotals(o.lines);
        rows.push([fmtDate(o.orderDate || o.createdAt),
          o.deliveryDate ? fmtDate(o.deliveryDate) : '',
          c ? c.name : 'حضوری', STATUS_FA[o.status] || o.status,
          o.warehouse || 'انبار خودم', PAYMENT_FA[o.paymentType] || 'نسیه',
          o.total, o.lineDiscounts + o.orderDiscount, o.extraCost,
          rt.computable ? rt.retailTotal : '',
          Math.max(0, D.orderRemaining(state, o))]);
      });
      downloadCsv('orders.csv', rows);
    };
    document.getElementById('csv-customers').onclick = function () {
      var rows = [['نام', 'تلفن', 'آدرس', 'مجموع خرید', 'مجموع پرداخت', 'مانده حساب']];
      state.customers.filter(D.alive).forEach(function (c) {
        var st = D.customerStats(state, c.id);
        rows.push([c.name, c.phone, c.address, st.totalPurchases, st.totalPaid, st.balance]);
      });
      downloadCsv('customers.csv', rows);
    };
  }

  // ------------------------------------------------------- settings/backup
  function buildBackupObject() {
    var records = Object.keys(images).map(function (id) { return images[id].record; });
    return Promise.all(records.map(function (rec) {
      return Promise.all([blobToBase64(rec.blob), blobToBase64(rec.thumbBlob || rec.blob)])
        .then(function (b64) {
          return {
            id: rec.id, productId: rec.productId, mime: rec.blob.type || 'image/jpeg',
            dataBase64: b64[0], thumbBase64: b64[1], createdAt: rec.createdAt
          };
        });
    })).then(function (imageData) {
      var backup = D.exportData(state, imageData);
      // Upgrade integrity check to SHA-256 (old FNV backups still restore).
      return sha256Hex(JSON.stringify(backup.data)).then(function (hex) {
        backup.manifest.checksum = hex;
        backup.manifest.checksumAlgo = 'sha256';
        return backup;
      }).catch(function () { return backup; }); // keep FNV if subtle unavailable
    });
  }
  function downloadBackup(prefix) {
    return buildBackupObject().then(function (backup) {
      var stamp = new Date().toISOString().slice(0, 10);
      download((prefix || 'backup') + '-' + stamp + '.json',
        new Blob([JSON.stringify(backup)], { type: 'application/json' }));
      return backup;
    });
  }

  function viewSettings() {
    var s = state.settings;

    // Seller mode: settings, backup and PIN are locked. Only exiting seller
    // mode (with the admin PIN when set) and theme are available.
    if (s.sellerMode) {
      $view.innerHTML = '<h2 class="section-title">تنظیمات و پشتیبان‌گیری</h2>' +
        '<div class="card"><h3 class="sub-title" style="margin-top:0">🔒 حالت فروشنده فعال است</h3>' +
        '<p class="muted">قیمت خرید، سود، خریدها، گزارش بدهی، خروجی اطلاعات و پشتیبان‌گیری ' +
        'در این حالت در دسترس نیست و تنظیمات قفل است.</p>' +
        '<div class="btn-row"><button class="btn primary" id="exit-seller">خروج از حالت فروشنده</button></div></div>' +
        '<div class="card"><h3 class="sub-title" style="margin-top:0">ظاهر</h3>' +
        switchRow('حالت تاریک', 'set-theme', s.theme === 'dark') + '</div>';
      bindCommon();
      document.getElementById('exit-seller').onclick = function () {
        verifyAdminPin('برای خروج از حالت فروشنده رمز مدیر را وارد کنید').then(function (ok) {
          if (!ok) return;
          saveSettings(function (st) { st.sellerMode = false; }, 'حالت فروشنده خاموش شد');
        });
      };
      document.getElementById('set-theme').onchange = function (e) {
        var theme = e.target.checked ? 'dark' : 'light';
        saveSettings(function (st) { st.theme = theme; }).then(applyTheme);
      };
      return;
    }

    var html = '<h2 class="section-title">تنظیمات و پشتیبان‌گیری</h2>' +
      '<div class="card"><h3 class="sub-title" style="margin-top:0">مشخصات کسب‌وکار</h3>' +
      field('نام کسب‌وکار', textInput('businessName', s.businessName, 'id="set-business"')) +
      field('واحد پول', textInput('currencyLabel', s.currencyLabel, 'id="set-currency"')) +
      '<div class="btn-row"><button class="btn primary" id="set-save">ذخیره</button></div></div>' +

      '<div class="card"><h3 class="sub-title" style="margin-top:0">پیش‌فرض‌های افزودن کالا</h3>' +
      '<p class="muted">این مقدارها هنگام افزودن کالای جدید از قبل پر شده‌اند و قابل تغییرند.</p>' +
      field('دسته‌بندی پیش‌فرض', listSelect('categories', 'pdCategory', (s.productDefaults || {}).category || '')) +
      field('برند پیش‌فرض', listSelect('brands', 'pdBrand', (s.productDefaults || {}).brand || '')) +
      field('محل نگهداری پیش‌فرض', listSelect('locations', 'pdLocation', (s.productDefaults || {}).location || '')) +
      field('واحد پیش‌فرض', listSelect('units', 'pdUnit', (s.productDefaults || {}).unit || 'عدد')) +
      field('موجودی فعلی پیش‌فرض', numInput('pdInitialStock', (s.productDefaults || {}).initialStock || 0)) +
      field('حداقل موجودی پیش‌فرض', numInput('pdMinStock', (s.productDefaults || {}).minStock || 0)) +
      '<div class="btn-row"><button class="btn primary" id="set-defaults-save">ذخیره پیش‌فرض‌ها</button></div></div>' +

      '<div class="card"><h3 class="sub-title" style="margin-top:0">رفتار برنامه</h3>' +
      switchRow('حالت فروشنده (پنهان‌کردن قیمت خرید و سود)', 'set-seller', s.sellerMode) +
      switchRow('اجازه فروش با موجودی منفی', 'set-negative', s.allowNegativeStock) +
      switchRow('حالت تاریک', 'set-theme', s.theme === 'dark') +
      '<p class="muted">حالت فروشنده روی همین گوشی یک بازدارنده است، نه امنیت کامل؛ ' +
      'برای محافظت بهتر، رمز مدیر بگذارید تا خروج از این حالت بدون رمز ممکن نباشد.</p>' +
      field(s.sellerPinHash ? 'تغییر رمز مدیر (۴ تا ۸ رقم)' : 'رمز مدیر برای حالت فروشنده (۴ تا ۸ رقم)',
        '<input class="input" id="set-pin" type="password" inputmode="numeric" autocomplete="off" ' +
        'placeholder="' + (s.sellerPinHash ? 'رمز جدید را وارد کنید' : 'مثلاً ۱۲۳۴') + '">') +
      '<div class="btn-row"><button class="btn" id="set-pin-save">' +
      (s.sellerPinHash ? 'تغییر رمز' : 'ثبت رمز') + '</button>' +
      (s.sellerPinHash ? '<button class="btn danger" id="set-pin-remove">حذف رمز</button>' : '') +
      '</div></div>' +

      '<div class="card"><h3 class="sub-title" style="margin-top:0">پشتیبان‌گیری و بازیابی</h3>' +
      '<p class="muted">آخرین پشتیبان: ' +
      (s.lastBackupAt ? fmtDateTime(s.lastBackupAt) : 'هرگز') +
      '<br>فایل پشتیبان شامل همه کالاها، عکس‌ها، مشتریان، سفارش‌ها، خریدها، گردش انبار ' +
      'و <strong>قیمت‌های خرید و سود</strong> است؛ آن را مثل سند مالی محرمانه نگه دارید ' +
      'و برای افراد نامطمئن نفرستید.</p>' +
      '<div class="btn-row"><button class="btn primary" id="bk-export">⬇ تهیه فایل پشتیبان</button></div>' +
      '<div class="btn-row"><label class="btn" style="flex:1">⬆ بازیابی از فایل پشتیبان' +
      '<input type="file" id="bk-import" accept="application/json,.json" hidden></label></div>' +
      '</div>' +

      (deferredInstallPrompt
        ? '<div class="card"><h3 class="sub-title" style="margin-top:0">نصب برنامه</h3>' +
          '<p class="muted">برنامه را روی صفحه اصلی گوشی نصب کنید تا بدون اینترنت مثل برنامه‌های معمولی باز شود.</p>' +
          '<div class="btn-row"><button class="btn primary" id="btn-install">نصب روی گوشی</button></div></div>'
        : '') +

      (hideCost() ? '' :
      '<div class="card"><h3 class="sub-title" style="margin-top:0">کالاهای نمونه</h3>' +
      '<p class="muted">۲۰ کالای نمونه با برندها و دسته‌بندی‌های مختلف (۱۰ تای آن‌ها تخفیف‌دار) و موجودی در «انبار خودم» و «انبار شریک» برای آزمایش.</p>' +
      '<div class="btn-row"><button class="btn" id="set-samples-add">افزودن ۲۰ کالای نمونه</button>' +
      '<button class="btn" id="set-samples-photos">به‌روزرسانی عکس کالاهای نمونه</button>' +
      '<button class="btn danger" id="set-samples-del">حذف کالاهای نمونه</button></div></div>') +
      '<div class="card"><h3 class="sub-title" style="margin-top:0">درباره برنامه</h3>' +
      '<p class="muted">کاتالوگ تصویری، انبار و فروش — نسخه ۱٫۳ (آفلاین).<br>' +
      'همه اطلاعات روی همین گوشی ذخیره می‌شود و بدون اینترنت کار می‌کند.</p></div>';

    $view.innerHTML = html;
    bindCommon();

    var sAdd = document.getElementById('set-samples-add');
    if (sAdd) sAdd.onclick = addSamplesFlow;
    var sDel = document.getElementById('set-samples-del');
    if (sDel) sDel.onclick = deleteSamplesFlow;
    var sPhotos = document.getElementById('set-samples-photos');
    if (sPhotos) sPhotos.onclick = refreshSamplePhotosFlow;
    document.getElementById('set-save').onclick = function () {
      var businessName = document.getElementById('set-business').value.trim();
      var currencyLabel = document.getElementById('set-currency').value.trim() || 'تومان';
      saveSettings(function (st) {
        st.businessName = businessName;
        st.currencyLabel = currencyLabel;
      }, 'تنظیمات ذخیره شد');
    };
    bindListQuickAdd($view);
    document.getElementById('set-defaults-save').onclick = function () {
      function val(name) {
        var el = $view.querySelector('[name="' + name + '"]');
        return el ? el.value : '';
      }
      saveSettings(function (st) {
        st.productDefaults = {
          category: val('pdCategory'), brand: val('pdBrand'),
          location: val('pdLocation'), unit: val('pdUnit') || 'عدد',
          initialStock: parseNum(val('pdInitialStock')),
          minStock: parseNum(val('pdMinStock'))
        };
      }, 'پیش‌فرض‌های افزودن کالا ذخیره شد');
    };
    document.getElementById('set-seller').onchange = function (e) {
      if (!e.target.checked) { render(); return; }
      if (!state.settings.sellerPinHash) {
        toast('رمز مدیر ثبت نشده است؛ فروشنده می‌تواند خودش از این حالت خارج شود');
      }
      saveSettings(function (st) { st.sellerMode = true; }, 'حالت فروشنده روشن شد');
    };
    document.getElementById('set-negative').onchange = function (e) {
      var allow = e.target.checked;
      saveSettings(function (st) { st.allowNegativeStock = allow; },
        allow ? 'فروش با موجودی منفی مجاز شد' : 'فروش با موجودی منفی ممنوع شد');
    };
    document.getElementById('set-theme').onchange = function (e) {
      var theme = e.target.checked ? 'dark' : 'light';
      saveSettings(function (st) { st.theme = theme; }).then(applyTheme);
    };
    document.getElementById('set-pin-save').onclick = function () {
      var pin = document.getElementById('set-pin').value.trim()
        .replace(/[۰-۹]/g, function (d) { return '۰۱۲۳۴۵۶۷۸۹'.indexOf(d); });
      if (!/^[0-9]{4,8}$/.test(pin)) { toast('رمز باید ۴ تا ۸ رقم باشد'); return; }
      verifyAdminPin('برای تغییر رمز، رمز فعلی را وارد کنید').then(function (ok) {
        if (!ok) return;
        var salt = D.uuid();
        return hashPin(pin, salt).then(function (h) {
          return saveSettings(function (st) {
            st.sellerPinHash = h;
            st.sellerPinSalt = salt;
          }, 'رمز مدیر ثبت شد');
        });
      }).catch(function (e) { toast(e.message); });
    };
    var pinRemove = document.getElementById('set-pin-remove');
    if (pinRemove) pinRemove.onclick = function () {
      verifyAdminPin('برای حذف رمز، رمز فعلی را وارد کنید').then(function (ok) {
        if (!ok) return;
        saveSettings(function (st) {
          st.sellerPinHash = null;
          st.sellerPinSalt = null;
        }, 'رمز مدیر حذف شد');
      });
    };
    document.getElementById('bk-export').onclick = function () {
      setBusy(true);
      downloadBackup('backup').then(function () {
        return saveSettings(function (st) {
          st.lastBackupAt = new Date().toISOString();
        }, 'فایل پشتیبان ساخته شد');
      }).catch(function (e) {
        setBusy(false);
        toast('خطا در پشتیبان‌گیری: ' + e.message);
      });
    };
    document.getElementById('bk-import').addEventListener('change', function (e) {
      var file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      file.text().then(function (text) {
        var obj;
        try { obj = JSON.parse(text); }
        catch (err) { toast('فایل پشتیبان خوانا نیست'); return; }
        var hashPromise = (obj.manifest && obj.manifest.checksumAlgo === 'sha256')
          ? sha256Hex(JSON.stringify(obj.data)).catch(function () { return null; })
          : Promise.resolve(null);
        return hashPromise.then(function (hex) {
          var validated;
          try { validated = D.validateImport(obj, hex); }
          catch (err) { toast(err.message); return; }
          var counts = validated.manifest.counts || {};
          confirmSheet('بازیابی پشتیبان',
            '<p>فایل پشتیبان مربوط به ' + fmtDateTime(validated.manifest.exportedAt) + ' است و شامل:</p>' +
            '<ul><li>' + faNum(counts.products) + ' کالا و ' + faNum(counts.images) + ' عکس</li>' +
            '<li>' + faNum(counts.customers) + ' مشتری</li>' +
            '<li>' + faNum(counts.orders) + ' سفارش و ' + faNum(counts.purchases) + ' خرید</li></ul>' +
            '<p>اطلاعات فعلی با این فایل جایگزین می‌شود. قبل از جایگزینی، از اطلاعات فعلی یک فایل پشتیبان ایمنی دانلود می‌شود.</p>',
            'بازیابی کن', true).then(function (yes) {
            if (!yes) return;
            // Safety snapshot of current data first, then atomic replace.
            downloadBackup('before-restore').then(function () {
              var restored = D.stateFromImport(validated, hex);
              var records = restored.images.map(function (im) {
                return {
                  id: im.id, productId: im.productId,
                  blob: base64ToBlob(im.dataBase64, im.mime),
                  thumbBlob: base64ToBlob(im.thumbBase64, im.mime),
                  createdAt: im.createdAt
                };
              });
              return window.AppDB.replaceAll(restored.state, records, loadedRevision)
                .then(function (newRevision) {
                  state = normalizeLoadedState(restored.state);
                  loadedRevision = newRevision;
                  broadcastSaved();
                  Object.keys(images).forEach(function (id) {
                    URL.revokeObjectURL(images[id].url);
                    URL.revokeObjectURL(images[id].thumbUrl);
                  });
                  images = {};
                  records.forEach(registerImage);
                  applyTheme();
                  toast('بازیابی با موفقیت انجام شد ✅');
                  go('dashboard');
                });
            }).catch(function (err) {
              if (err && err.code === 'STALE_STATE') {
                reloadFromDisk(true).then(function () {
                  toast('اطلاعات در پنجره دیگری تغییر کرده بود؛ بازیابی انجام نشد. دوباره تلاش کنید');
                });
              } else {
                toast('خطا در بازیابی: ' + err.message);
              }
            });
          });
        });
      });
    });
    var installBtn = document.getElementById('btn-install');
    if (installBtn) installBtn.onclick = function () {
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.then(function () { deferredInstallPrompt = null; render(); });
    };
  }
  function switchRow(label, id, checked) {
    return '<div class="switch-row"><span>' + esc(label) + '</span>' +
      '<label class="switch"><input type="checkbox" id="' + id + '"' +
      (checked ? ' checked' : '') + '><span class="track"></span></label></div>';
  }

  // ------------------------------------------------------------------ more
  function viewMore() {
    var items = adminMode ? [
      ['admin', '🔐', 'داشبورد مدیریت'],
      ['catalog', '📦', 'کالاها'],
      ['product-new', '➕', 'افزودن کالا'],
      ['discounts', '🔥', 'تخفیف‌ها و خبرها'],
      ['orders', '🧾', 'درخواست‌ها و فاکتورها'],
      ['lists', '🗂', 'دسته‌بندی و برند'],
      ['settings', '⚙️', 'تنظیمات و پشتیبان‌گیری']
    ] : [
      ['storefront', '🛍', 'کاتالوگ مشتری'],
      ['categories', '▦', 'دسته‌بندی‌ها'],
      ['cart', '🛒', 'سبد خرید'],
      ['orders', '🧾', 'سفارش‌های من']
    ];
    $view.innerHTML = '<h2 class="section-title">بیشتر</h2><div class="menu-list">' +
      items.map(function (it) {
        return '<button class="menu-item" data-go="' + it[0] + '">' +
          '<span class="mi-icon">' + it[1] + '</span><span>' + it[2] + '</span></button>';
      }).join('') + '</div>';
    bindCommon();
  }


  // ---------------------------------------------------------- admin shell
  // Masoud's dashboard lives in a completely separate section: its own dark
  // login page, dark chrome and its own bottom menu, so it never looks like
  // the customer shop. Entering requires the admin PIN when one is set.
  function enterAdmin() {
    adminMode = true;
    if (state.settings.sellerMode) {
      saveSettings(function (st) { st.sellerMode = false; }, null).then(function () { go('admin'); });
    } else {
      go('admin');
    }
  }
  function exitAdmin() {
    adminMode = false;
    go('storefront');
  }
  function viewAdminLogin() {
    var hasPin = !!state.settings.sellerPinHash;
    $view.innerHTML =
      '<div class="admin-login">' +
      '<div class="admin-login-card">' +
      '<div class="admin-login-icon">🔐</div>' +
      '<h1 class="admin-login-title">پنل مدیریت مسعود</h1>' +
      '<p class="admin-login-sub">این بخش مخصوص مدیر فروشگاه است؛<br>افزودن کالا، قیمت‌ها، انبار و سفارش‌ها اینجاست.</p>' +
      '<form id="admin-login-form">' +
      (hasPin
        ? '<input class="input admin-pin" name="pin" type="password" inputmode="numeric" autocomplete="off" placeholder="رمز مدیر را وارد کنید">'
        : '<p class="admin-login-note">هنوز رمزی برای مدیر تعیین نشده است.<br>بعد از ورود، از «تنظیمات» می‌توانید رمز بگذارید.</p>') +
      '<button class="btn admin-enter" type="submit">ورود به پنل مدیریت</button>' +
      '</form>' +
      '<button class="admin-back" id="admin-back" type="button">← برگشت به فروشگاه</button>' +
      '</div></div>';
    document.getElementById('admin-back').onclick = function () { go('storefront'); };
    document.getElementById('admin-login-form').onsubmit = function (e) {
      e.preventDefault();
      if (!hasPin) { enterAdmin(); return; }
      var pin = formValues(e.target).pin;
      hashPin(pin, state.settings.sellerPinSalt).then(function (h) {
        if (h === state.settings.sellerPinHash) enterAdmin();
        else toast('رمز اشتباه است');
      });
    };
  }
  function viewAdmin() {
    var products = state.products.filter(D.alive);
    var openOrders = state.orders.filter(function (o) {
      return D.alive(o) && (o.status === 'draft' || o.status === 'confirmed');
    }).length;
    var customers = (state.campaigns || []).filter(function (c) { return c && c.active !== false; }).length;
    function tile(icon, label, target) {
      return '<button class="admin-tile" data-go="' + target + '">' +
        '<span class="admin-tile-icon">' + icon + '</span><span>' + label + '</span></button>';
    }
    $view.innerHTML =
      '<div class="admin-home">' +
      '<h2 class="admin-home-title">سلام مسعود 👋</h2>' +
      '<p class="admin-home-sub">از اینجا کالاها و فروشگاه را مدیریت کنید.</p>' +
      '<button class="btn admin-add" data-go="product-new">＋ افزودن کالای جدید</button>' +
      '<div class="admin-stats">' +
      '<div class="admin-stat"><div class="admin-stat-num">' + faNum(products.length) + '</div><div>کالا</div></div>' +
      '<div class="admin-stat"><div class="admin-stat-num">' + faNum(openOrders) + '</div><div>سفارش باز</div></div>' +
      '<div class="admin-stat"><div class="admin-stat-num">' + faNum(customers) + '</div><div>تخفیف فعال</div></div>' +
      '</div>' +
      '<div class="admin-grid">' +
      tile('📦', 'کالاها', 'catalog') +
      tile('🔥', 'تخفیف‌ها و خبرها', 'discounts') +
      tile('🧾', 'درخواست‌ها و فاکتورها', 'orders') +
      tile('🗂', 'دسته‌بندی و برند', 'lists') +
      tile('⚙️', 'تنظیمات', 'settings') +
      tile('🛍', 'مشاهده فروشگاه', 'storefront') +
      '</div>' +
      '<button class="btn admin-exit" id="admin-exit">خروج از مدیریت و برگشت به فروشگاه</button>' +
      '</div>';
    bindCommon();
    document.getElementById('admin-exit').onclick = exitAdmin;
  }

  function viewDiscounts() {
    D.ensureLists(state);
    var brands = state.lists.brands;
    var camps = state.campaigns || [];
    function scopeLabel(c) {
      if (c.scope === 'brand') return 'برند: ' + esc(c.brand || '');
      if (c.scope === 'category') return 'دسته‌بندی: ' + esc(c.category || '');
      return 'همه کالاها';
    }
    function dateLabel(c) {
      if (!c.start && !c.end) return 'بدون تاریخ پایان';
      return 'از ' + esc(jalaliLabel(c.start) || '—') + ' تا ' + esc(jalaliLabel(c.end) || '—');
    }
    var typeLabels = { special: '⭐ پیشنهاد ویژه', day: '🔥 تخفیف روز', friday: '🕌 تخفیف جمعه' };
    var productDiscounts = state.products.filter(function (p) {
      return D.alive(p) && D.discountInfo(p);
    });
    $view.innerHTML =
      '<h2 class="section-title">🔥 تخفیف‌ها و خبرها</h2>' +
      '<p class="muted">تخفیف روی همه کالاها یا یک برند خاص، برای روزهای خاص یا بدون تاریخ پایان. مشتری قیمت قبلی را با خط قرمز و درصد تخفیف را با رنگ سبز می‌بیند. تخفیف تک‌کالا از داخل ویرایش همان کالا تعیین می‌شود.</p>' +
      '<div class="card"><h3 class="sub-title" style="margin-top:0">تخفیف جدید</h3>' +
      '<form id="camp-form">' +
      field('عنوان خبر (مثلاً: جشنواره فروش)', '<input class="input" name="title" placeholder="تخفیف ویژه">') +
      field('روی چه چیزی؟', '<select class="input" name="scope" id="camp-scope">' +
        '<option value="all">همه کالاها</option><option value="brand">یک برند خاص</option>' +
        '<option value="category">یک دسته‌بندی خاص</option></select>') +
      '<div id="camp-brand-wrap" class="hidden">' +
      field('برند', '<select class="input" name="brand">' +
        brands.map(function (b) { return '<option>' + esc(b) + '</option>'; }).join('') + '</select>') +
      '</div>' +
      '<div id="camp-cat-wrap" class="hidden">' +
      field('دسته‌بندی', '<select class="input" name="category">' +
        D.categories(state).map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') +
        '</select>') +
      '</div>' +
      field('درصد تخفیف', numInput('percent', 10)) +
      field('از تاریخ (اختیاری)', dateInput('start', '')) +
      field('تا تاریخ (اختیاری)', dateInput('end', '')) +
      '<button class="btn primary" type="submit" style="width:100%">ثبت تخفیف</button>' +
      '</form></div>' +
      '<h3 class="sub-title">تخفیف‌های ثبت‌شده</h3>' +
      (camps.length ? camps.map(function (c, i) {
        return '<div class="card row-between"><div><strong>' + esc(c.title || 'تخفیف') + '</strong>' +
          ' <span class="discount-pct">' + faNum(c.percent) + '٪</span>' +
          '<div class="muted">' + scopeLabel(c) + ' · ' + dateLabel(c) +
          (c.active === false ? ' · غیرفعال' : ' · فعال') + '</div></div>' +
          '<div class="btn-row"><button class="btn small" data-camp-toggle="' + i + '">' +
          (c.active === false ? 'فعال کن' : 'غیرفعال کن') + '</button>' +
          '<button class="btn small danger" data-camp-del="' + i + '">حذف</button></div></div>';
      }).join('') : '<div class="empty">هنوز تخفیفی ثبت نشده است.</div>') +
      '<h3 class="sub-title">تخفیف مشتری خاص</h3>' +
      '<p class="muted">برای هر مشتری یک درصد تخفیف همیشگی تعیین کنید؛ هنگام ثبت سفارش آن مشتری، تخفیف خودکار روی مجموع فاکتور اعمال می‌شود.</p>' +
      (state.customers.filter(function (c) { return D.alive(c); }).length
        ? state.customers.filter(function (c) { return D.alive(c); }).map(function (c) {
            return '<div class="card row-between"><div><strong>' + esc(c.name) + '</strong>' +
              (c.discountPercent ? ' <span class="discount-pct">▼ ' + faNum(c.discountPercent) + '٪</span>' : '') +
              '<div class="muted">' + esc(c.phone || '') + '</div></div>' +
              '<div class="btn-row"><input class="input" type="number" min="0" max="90" ' +
              'style="width:76px" data-cust-disc="' + esc(c.id) + '" value="' + (c.discountPercent || 0) + '">' +
              '<button class="btn small primary" data-cust-disc-save="' + esc(c.id) + '">ذخیره</button></div></div>';
          }).join('')
        : '<div class="empty">هنوز مشتری‌ای ثبت نشده است؛ مشتری را از صفحه سفارش یا مشتریان اضافه کنید.</div>') +
      '<h3 class="sub-title">تخفیف‌های تک‌کالا (' + faNum(productDiscounts.length) + ' کالا)</h3>' +
      (productDiscounts.length ? productDiscounts.map(function (p) {
        var d = D.discountInfo(p);
        return '<div class="card row-between"><div><strong>' + esc(p.name) + '</strong>' +
          ' <span class="discount-pct">▼ ' + faNum(d.percent) + '٪</span>' +
          '<div class="muted">' + (typeLabels[d.type] || 'تخفیف') + ' · ' +
          (p.oldPrice ? '<s class="old-price">' + money(p.oldPrice) + '</s> ← ' : '') +
          money(p.salePrice) +
          (p.discountStart || p.discountEnd
            ? ' · از ' + esc(jalaliLabel(p.discountStart) || '—') +
              ' تا ' + esc(jalaliLabel(p.discountEnd) || '—')
            : ' · بدون تاریخ پایان') +
          '</div></div>' +
          '<button class="btn small" data-edit-product="' + esc(p.id) + '">✏️ ویرایش</button></div>';
      }).join('') : '<div class="empty">هیچ کالایی تخفیف تک‌کالا ندارد.</div>');
    $view.querySelectorAll('[data-edit-product]').forEach(function (el) {
      el.onclick = function () { go('product-edit', { id: el.getAttribute('data-edit-product') }); };
    });
    $view.querySelectorAll('[data-cust-disc-save]').forEach(function (btn) {
      btn.onclick = function () {
        var id = btn.getAttribute('data-cust-disc-save');
        var input = $view.querySelector('[data-cust-disc="' + id + '"]');
        var pct = Math.min(90, Math.max(0, Math.round(parseNum(input.value))));
        mutate(function (opId) {
          return D.updateCustomer(state, id, { discountPercent: pct }, opId);
        }, 'تخفیف مشتری ذخیره شد').then(function (r) { if (r) render(); });
      };
    });
    bindDateInputs($view);
    var scopeSel = document.getElementById('camp-scope');
    scopeSel.onchange = function () {
      document.getElementById('camp-brand-wrap').classList.toggle('hidden', scopeSel.value !== 'brand');
      document.getElementById('camp-cat-wrap').classList.toggle('hidden', scopeSel.value !== 'category');
    };
    document.getElementById('camp-form').onsubmit = function (e) {
      e.preventDefault();
      var v = formValues(e.target);
      var percent = Math.round(parseNum(v.percent));
      if (!(percent > 0 && percent <= 90)) { toast('درصد تخفیف باید بین ۱ تا ۹۰ باشد'); return; }
      if (!Array.isArray(state.campaigns)) state.campaigns = [];
      state.campaigns.push({
        id: 'camp-' + Date.now(), title: String(v.title || '').trim() || 'تخفیف ویژه',
        scope: (v.scope === 'brand' || v.scope === 'category') ? v.scope : 'all',
        brand: v.scope === 'brand' ? String(v.brand || '') : '',
        category: v.scope === 'category' ? String(v.category || '') : '',
        percent: percent, start: v.start || null, end: v.end || null, active: true
      });
      persist().then(function (ok) { if (ok) { toast('تخفیف ثبت شد ✅'); render(); } });
    };
    $view.querySelectorAll('[data-camp-toggle]').forEach(function (btn) {
      btn.onclick = function () {
        var c = state.campaigns[+btn.getAttribute('data-camp-toggle')];
        c.active = c.active === false ? true : false;
        persist().then(function (ok) { if (ok) render(); });
      };
    });
    $view.querySelectorAll('[data-camp-del]').forEach(function (btn) {
      btn.onclick = function () {
        state.campaigns.splice(+btn.getAttribute('data-camp-del'), 1);
        persist().then(function (ok) { if (ok) { toast('تخفیف حذف شد'); render(); } });
      };
    });
  }
  var CUSTOMER_NAV =
    '<button data-nav="storefront" class="navbtn"><span class="navicon">⌂</span><span>خانه</span></button>' +
    '<button data-nav="categories" class="navbtn"><span class="navicon">▦</span><span>دسته‌بندی</span></button>' +
    '<button data-nav="cart" class="navbtn"><span class="navicon">🛒</span><span>سبد</span><span class="nav-badge hidden" id="nav-badge-cart"></span></button>' +
    '<button data-nav="orders" class="navbtn"><span class="navicon">🧾</span><span>سفارش‌ها</span><span class="nav-badge hidden" id="nav-badge-orders"></span></button>' +
    '<button data-nav="more" class="navbtn"><span class="navicon">☰</span><span>بیشتر</span></button>';
  var ADMIN_NAV =
    '<button data-nav="admin" class="navbtn"><span class="navicon">▦</span><span>داشبورد</span></button>' +
    '<button data-nav="catalog" class="navbtn"><span class="navicon">📦</span><span>کالاها</span></button>' +
    '<button data-nav="product-new" class="navbtn"><span class="navicon">＋</span><span>افزودن کالا</span></button>' +
    '<button data-nav="orders" class="navbtn"><span class="navicon">🧾</span><span>سفارش‌ها</span><span class="nav-badge hidden" id="nav-badge-orders"></span></button>' +
    '<button data-nav="more" class="navbtn"><span class="navicon">☰</span><span>بیشتر</span></button>';
  function renderChrome() {
    var inAdmin = adminMode || route.name === 'admin-login';
    document.body.classList.toggle('admin-mode', inAdmin);
    var mode = inAdmin ? 'admin' : 'customer';
    if (mode !== lastNavMode) {
      lastNavMode = mode;
      var nav = document.getElementById('bottomnav');
      nav.innerHTML = inAdmin ? ADMIN_NAV : CUSTOMER_NAV;
      nav.querySelectorAll('.navbtn').forEach(function (b) {
        b.onclick = function () { go(b.getAttribute('data-nav')); };
      });
    }
    var actions = document.getElementById('appbar-actions');
    if (adminMode) {
      actions.innerHTML = '<button class="appbar-admin-btn" id="appbar-exit">خروج از مدیریت</button>';
      document.getElementById('appbar-exit').onclick = exitAdmin;
    } else if (route.name === 'admin-login') {
      actions.innerHTML = '';
    } else {
      actions.innerHTML = '<button class="appbar-admin-btn" id="appbar-admin">🔐 مدیریت</button>';
      document.getElementById('appbar-admin').onclick = function () { go('admin-login'); };
    }
  }

  // ------------------------------------------------------------ navigation
  function bindCommon() {
    bindDateInputs($view);
    $view.querySelectorAll('[data-go]').forEach(function (el) {
      el.onclick = function () {
        var target = el.getAttribute('data-go');
        if (target === 'catalog-in') { catalogUi.stockStatus = 'in'; go('catalog'); }
        else if (target === 'catalog-out') { catalogUi.stockStatus = 'out'; go('catalog'); }
        else if (target === 'catalog-low') { catalogUi.stockStatus = 'low'; go('catalog'); }
        else go(target);
      };
    });
    $view.querySelectorAll('[data-open-product]').forEach(function (el) {
      el.onclick = function () { go('product', { id: el.getAttribute('data-open-product') }); };
    });
  }

  var NAV_FOR_ROUTE = {
    admin: 'admin', 'admin-login': 'admin',
    dashboard: 'dashboard', storefront: 'storefront', catalog: 'storefront', product: 'storefront',
    'product-new': 'catalog', 'product-edit': 'catalog',
    'new-order': 'new-order', orders: 'orders', order: 'orders',
    more: 'more', categories: 'categories', cart: 'cart', customers: 'more', customer: 'more', purchases: 'more',
    'purchase-new': 'more', inventory: 'more', reports: 'more', settings: 'more',
    'bulk-stock': 'more', lists: 'more'
  };

  // Accounting removed (2026-12-12): catalog + cart + invoice requests only.
  var ACCOUNTING_ROUTES = {
    dashboard: true, customers: true, customer: true, purchases: true,
    'purchase-new': true, inventory: true, 'bulk-stock': true, reports: true
  };
  var SELLER_BLOCKED_ROUTES = {
    purchases: true, 'purchase-new': true,
    'product-new': true, 'product-edit': true,
    'bulk-stock': true, lists: true
  };
  function render() {
    if (!state) return;
    if (ACCOUNTING_ROUTES[route.name]) {
      route = { name: adminMode ? 'admin' : 'storefront', params: {} };
    }
    if (hideCost() && SELLER_BLOCKED_ROUTES[route.name]) {
      route = { name: 'dashboard', params: {} };
      toast('این بخش در حالت فروشنده در دسترس نیست');
    }
    renderChrome();
    document.getElementById('appbar-title').textContent =
      (adminMode || route.name === 'admin-login')
        ? '🔐 پنل مدیریت مسعود'
        : (state.settings.businessName || 'کاتالوگ و انبار');
    var activeNav = NAV_FOR_ROUTE[route.name] || 'dashboard';
    document.querySelectorAll('#bottomnav .navbtn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-nav') === activeNav);
    });
    var cartCount = 0;
    if (cart && cart.lines) {
      Object.keys(cart.lines).forEach(function (k) { cartCount += cart.lines[k].qty || 0; });
    }
    Object.keys(storeCart).forEach(function (k) { cartCount += storeCart[k].qty || 0; });
    var openOrders = state.orders.filter(function (o) {
      return D.alive(o) && (o.status === 'draft' || o.status === 'confirmed');
    }).length;
    [['nav-badge-cart', cartCount], ['nav-badge-orders', openOrders]].forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (!el) return;
      el.textContent = faNum(pair[1]);
      el.classList.toggle('hidden', !pair[1]);
    });
    switch (route.name) {
      case 'admin-login': viewAdminLogin(); break;
      case 'admin': viewAdmin(); break;
      case 'discounts': viewDiscounts(); break;
      case 'dashboard': viewDashboard(); break;
      case 'storefront': viewStorefront(); break;
      case 'catalog': viewCatalog(); break;
      case 'product': viewProduct(route.params.id); break;
      case 'product-new': viewProductForm(null); break;
      case 'product-edit': viewProductForm(route.params.id); break;
      case 'new-order': viewNewOrder(); break;
      case 'orders': viewOrders(); break;
      case 'order': viewOrder(route.params.id); break;
      case 'customers': viewCustomers(); break;
      case 'customer': viewCustomer(route.params.id); break;
      case 'purchases': viewPurchases(); break;
      case 'purchase-new': viewPurchaseForm(); break;
      case 'inventory': viewInventory(); break;
      case 'bulk-stock': viewBulkStock(); break;
      case 'lists': viewLists(); break;
      case 'reports': viewReports(); break;
      case 'settings': viewSettings(); break;
      case 'more': viewMore(); break;
      case 'categories': viewCategories(); break;
      case 'cart': viewCart(); break;
      default: viewDashboard();
    }
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.settings.theme || 'light');
  }

  // ------------------------------------------------------------------ init
  document.querySelectorAll('#bottomnav .navbtn').forEach(function (b) {
    b.onclick = function () { go(b.getAttribute('data-nav')); };
  });
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (route.name === 'settings') render();
  });

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').catch(function () { /* offline shell optional */ });
  }
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(function () { /* best effort */ });
  }

  // Fill defaults for state saved by older versions; never crash on load.
  function normalizeLoadedState(loaded) {
    var fresh = D.createState();
    var merged = Object.assign(fresh, loaded || {});
    merged.settings = Object.assign(fresh.settings, (loaded && loaded.settings) || {});
    if (typeof merged.revision !== 'number') merged.revision = 0;
    return D.migrateState(merged);
  }

  setupCrossTabSync();
  Promise.all([window.AppDB.loadState(), window.AppDB.getAllImages()])
    .then(function (results) {
      state = normalizeLoadedState(results[0]);
      loadedRevision = state.revision || 0;
      (results[1] || []).forEach(registerImage);
      applyTheme();
      render();
      // First open with an empty catalog: put the 20 sample products in
      // once (10 of them discounted) so the shop is not empty. The flag
      // in settings stops them coming back after they are deleted, and
      // a catalog that already has products is never touched.
      var hasAliveProduct = (state.products || []).some(function (pr) { return !pr.deletedAt; });
      if (!hasAliveProduct && !(state.settings && state.settings.sampleSeedV2) && !hideCost()) {
        addSamplesFlow();
      }
    })
    .catch(function (e) {
      $view.innerHTML = '<div class="empty">خطا در بازکردن دیتابیس گوشی: ' +
        esc(e && e.message ? e.message : e) +
        '<br>لطفاً برنامه را با مرورگر کروم باز کنید.</div>';
    });
})();
