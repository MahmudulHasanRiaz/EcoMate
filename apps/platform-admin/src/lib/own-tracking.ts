/**
 * EcoMate's own tracking tags in the SaaS console (Boss, 2026-12-09).
 * IDs come from the public tracking config (console Settings →
 * Tracking / Ad tracking); unconfigured platforms load nothing. All
 * scripts are async and injected after first paint — never render
 * blocking. No consent banner exists in the console today, so tags
 * load as configured; see the tracking report's consent note.
 */
export interface OwnTrackingBrowserConfig {
  ga4MeasurementId: string | null;
  clarityProjectId: string | null;
  googleAdsConversionId: string | null;
  googleAdsSignupLabel: string | null;
  googleAdsLeadLabel: string | null;
  metaPixelId: string | null;
  tiktokPixelId: string | null;
}

type AnyWindow = Window & Record<string, unknown>;

function loadScript(src: string): void {
  const script = document.createElement('script');
  script.async = true;
  script.src = src;
  document.head.appendChild(script);
}

/** Inject every configured tag once. Safe to call repeatedly. */
export function injectOwnTracking(config: OwnTrackingBrowserConfig): void {
  const w = window as unknown as AnyWindow;
  if (w.__ecomateOwnTracking) return;
  w.__ecomateOwnTracking = true;

  const googleId = config.ga4MeasurementId ?? config.googleAdsConversionId;
  if (googleId) {
    w.dataLayer = (w.dataLayer as unknown[]) ?? [];
    const dataLayer = w.dataLayer as unknown[];
    w.gtag = (...args: unknown[]) => dataLayer.push(args);
    const gtag = w.gtag as (...args: unknown[]) => void;
    gtag('js', new Date());
    if (config.ga4MeasurementId) gtag('config', config.ga4MeasurementId);
    if (config.googleAdsConversionId) {
      gtag('config', config.googleAdsConversionId);
    }
    loadScript(
      `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(googleId)}`,
    );
  }

  if (config.clarityProjectId) {
    const clarity = ((...args: unknown[]) => {
      const queue = (clarity as { q?: unknown[] }).q ?? [];
      queue.push(args);
      (clarity as { q?: unknown[] }).q = queue;
    }) as { q?: unknown[] };
    w.clarity = clarity;
    loadScript(
      `https://www.clarity.ms/tag/${encodeURIComponent(config.clarityProjectId)}`,
    );
  }

  if (config.metaPixelId) {
    const fbq = ((...args: unknown[]) => {
      const queue = (fbq as { queue?: unknown[] }).queue ?? [];
      queue.push(args);
      (fbq as { queue?: unknown[] }).queue = queue;
    }) as { queue?: unknown[]; loaded?: boolean; version?: string };
    fbq.loaded = true;
    fbq.version = '2.0';
    w.fbq = fbq;
    w._fbq = fbq;
    loadScript('https://connect.facebook.net/en_US/fbevents.js');
    (w.fbq as (...args: unknown[]) => void)('init', config.metaPixelId);
    (w.fbq as (...args: unknown[]) => void)('track', 'PageView');
  }

  if (config.tiktokPixelId) {
    const methods = [
      'page', 'track', 'identify', 'instances', 'debug', 'on', 'off',
      'once', 'ready', 'alias', 'group', 'enableCookie', 'disableCookie',
      'holdConsent', 'revokeConsent', 'grantConsent',
    ];
    const ttq: unknown[] & Record<string, unknown> = [] as never;
    for (const method of methods) {
      ttq[method] = (...args: unknown[]) => {
        (ttq as unknown[]).push([method, ...args]);
      };
    }
    ttq.load = (id: string) => {
      loadScript(
        `https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${encodeURIComponent(id)}&lib=ttq`,
      );
    };
    w.ttq = ttq;
    (ttq.load as (id: string) => void)(config.tiktokPixelId);
    (ttq.page as () => void)();
  }
}

/** Fetch the public config and inject. Never throws, never blocks. */
export function initOwnTracking(apiBase: string): void {
  fetch(`${apiBase}/public/tracking-config`)
    .then((response) => (response.ok ? response.json() : null))
    .then((config: OwnTrackingBrowserConfig | null) => {
      if (config) injectOwnTracking(config);
    })
    .catch(() => undefined);
}
