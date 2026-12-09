/* EcoMate Companion — browser pixels + server-event mirror relay.
 * Config (public IDs only) injected by class-tracking.php.
 * Every browser event carries a deterministic eventId; the same id is
 * relayed to WordPress AJAX for the signed server mirror, so Meta /
 * TikTok dedup browser vs server. The bridge secret is never here. */
(function () {
	'use strict';
	var cfg = window.EcoMateCompanionTracking || {};

	function loadScript(src) {
		var s = document.createElement('script');
		s.async = true;
		s.src = src;
		document.head.appendChild(s);
		return s;
	}

	// Stable per-browser journey id (ctx) + per-event counter.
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

	function mirror(name, id, custom) {
		if (!cfg.serverMirror || !cfg.ajaxUrl) return;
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
	var pageViewId = eventId('page_view');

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
		window.fbq('track', 'PageView', {}, { eventID: pageViewId });
		if (ctx.type === 'product') {
			var vcId = eventId('view_content');
			window.fbq('track', 'ViewContent', {
				content_ids: ctx.content_ids, content_name: ctx.content_name,
				content_type: 'product', value: ctx.value, currency: ctx.currency
			}, { eventID: vcId });
			mirror('view_content', vcId, ctx);
		}
		if (ctx.type === 'checkout') {
			var icId = eventId('initiate_checkout');
			window.fbq('track', 'InitiateCheckout', {
				content_ids: ctx.content_ids, contents: ctx.contents,
				content_type: 'product', value: ctx.value, currency: ctx.currency,
				num_items: (ctx.contents || []).length
			}, { eventID: icId });
			mirror('initiate_checkout', icId, ctx);
		}
		if (ctx.type === 'search') {
			var sId = eventId('search');
			window.fbq('track', 'Search', { search_string: ctx.search_string }, { eventID: sId });
			mirror('search', sId, ctx);
		}
		if (cfg.purchase) {
			window.fbq('track', 'Purchase', {
				value: cfg.purchase.value,
				currency: cfg.purchase.currency,
				content_ids: cfg.purchase.content_ids,
				content_type: 'product'
			}, { eventID: cfg.purchase.event_id });
		}
		// AddToCart: WooCommerce classic AJAX + block cart store events.
		if (window.jQuery) {
			window.jQuery(document.body).on('added_to_cart', function (e, fragments, hash, button) {
				var id = eventId('add_to_cart');
				var pid = button && button.data ? String(button.data('product_id') || '') : '';
				var custom = { content_ids: pid ? [pid] : [], content_type: 'product' };
				window.fbq('track', 'AddToCart', custom, { eventID: id });
				mirror('add_to_cart', id, custom);
			});
		}
	}
	mirror('page_view', pageViewId, {});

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
				content_id: (ctx.content_ids || [])[0], content_name: ctx.content_name,
				value: ctx.value, currency: ctx.currency
			});
		}
		if (cfg.purchase) {
			window.ttq.track('CompletePayment', {
				value: cfg.purchase.value,
				currency: cfg.purchase.currency,
				content_ids: cfg.purchase.content_ids
			}, { event_id: cfg.purchase.event_id });
		}
	}

	// GA4
	if (cfg.ga4Id) {
		loadScript('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(cfg.ga4Id));
		window.dataLayer = window.dataLayer || [];
		window.gtag = function () { window.dataLayer.push(arguments); };
		window.gtag('js', new Date());
		window.gtag('config', cfg.ga4Id);
		if (ctx.type === 'product') {
			window.gtag('event', 'view_item', {
				currency: ctx.currency, value: ctx.value,
				items: [{ item_id: (ctx.content_ids || [])[0], item_name: ctx.content_name, price: ctx.value }]
			});
		}
		if (ctx.type === 'checkout') {
			window.gtag('event', 'begin_checkout', { currency: ctx.currency, value: ctx.value });
		}
		if (cfg.purchase) {
			window.gtag('event', 'purchase', {
				transaction_id: cfg.purchase.order_id,
				value: cfg.purchase.value,
				currency: cfg.purchase.currency
			});
		}
	}

	// Microsoft Clarity (browser-only product)
	if (cfg.clarityId) {
		window.clarity = window.clarity || function () {
			(window.clarity.q = window.clarity.q || []).push(arguments);
		};
		loadScript('https://www.clarity.ms/tag/' + encodeURIComponent(cfg.clarityId));
	}
})();
