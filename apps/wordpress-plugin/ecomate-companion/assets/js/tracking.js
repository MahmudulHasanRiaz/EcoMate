/* EcoMate Companion — pre-purchase browser pixels + direct server relay.
 * External-site model: PageView/ViewContent/AddToCart/InitiateCheckout/
 * Search fire browser-side here AND server-side direct to the platform
 * (relayed via WP AJAX; PHP holds the tenant token) sharing one
 * event_id. Purchase is NEVER fired by this site — EcoMate alone sends
 * it. Config (public IDs only, from authenticated EcoMate config) is
 * injected by class-tracking.php; no secret is ever here. */
(function () {
	'use strict';
	var cfg = window.EcoMateCompanionTracking || {};

	// Consent re-check for cached pages: opt-out cookie wins instantly.
	if (document.cookie.indexOf('ecomate_tracking_optout=') !== -1) return;

	// Duplicate-pixel signal: another plugin/theme already loaded a
	// pixel library before us. Admin warning covers plugin detection;
	// this flags theme snippets in the console for the merchant/dev.
	if (window.fbq || window.ttq) {
		if (window.console && console.warn) {
			console.warn('[EcoMate Companion] Another Meta/TikTok pixel was already loaded on this page. Duplicate pixels double-count events and may fire Purchase outside EcoMate. Remove the other pixel source.');
		}
	}

	function loadScript(src) {
		var s = document.createElement('script');
		s.async = true;
		s.src = src;
		document.head.appendChild(s);
		return s;
	}

	function ctxId() {
		try {
			var id = window.localStorage.getItem('ecomate_ctx');
			if (!id) {
				id = 'ctx_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
				window.localStorage.setItem('ecomate_ctx', id);
			}
			return id;
		} catch (e) {
			return 'ctx_anon';
		}
	}
	var counter = 0;
	function eventId(name) {
		counter += 1;
		return name + '_' + ctxId() + '_' + counter + '_' + Date.now().toString(36);
	}

	/* Attribution capture: click ids + UTM from the landing URL into a
	 * first-party cookie (90 days, last click wins) so checkout can
	 * attach them to the order sent to EcoMate. */
	(function captureAttribution() {
		try {
			var params = new URLSearchParams(window.location.search);
			var keys = ['fbclid', 'ttclid', 'gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
			var found = {};
			var has = false;
			keys.forEach(function (k) {
				var v = params.get(k);
				if (v) { found[k] = v.slice(0, 512); has = true; }
			});
			if (!has) return;
			found.session_id = ctxId();
			found.landing_page = window.location.href.slice(0, 512);
			if (document.referrer) found.referrer = document.referrer.slice(0, 512);
			var encoded = btoa(unescape(encodeURIComponent(JSON.stringify(found))));
			var secure = window.location.protocol === 'https:' ? '; Secure' : '';
			document.cookie = 'ecomate_attr=' + encoded + '; path=/; max-age=' + (90 * 24 * 3600) + '; SameSite=Lax' + secure;
		} catch (e) { /* attribution is best-effort, never break the page */ }
	})();

	function relay(name, id, custom) {
		if (!cfg.serverDirect || !cfg.ajaxUrl) return;
		var body = new URLSearchParams();
		body.set('action', 'ecomate_companion_event');
		body.set('_ajax_nonce', cfg.nonce || '');
		body.set('eventName', name);
		body.set('eventId', id);
		body.set('ctxId', ctxId());
		body.set('customData', JSON.stringify(custom || {}));
		if (navigator.sendBeacon) {
			navigator.sendBeacon(cfg.ajaxUrl, body);
		} else {
			fetch(cfg.ajaxUrl, { method: 'POST', body: body, credentials: 'same-origin', keepalive: true }).catch(function () {});
		}
	}

	var ctx = cfg.context || {};
	/* One event_id per logical event, shared by every platform's
	 * browser copy and the server relay. */
	var ids = {
		page_view: eventId('page_view'),
		view_content: eventId('view_content'),
		initiate_checkout: eventId('initiate_checkout'),
		search: eventId('search')
	};
	var custom = {
		content_ids: ctx.content_ids || [],
		contents: ctx.contents || [],
		content_name: ctx.content_name,
		content_type: 'product',
		value: ctx.value,
		currency: ctx.currency,
		search_string: ctx.search_string,
		num_items: (ctx.contents || []).length
	};

	// Meta Pixel (multi-pixel: init each entitled destination)
	if (cfg.metaPixelIds && cfg.metaPixelIds.length) {
		/* eslint-disable */
		!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
		n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
		n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
		t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
		document,'script','https://connect.facebook.net/en_US/fbevents.js');
		/* eslint-enable */
		cfg.metaPixelIds.forEach(function (id) { window.fbq('init', id); });
		window.fbq('track', 'PageView', {}, { eventID: ids.page_view });
		if (ctx.type === 'product') {
			window.fbq('track', 'ViewContent', {
				content_ids: ctx.content_ids, content_name: ctx.content_name,
				content_type: 'product', value: ctx.value, currency: ctx.currency
			}, { eventID: ids.view_content });
		}
		if (ctx.type === 'checkout') {
			window.fbq('track', 'InitiateCheckout', {
				content_ids: ctx.content_ids, contents: ctx.contents,
				content_type: 'product', value: ctx.value, currency: ctx.currency,
				num_items: (ctx.contents || []).length
			}, { eventID: ids.initiate_checkout });
		}
		if (ctx.type === 'search') {
			window.fbq('track', 'Search', { search_string: ctx.search_string }, { eventID: ids.search });
		}
		/* Thank-you page: deliberately NO Purchase. EcoMate sends it. */
	}

	// TikTok Pixel
	if (cfg.tiktokPixelId) {
		/* eslint-disable */
		!function(w,d,t){w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=
		["page","track","identify","instances","debug","on","off","once","ready","alias",
		"group","enableCookie","disableCookie"];ttq.setAndDefer=function(t,e){t[e]=
		function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};
		for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);
		ttq.load=function(e){var n=d.createElement("script");n.async=!0;
		n.src="https://analytics.tiktok.com/i18n/pixel/events.js?sdkid="+e+
		"&lib="+t;var a=d.getElementsByTagName("script")[0];a.parentNode.insertBefore(n,a)};
		ttq.load(cfg.tiktokPixelId);ttq.page()}(window,document,'ttq');
		/* eslint-enable */
		if (ctx.type === 'product') {
			window.ttq.track('ViewContent', {
				contents: [{ content_id: (ctx.content_ids || [])[0], content_name: ctx.content_name, price: ctx.value, quantity: 1 }],
				content_type: 'product', value: ctx.value, currency: ctx.currency
			}, { event_id: ids.view_content });
		}
		if (ctx.type === 'checkout') {
			window.ttq.track('InitiateCheckout', {
				contents: (ctx.contents || []).map(function (c) {
					return { content_id: c.id, quantity: c.quantity, price: c.item_price };
				}),
				content_type: 'product', value: ctx.value, currency: ctx.currency
			}, { event_id: ids.initiate_checkout });
		}
		if (ctx.type === 'search') {
			window.ttq.track('Search', { search_string: ctx.search_string }, { event_id: ids.search });
		}
		/* No CompletePayment: EcoMate sends Purchase alone. */
	}

	// GA4 + Google Ads (one gtag.js, both destinations when configured)
	if (cfg.ga4Id || cfg.googleAdsId) {
		loadScript('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(cfg.ga4Id || cfg.googleAdsId));
		window.dataLayer = window.dataLayer || [];
		window.gtag = function () { window.dataLayer.push(arguments); };
		window.gtag('js', new Date());
		// GA4 has no browser/server dedup: when the server MP send is
		// canonical (cfg.ga4ServerEvents), suppress every browser GA4
		// event incl. the auto page_view — the relay below sends the
		// same events server-side. gtag still loads for Google Ads
		// conversions and to set the _ga cookie (MP client_id source).
		if (cfg.ga4Id) window.gtag('config', cfg.ga4Id, cfg.ga4ServerEvents ? { send_page_view: false } : {});
		if (cfg.googleAdsId) window.gtag('config', cfg.googleAdsId);
		var items = (ctx.contents && ctx.contents.length ? ctx.contents : (ctx.content_ids || []).map(function (id) {
			return { id: id, quantity: 1, item_price: ctx.value };
		})).map(function (c) {
			return { item_id: c.id, quantity: c.quantity, price: c.item_price };
		});
		if (cfg.ga4Id && !cfg.ga4ServerEvents) {
			if (ctx.type === 'product') {
				window.gtag('event', 'view_item', {
					currency: ctx.currency, value: ctx.value, items: items, event_id: ids.view_content
				});
			}
			if (ctx.type === 'checkout') {
				window.gtag('event', 'begin_checkout', {
					currency: ctx.currency, value: ctx.value, items: items, event_id: ids.initiate_checkout
				});
			}
			if (ctx.type === 'search') {
				window.gtag('event', 'search', { search_term: ctx.search_string, event_id: ids.search });
			}
			/* No purchase event: EcoMate sends Purchase alone. */
		}
		// Google Ads pre-purchase conversions only where EcoMate config
		// supplies a label for that event; transaction_id = shared
		// event_id so repeats dedup in Google Ads.
		if (cfg.googleAdsId && cfg.googleAdsLabels) {
			var labelEvent = ctx.type === 'product' ? 'view_content'
				: ctx.type === 'checkout' ? 'initiate_checkout'
				: ctx.type === 'search' ? 'search' : '';
			if (labelEvent && cfg.googleAdsLabels[labelEvent]) {
				window.gtag('event', 'conversion', {
					send_to: cfg.googleAdsId + '/' + cfg.googleAdsLabels[labelEvent],
					value: ctx.value, currency: ctx.currency,
					transaction_id: ids[labelEvent]
				});
			}
		}
	}

	// Microsoft Clarity (browser-only product)
	if (cfg.clarityId) {
		window.clarity = window.clarity || function () {
			(window.clarity.q = window.clarity.q || []).push(arguments);
		};
		loadScript('https://www.clarity.ms/tag/' + encodeURIComponent(cfg.clarityId));
	}

	/* Server-direct relay: same event_ids as the browser copies above. */
	relay('page_view', ids.page_view, {});
	if (ctx.type === 'product') relay('view_content', ids.view_content, custom);
	if (ctx.type === 'checkout') relay('initiate_checkout', ids.initiate_checkout, custom);
	if (ctx.type === 'search') relay('search', ids.search, custom);

	/* AddToCart: WooCommerce classic AJAX. content_id = SKU from the
	 * button's data-product_sku (variation SKU when Woo sets it), else
	 * the product page context SKU, else product id as last fallback. */
	if (window.jQuery) {
		window.jQuery(document.body).on('added_to_cart', function (e, fragments, hash, button) {
			var id = eventId('add_to_cart');
			var sku = '';
			if (button && button.data) sku = String(button.data('product_sku') || '');
			if (!sku && ctx.type === 'product') sku = String((ctx.content_ids || [])[0] || '');
			if (!sku && button && button.data) sku = String(button.data('product_id') || '');
			var atc = { content_ids: sku ? [sku] : [], content_type: 'product', currency: ctx.currency };
			if (window.fbq) window.fbq('track', 'AddToCart', atc, { eventID: id });
			if (window.ttq) {
				window.ttq.track('AddToCart', {
					contents: sku ? [{ content_id: sku, quantity: 1 }] : [],
					content_type: 'product', currency: ctx.currency
				}, { event_id: id });
			}
			if (cfg.ga4Id && !cfg.ga4ServerEvents && window.gtag) {
				window.gtag('event', 'add_to_cart', {
					currency: ctx.currency,
					items: sku ? [{ item_id: sku, quantity: 1 }] : [],
					event_id: id
				});
			}
			if (cfg.googleAdsId && cfg.googleAdsLabels && cfg.googleAdsLabels.add_to_cart && window.gtag) {
				window.gtag('event', 'conversion', {
					send_to: cfg.googleAdsId + '/' + cfg.googleAdsLabels.add_to_cart,
					currency: ctx.currency, transaction_id: id
				});
			}
			relay('add_to_cart', id, atc);
		});
	}
})();
