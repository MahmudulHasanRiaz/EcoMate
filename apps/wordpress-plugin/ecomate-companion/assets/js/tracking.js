/* EcoMate Companion — browser pixels. Config (public IDs only) is injected
 * by class-tracking.php as window.EcoMateCompanionTracking. */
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

	// Meta Pixel
	if (cfg.metaPixelId) {
		/* eslint-disable */
		!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
		n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
		n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
		t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
		document,'script','https://connect.facebook.net/en_US/fbevents.js');
		/* eslint-enable */
		window.fbq('init', cfg.metaPixelId);
		window.fbq('track', 'PageView');
		if (cfg.isCheckout) window.fbq('track', 'InitiateCheckout');
		if (cfg.purchase) {
			window.fbq('track', 'Purchase', {
				value: cfg.purchase.value,
				currency: cfg.purchase.currency,
				content_ids: cfg.purchase.content_ids,
				content_type: 'product'
			}, { eventID: cfg.purchase.event_id });
		}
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
		if (cfg.purchase) {
			window.gtag('event', 'purchase', {
				transaction_id: cfg.purchase.event_id,
				value: cfg.purchase.value,
				currency: cfg.purchase.currency
			});
		}
	}

	// Microsoft Clarity
	if (cfg.clarityId) {
		window.clarity = window.clarity || function () {
			(window.clarity.q = window.clarity.q || []).push(arguments);
		};
		loadScript('https://www.clarity.ms/tag/' + encodeURIComponent(cfg.clarityId));
	}
})();
