// EcoMate COD popup — storefront form for cash-on-delivery orders.
// The app server is the authority: it re-validates the phone/address/
// district-thana pair, runs the live EcoMate guard, prices variants via
// the Admin API and creates the Shopify draft order (paymentPending).
// Prices shown here are display-only and are never sent as totals.
(function () {
  'use strict';

  var FIELD_RANK = { disabled: 0, optional: 1, required: 2 };
  var ERROR_TEXT = {
    name_required: 'Please enter your name.',
    invalid_phone: 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).',
    address_required: 'Please enter your full address.',
    district_required: 'Please select your district.',
    district_unknown: 'Please select a valid district.',
    thana_required: 'Please select your thana.',
    thana_not_in_district: 'This thana does not belong to the selected district.',
    items_required: 'Your cart is empty.',
    item_invalid: 'One item is unavailable. Please refresh and try again.',
    too_many_items: 'Too many items for one COD order.',
  };

  function asciiDigits(s) {
    return String(s || '')
      .replace(/[০-৯]/g, function (d) { return String(d.charCodeAt(0) - 0x09e6); })
      .replace(/[٠-٩]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); });
  }
  function normalizeBdPhone(raw) {
    var s = asciiDigits(raw).replace(/[\s\-()]/g, '');
    if (s.charAt(0) === '+') s = s.slice(1);
    s = s.replace(/\D/g, '');
    if (s.indexOf('00880') === 0) s = '0' + s.slice(5);
    else if (s.indexOf('880') === 0) s = '0' + s.slice(3);
    return /^01[3-9]\d{8}$/.test(s) ? '+88' + s : null;
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'cod-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function attribution() {
    var out = {};
    try { out = JSON.parse(localStorage.getItem('ecomate_attribution') || '{}'); } catch (e) {}
    var m = document.cookie.match(/(?:^|; )_fbp=([^;]*)/);
    if (m) out.fbp = decodeURIComponent(m[1]);
    m = document.cookie.match(/(?:^|; )_fbc=([^;]*)/);
    if (m) out.fbc = decodeURIComponent(m[1]);
    return out;
  }
  function stricter(a, b) {
    return (FIELD_RANK[b] || 0) > (FIELD_RANK[a] || 0) ? b : a;
  }

  function init(root) {
    var appServerUrl = (root.dataset.appServerUrl || '').replace(/\/+$/, '');
    var shop = root.dataset.shop;
    if (!appServerUrl || !shop) { root.hidden = true; return; }

    var openBtn = root.querySelector('.ecomate-cod-open');
    var nativeBtn = root.querySelector('.ecomate-cod-native');
    var overlay = root.querySelector('.ecomate-cod-overlay');
    var form = root.querySelector('.ecomate-cod-form');
    var summary = root.querySelector('.ecomate-cod-summary');
    var formError = root.querySelector('.ecomate-cod-form-error');
    var success = root.querySelector('.ecomate-cod-success');
    var districtWrap = root.querySelector('.ecomate-cod-district-wrap');
    var thanaWrap = root.querySelector('.ecomate-cod-thana-wrap');
    var upsellWrap = root.querySelector('.ecomate-cod-upsell');
    var state = {
      mode: root.dataset.modeSetting || 'both',
      districtMode: root.dataset.districtMode || 'optional',
      thanaMode: root.dataset.thanaMode || 'optional',
      upsellVariantId: root.dataset.upsellEnabled === 'true' ? root.dataset.upsellVariantId : '',
      upsellLabel: root.dataset.upsellLabel || 'Add this item to my order',
      districts: null,
      idempotencyKey: uuid(),
      attempted: false,
      leadSentFor: '',
      submitting: false,
      liveCartItems: null,
    };

    function field(name) { return form.elements[name]; }
    function fieldValue(name) {
      var el = field(name);
      return el ? String(el.value || '').trim() : '';
    }

    function baseItems() {
      var variantEl = root.querySelector('.ecomate-cod-variant');
      if (variantEl) {
        var opt = variantEl.options ? variantEl.options[variantEl.selectedIndex] : variantEl;
        var qtyEl = root.querySelector('.ecomate-cod-qty');
        return [{
          variantId: variantEl.value,
          quantity: Math.min(Math.max(parseInt(qtyEl && qtyEl.value, 10) || 1, 1), 99),
          title: (opt && opt.dataset && opt.dataset.title) || '',
          priceCents: Number((opt && opt.dataset && opt.dataset.price) || 0),
        }];
      }
      if (state.liveCartItems) return state.liveCartItems;
      var cartEl = root.querySelector('.ecomate-cod-cart-items');
      try {
        return JSON.parse(cartEl ? cartEl.textContent : '[]').map(function (i) {
          return {
            variantId: String(i.variantId), quantity: i.quantity,
            title: i.title, priceCents: Number(i.price || 0),
          };
        });
      } catch (e) { return []; }
    }
    function items() {
      var list = baseItems();
      var upsell = field('upsell');
      if (state.upsellVariantId && upsell && upsell.checked) {
        var found = list.filter(function (i) { return String(i.variantId) === String(state.upsellVariantId); })[0];
        if (found) found.quantity += 1;
        else list.push({ variantId: state.upsellVariantId, quantity: 1, title: state.upsellLabel, priceCents: 0 });
      }
      return list;
    }
    function renderSummary() {
      var list = items();
      if (!list.length) { summary.textContent = 'Your cart is empty.'; return; }
      var totalCents = list.reduce(function (a, i) { return a + i.priceCents * i.quantity; }, 0);
      summary.innerHTML = '';
      list.forEach(function (i) {
        var row = document.createElement('div');
        row.textContent = i.title + ' × ' + i.quantity;
        summary.appendChild(row);
      });
      var total = document.createElement('div');
      total.className = 'ecomate-cod-summary-total';
      total.textContent = 'Subtotal: ' + (totalCents / 100).toFixed(2) + ' ' + (root.dataset.currency || '')
        + ' (final total confirmed on your order)';
      summary.appendChild(total);
    }

    function applyMode() {
      openBtn.hidden = state.mode === 'native';
      nativeBtn.hidden = state.mode === 'cod_popup';
    }
    function applyFieldModes() {
      [['district', districtWrap, state.districtMode], ['thana', thanaWrap, state.thanaMode]]
        .forEach(function (cfg) {
          var el = field(cfg[0]);
          cfg[1].hidden = cfg[2] === 'disabled';
          if (el) el.required = cfg[2] === 'required';
        });
      if (state.upsellVariantId) {
        upsellWrap.hidden = false;
        root.querySelector('.ecomate-cod-upsell-label').textContent = state.upsellLabel;
      } else {
        upsellWrap.hidden = true;
      }
    }

    // EcoMate config wins for mode; field modes take the stricter of the
    // block setting and EcoMate so a required field is never hidden.
    fetch(appServerUrl + '/api/cod/config?shop=' + encodeURIComponent(shop))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cfg) {
        if (cfg && cfg.cod && !cfg.configError) {
          state.mode = cfg.cod.mode || state.mode;
          state.districtMode = stricter(state.districtMode, cfg.cod.districtField);
          state.thanaMode = stricter(state.thanaMode, cfg.cod.thanaField);
          if (!state.upsellVariantId && cfg.cod.upsell && cfg.cod.upsell.enabled) {
            state.upsellVariantId = cfg.cod.upsell.variantId || '';
            state.upsellLabel = cfg.cod.upsell.label || state.upsellLabel;
          }
        }
        applyMode(); applyFieldModes();
      })
      .catch(function () { applyMode(); applyFieldModes(); });
    applyMode(); applyFieldModes();

    function fillSelect(select, values, placeholder) {
      var current = select.value;
      select.innerHTML = '';
      var first = document.createElement('option');
      first.value = ''; first.textContent = placeholder;
      select.appendChild(first);
      values.forEach(function (v) {
        var o = document.createElement('option');
        o.value = v; o.textContent = v;
        select.appendChild(o);
      });
      if (values.indexOf(current) !== -1) select.value = current;
    }
    function loadDistricts() {
      if (state.districts || (state.districtMode === 'disabled' && state.thanaMode === 'disabled')) return;
      fetch(appServerUrl + '/api/cod/districts')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !data.districts) throw new Error('no districts');
          state.districts = data.districts;
          var districtEl = field('district');
          if (districtEl && districtEl.tagName === 'SELECT') {
            fillSelect(districtEl, Object.keys(state.districts), 'Select district');
          }
          refreshThanas();
        })
        .catch(function () {
          // Server still validates the pair; free text beats a dead form.
          ['district', 'thana'].forEach(function (name) {
            var el = field(name);
            if (el && el.tagName === 'SELECT') {
              var input = document.createElement('input');
              input.type = 'text'; input.name = name; input.required = el.required;
              input.placeholder = name === 'district' ? 'District' : 'Thana / Upazila';
              el.replaceWith(input);
            }
          });
        });
    }
    function refreshThanas() {
      var thanaEl = field('thana');
      if (!thanaEl || thanaEl.tagName !== 'SELECT' || !state.districts) return;
      var district = fieldValue('district');
      fillSelect(thanaEl, state.districts[district] || [], district ? 'Select thana' : 'Select district first');
    }
    form.addEventListener('change', function (e) {
      if (e.target.name === 'district') refreshThanas();
      if (e.target.name === 'upsell') renderSummary();
    });

    function payload() {
      return {
        shop: shop,
        name: fieldValue('name'),
        phone: normalizeBdPhone(fieldValue('phone')) || fieldValue('phone'),
        address: fieldValue('address'),
        district: state.districtMode === 'disabled' ? '' : fieldValue('district'),
        thana: state.thanaMode === 'disabled' ? '' : fieldValue('thana'),
        items: items().map(function (i) { return { variantId: i.variantId, quantity: i.quantity }; }),
        attribution: attribution(),
        url: location.href,
      };
    }

    // Incomplete lead: capture as soon as a valid phone exists.
    function maybeCaptureLead() {
      var phone = normalizeBdPhone(fieldValue('phone'));
      if (!phone || state.leadSentFor === phone) return;
      state.leadSentFor = phone;
      fetch(appServerUrl + '/api/cod/lead', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload()), keepalive: true,
      }).catch(function () {});
    }
    field('phone').addEventListener('blur', maybeCaptureLead);

    // Editing after an attempt = a new order intent = a new key, so a
    // changed payload never collides with the previous attempt's key.
    form.addEventListener('input', function () {
      if (state.attempted && !state.submitting) {
        state.idempotencyKey = uuid();
        state.attempted = false;
      }
    });

    function showErrors(errors, message) {
      root.querySelectorAll('.ecomate-cod-error').forEach(function (el) {
        var code = errors && errors[el.dataset.errorFor];
        el.textContent = code ? (ERROR_TEXT[code] || code) : '';
      });
      formError.hidden = !message;
      formError.textContent = message || '';
    }
    function validateClient() {
      var errors = {};
      if (fieldValue('name').length < 2) errors.name = 'name_required';
      if (!normalizeBdPhone(fieldValue('phone'))) errors.phone = 'invalid_phone';
      if (fieldValue('address').length < 5) errors.address = 'address_required';
      if (state.districtMode === 'required' && !fieldValue('district')) errors.district = 'district_required';
      if (state.thanaMode === 'required' && !fieldValue('thana')) errors.thana = 'thana_required';
      if (!items().length) errors.items = 'items_required';
      return errors;
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (state.submitting) return;
      var errors = validateClient();
      if (Object.keys(errors).length) { showErrors(errors, ERROR_TEXT[errors.items] || ''); return; }
      showErrors({}, '');
      state.submitting = true;
      state.attempted = true;
      var submit = root.querySelector('.ecomate-cod-submit');
      submit.disabled = true;
      var body = payload();
      body.idempotencyKey = state.idempotencyKey;
      fetch(appServerUrl + '/api/cod/order', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': state.idempotencyKey },
        body: JSON.stringify(body),
      })
        .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
        .then(function (res) {
          if (res.body && res.body.ok) {
            form.hidden = true;
            summary.hidden = true;
            success.hidden = false;
            root.querySelector('.ecomate-cod-success-detail').textContent =
              'Order ' + (res.body.orderName || '') + ' — please keep '
              + (res.body.total || res.body.subtotal || '') + ' ' + (res.body.currency || '')
              + ' ready for cash on delivery. We will call ' + body.phone + ' to confirm.';
            state.idempotencyKey = uuid();
            state.attempted = false;
            document.dispatchEvent(new CustomEvent('ecomate:cod-order', { detail: res.body }));
            return;
          }
          var b = res.body || {};
          showErrors(b.errors || {}, b.message
            || (b.error === 'rate_limited'
              ? 'Too many attempts. Please wait a few minutes and try again.'
              : 'Could not place the order. Please try again.'));
        })
        .catch(function () {
          showErrors({}, 'Network problem. Please check your connection and try again.');
        })
        .finally(function () {
          state.submitting = false;
          submit.disabled = false;
        });
    });

    function refreshCart() {
      if (root.querySelector('.ecomate-cod-variant')) return Promise.resolve();
      return fetch('/cart.js', { headers: { accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (cart) {
          if (cart && Array.isArray(cart.items)) {
            state.liveCartItems = cart.items.map(function (i) {
              return {
                variantId: String(i.variant_id), quantity: i.quantity,
                title: i.title, priceCents: Number(i.final_price || 0),
              };
            });
          }
        })
        .catch(function () {});
    }

    function open() {
      renderSummary();
      refreshCart().then(renderSummary);
      loadDistricts();
      overlay.hidden = false;
      document.body.style.overflow = 'hidden';
      var first = field('name');
      if (first) first.focus();
    }
    function close() {
      overlay.hidden = true;
      document.body.style.overflow = '';
    }
    openBtn.addEventListener('click', open);
    root.querySelector('.ecomate-cod-close').addEventListener('click', close);
    root.querySelector('.ecomate-cod-done').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) close();
    });
    nativeBtn.addEventListener('click', function () {
      var variantEl = root.querySelector('.ecomate-cod-variant');
      if (!variantEl) { location.href = '/checkout'; return; }
      var qtyEl = root.querySelector('.ecomate-cod-qty');
      fetch('/cart/add.js', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: Number(variantEl.value),
          quantity: Math.min(Math.max(parseInt(qtyEl && qtyEl.value, 10) || 1, 1), 99),
        }),
      }).then(function () { location.href = '/checkout'; })
        .catch(function () { location.href = '/checkout'; });
    });
    var qtyEl = root.querySelector('.ecomate-cod-qty');
    if (qtyEl) qtyEl.addEventListener('change', renderSummary);

    root._ecomateCodOpen = function () {
      if (state.mode === 'native') return false;
      open();
      return true;
    };
  }

  function openFirst() {
    var roots = document.querySelectorAll('.ecomate-cod');
    for (var i = 0; i < roots.length; i++) {
      if (roots[i]._ecomateCodOpen && roots[i]._ecomateCodOpen()) return true;
    }
    return false;
  }

  // Theme integration: any element with data-ecomate-cod-open (e.g. the
  // theme's Order now (COD) button in PDP/drawer/cart) opens the popup
  // instead of navigating. Without the app embed enabled, or in
  // native-only mode, nothing intercepts and the button keeps its
  // normal /checkout behaviour.
  document.addEventListener('click', function (e) {
    var trigger = e.target.closest && e.target.closest('[data-ecomate-cod-open]');
    if (!trigger) return;
    // PDP Order now sits inside the product form: add the selected
    // variant first so the cart-context popup orders the right item.
    // Only intercept when a popup root exists and mode allows it;
    // otherwise the button keeps its native checkout submit.
    var roots = document.querySelectorAll('.ecomate-cod');
    if (!roots.length) return;
    e.preventDefault();
    var form = trigger.closest('form');
    var idEl = form && form.querySelector('[name="id"]');
    if (!idEl || !idEl.value) { openFirst(); return; }
    var qtyEl = form.querySelector('[name="quantity"]');
    fetch('/cart/add.js', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: Number(idEl.value),
        quantity: Math.min(Math.max(parseInt(qtyEl && qtyEl.value, 10) || 1, 1), 99),
      }),
    }).then(function () { if (!openFirst()) location.href = '/checkout'; })
      .catch(function () { location.href = '/checkout'; });
  });
  window.EcoMateCod = { open: openFirst };

  function boot() {
    document.querySelectorAll('.ecomate-cod').forEach(init);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

