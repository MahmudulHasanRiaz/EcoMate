/* EcoMate Companion — checkout helpers: BD phone validation,
 * restriction pre-check on phone blur, incomplete-checkout capture.
 * All server contact relays through WP AJAX; no secret in the browser. */
(function () {
	'use strict';
	var cfg = window.EcoMateCompanionCheckout || {};
	if (!cfg.ajaxUrl) return;

	var PHONE_SELECTORS = ['#billing_phone', '#billing-phone', 'input[name="billing_phone"]'];
	function phoneInput() {
		for (var i = 0; i < PHONE_SELECTORS.length; i++) {
			var el = document.querySelector(PHONE_SELECTORS[i]);
			if (el) return el;
		}
		return null;
	}
	function fieldValue(selectors) {
		for (var i = 0; i < selectors.length; i++) {
			var el = document.querySelector(selectors[i]);
			if (el && el.value) return el.value.trim();
		}
		return '';
	}
	// Same rule as PHP EcoMate_Companion_Phone / EcoMate normalizePhone.
	function isValidBdPhone(v) {
		var clean = String(v || '').replace(/[\s\-()]/g, '');
		return /^(\+880|880|0)1[3-9]\d{8}$/.test(clean);
	}
	function post(action, data) {
		var body = new URLSearchParams();
		body.set('action', action);
		body.set('_ajax_nonce', cfg.nonce || '');
		Object.keys(data).forEach(function (k) { body.set(k, data[k]); });
		return fetch(cfg.ajaxUrl, { method: 'POST', body: body, credentials: 'same-origin' })
			.then(function (r) { return r.json(); })
			.catch(function () { return null; });
	}
	function notice(input, message) {
		var wrap = input.closest('.form-row, .wc-block-components-text-input') || input.parentNode;
		var old = wrap.querySelector('.ecomate-companion-notice');
		if (old) old.remove();
		if (!message) return;
		var el = document.createElement('span');
		el.className = 'ecomate-companion-notice';
		el.setAttribute('role', 'alert');
		el.style.cssText = 'color:#b32d2e;font-size:12px;display:block;margin-top:5px;';
		el.textContent = message;
		wrap.appendChild(el);
	}
	function fingerprint() {
		try {
			var id = window.localStorage.getItem('ecomate_checkout_fp');
			if (!id) {
				id = 'fp_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
				window.localStorage.setItem('ecomate_checkout_fp', id);
			}
			return id;
		} catch (e) { return ''; }
	}

	var captureTimer = null;
	var lastCaptured = '';
	function scheduleCapture(input) {
		if (!cfg.incompleteCapture) return;
		clearTimeout(captureTimer);
		captureTimer = setTimeout(function () {
			var phone = input.value.trim();
			if (!isValidBdPhone(phone)) return;
			var payload = {
				phone: phone,
				fingerprint: fingerprint(),
				firstName: fieldValue(['#billing_first_name', '#billing-first-name']),
				lastName: fieldValue(['#billing_last_name', '#billing-last-name']),
				email: fieldValue(['#billing_email', '#billing-email']),
				address1: fieldValue(['#billing_address_1', '#billing-address-1']),
				address2: fieldValue(['#billing_address_2', '#billing-address-2']),
				city: fieldValue(['#billing_city', '#billing-city']),
				state: fieldValue(['#billing_state', '#billing-state']),
				postcode: fieldValue(['#billing_postcode', '#billing-postcode']),
				country: fieldValue(['#billing_country', '#billing-country']),
				url: window.location.href
			};
			var key = JSON.stringify(payload);
			if (key === lastCaptured) return;
			lastCaptured = key;
			post('ecomate_companion_incomplete', payload);
		}, 2000);
	}

	function bind() {
		var input = phoneInput();
		if (!input || input.dataset.ecomateBound) return;
		input.dataset.ecomateBound = '1';
		input.addEventListener('input', function () {
			if (cfg.phoneValidation) {
				var v = input.value.trim();
				notice(input, v && !isValidBdPhone(v) && v.replace(/\D/g, '').length >= 8
					? 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).' : '');
			}
			scheduleCapture(input);
		});
		input.addEventListener('blur', function () {
			var v = input.value.trim();
			if (!isValidBdPhone(v)) return;
			scheduleCapture(input);
			if (cfg.precheck) {
				post('ecomate_companion_precheck', { phone: v }).then(function (res) {
					if (res && res.success && res.data && res.data.allowed === false) {
						notice(input, res.data.message || 'Sorry, we cannot accept this order right now.');
					}
				});
			}
		});
	}
	// Block checkout renders fields late / re-renders: observe + retry.
	bind();
	var tries = 0;
	var timer = setInterval(function () {
		bind();
		if (++tries > 20) clearInterval(timer);
	}, 1000);
})();
