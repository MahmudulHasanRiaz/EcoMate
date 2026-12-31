"use client";

import { useEffect, useState } from "react";
import Script from "next/script";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { hasPlanFeature } from "@/lib/api/storefront-config";
import { useAuth } from "@/context/AuthContext";
import { setPixelIds, setPixelIdentity, setTrackingConfig, setConsent, setTrackingConsent, isTrackingAllowed, trackingAuthHeaders, setGa4MeasurementId, getGaSessionId, trackingTarget } from "@/lib/tracking";
import { getTrackingApiUrl, syncContext, captureMarketingSession, collectIdentifiers } from "@/lib/tracking-client";
import { captureLandingAttribution } from "@/lib/attribution";
import { stringifyForScript } from "@/lib/safe-json";

declare global {
  interface Window {
    gtag?: (...args: any[]) => void;
    dataLayer?: any[];
    clarity?: (...args: any[]) => void;
  }
}

export default function TrackingScripts() {
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  // Step 3 — every enabled Meta destination's pixel id (public data only; the
  // access token never leaves the server). `pixelId` is the pre-Step-3 singular
  // field, kept as a fallback so a storefront running against an older backend
  // response still initializes its one pixel.
  // Licence gates per integration: a configured pixel/script must not
  // load when the tenant's plan does not include that platform.
  const canMeta = hasPlanFeature(config, 'integration_meta');
  const canTiktok = hasPlanFeature(config, 'integration_tiktok');
  const canGa4 = hasPlanFeature(config, 'integration_ga4');
  const canGoogleAds = hasPlanFeature(config, 'integration_google_ads');
  const canClarity = hasPlanFeature(config, 'integration_clarity');
  const configMetaIds: string[] = canMeta && config.meta.pixelEnabled
    ? config.meta.pixelIds?.length
      ? config.meta.pixelIds
      : config.meta.pixelId
        ? [config.meta.pixelId]
        : []
    : [];
  // Stable dependency key — the array identity changes on every render.
  const configTiktokCodes: string[] = canTiktok && config.tiktok.pixelEnabled
    ? config.tiktok.pixelCodes?.length
      ? config.tiktok.pixelCodes
      : config.tiktok.pixelCode
        ? [config.tiktok.pixelCode]
        : []
    : [];
  // GA4 + Microsoft Clarity are tenant-configured, entitlement-gated
  // platforms resolved by the backend (/tracking/config): null there means
  // hidden on this storefront. The NEXT_PUBLIC env id is only a fallback
  // when that config request itself fails (legacy env installs).
  const [platforms, setPlatforms] = useState<{
    ga4: { measurementId: string } | null;
    clarity: { projectId: string } | null;
    ga4Ids: string[];
    clarityIds: string[];
    // Assignment-resolved Meta/TikTok browser ids for THIS target
    // (landing slug or resolved website) from /tracking/config.
    // null = not resolved yet / request failed (config fallback).
    metaIds: string[] | null;
    tiktokCodes: string[] | null;
  } | null>(null);
  const [platformsFailed, setPlatformsFailed] = useState(false);
  const gaMeasurementId = !canGa4
    ? ''
    : platforms
      ? platforms.ga4?.measurementId || ''
      : platformsFailed
        ? process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID || ''
        : '';
  const clarityProjectId = canClarity ? platforms?.clarity?.projectId || '' : '';
  // Every assigned group loads (centralized groups); singular ids
  // above stay the first group for session/identity helpers.
  const gaMeasurementIds: string[] = !canGa4
    ? []
    : platforms?.ga4Ids?.length
      ? platforms.ga4Ids
      : config.ga4?.measurementIds?.length
        ? config.ga4.measurementIds
        : gaMeasurementId
          ? [gaMeasurementId]
          : [];
  const clarityProjectIds: string[] = !canClarity
    ? []
    : platforms?.clarityIds?.length
      ? platforms.clarityIds
      : config.clarity?.projectIds?.length
        ? config.clarity.projectIds
        : clarityProjectId
          ? [clarityProjectId]
          : [];
  // Landing-assigned Meta/TikTok groups win over the website
  // config: the storefront config resolves groups for the website
  // target only, while /tracking/config resolves the landing
  // target — without this the browser fired the website pixel
  // while the CAPI mirror dispatched to the landing group.
  // Scripts render only after consentChecked (same fetch), so the
  // override lands before any tag loads. Empty assigned list =
  // explicitly no group for this target; config fallback applies
  // only when the request failed (platforms null/failed).
  const metaIds: string[] = !canMeta || !config.meta.pixelEnabled
    ? []
    : platforms?.metaIds?.length
      ? platforms.metaIds
      : configMetaIds;
  const metaIdsKey = metaIds.join(',');
  const tiktokCodes: string[] = !canTiktok || !config.tiktok.pixelEnabled
    ? []
    : platforms?.tiktokCodes?.length
      ? platforms.tiktokCodes
      : configTiktokCodes;
  const tiktokCode = tiktokCodes[0] || "";
  const gaAdsConversionId = canGoogleAds
    ? process.env.NEXT_PUBLIC_GA_ADS_CONVERSION_ID || ''
    : '';
  const hasAny = !!(metaIds.length || tiktokCode || gaMeasurementId || gaAdsConversionId || clarityProjectId);
  // Wave-2.1 — shopper external_id resolution state; gates the Meta pixel init
  // so the external_id is present at fbq('init') (no re-init, no next-load dep).
  // Wave-3 — fbLoginId rides along (CAPI mirror key, never in the pixel init).
  const [identity, setIdentity] = useState<{ ready: boolean; externalId: string | null; em?: string; ph?: string; fn?: string; ln?: string; fbLoginId?: string | null }>({
    ready: false,
    externalId: null,
    fbLoginId: null,
  });
  // Wave-2.3 — whether /tracking/config has been resolved; all scripts stay
  // suppressed until we know tracking is allowed.
  const [consentChecked, setConsentChecked] = useState(false);
  // Consent banner (Boss 2026-12-09): shown only when the tenant enabled
  // it in Tracking settings (consentRequired) and the shopper has not
  // decided yet. Default OFF tenant-side = never rendered.
  const [consentRequired, setConsentRequired] = useState(false);
  const [consentDecision, setConsentDecision] = useState<'granted' | 'revoked' | null>(null);
  // Bumped by window.__ecomateSetConsent so a later grant/revoke re-renders and
  // (un)mounts the scripts against the fresh module consent state.
  const [consentVersion, setConsentVersion] = useState(0);

  // Wave-2.3 — resolve consent config on mount. Not required → default granted
  // (allowed). Required → grant only counts when localStorage says 'granted'.
  // On failure degrade to the safe default (not required → allowed).
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const target = trackingTarget();
    const targetQuery = 'targetKind' in target
      ? `?targetKind=${target.targetKind}&targetId=${encodeURIComponent(target.targetId)}`
      : '';
    fetch(`${getTrackingApiUrl()}/tracking/config${targetQuery}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((d: { consentRequired?: boolean; advancedMatching?: boolean; externalIdEnabled?: boolean; ga4?: { measurementId: string } | null; clarity?: { projectId: string } | null; groups?: { meta?: { browserId: string }[]; tiktok?: { browserId: string }[]; ga4?: { browserId: string }[]; clarity?: { browserId: string }[] } }) => {
        if (!cancelled) {
          setPlatforms({
            ga4: d.ga4 ?? null,
            clarity: d.clarity ?? null,
            ga4Ids: (d.groups?.ga4 ?? []).map((g) => g.browserId).filter(Boolean),
            clarityIds: (d.groups?.clarity ?? []).map((g) => g.browserId).filter(Boolean),
            metaIds: (d.groups?.meta ?? []).map((g) => g.browserId).filter(Boolean),
            tiktokCodes: (d.groups?.tiktok ?? []).map((g) => g.browserId).filter(Boolean),
          });
        }
        if (cancelled) return;
        const required = !!d.consentRequired;
        let granted = true;
        let decision: 'granted' | 'revoked' | null = null;
        if (required) {
          let stored: string | null = null;
          try {
            stored = localStorage.getItem('ecomate_tracking_consent');
          } catch {
            /* storage unavailable — treat as not granted */
          }
          decision = stored === 'granted' || stored === 'revoked' ? stored : null;
          granted = stored === 'granted';
        }
        setConsentRequired(required);
        setConsentDecision(decision);
        setConsent(required, granted);
        setConsentChecked(true);
      })
      .catch(() => {
        // timeout / network / abort → no consent requirement, tracking allowed (safe default).
        if (!cancelled) {
          setPlatformsFailed(true);
          setConsent(false, true);
          setConsentChecked(true);
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  // Wave-2.3 — expose a global so a future consent banner can drive tracking state.
  useEffect(() => {
    (window as any).__ecomateSetConsent = (granted: boolean) => {
      setTrackingConsent(granted);
      setConsentDecision(granted ? 'granted' : 'revoked');
      setConsentVersion((v) => v + 1);
    };
    return () => {
      delete (window as any).__ecomateSetConsent;
    };
  }, []);

  // Arm GA4 in the tracking module once resolved (empty = hidden), and
  // capture the GA4 session id into the tracking context so optional
  // server-side GA4 events can join the browser session. Delayed so the
  // gtag script has had a chance to set the session cookie.
  useEffect(() => {
    setGa4MeasurementId(gaMeasurementId);
    if (!gaMeasurementId) return;
    const timer = setTimeout(() => {
      if (!isTrackingAllowed()) return;
      const gaSessionId = getGaSessionId(gaMeasurementId);
      if (!gaSessionId) return;
      const identifiers = collectIdentifiers();
      identifiers.google = { ...(identifiers.google ?? {}), gaSessionId };
      syncContext({ identifiers });
    }, 3000);
    return () => clearTimeout(timer);
  }, [gaMeasurementId]);

  useEffect(() => {
    setPixelIds(metaIds, tiktokCode);
    // Capture the session landing attribution on first app boot (first write
    // wins) so the landing page's utm/click-id/referrer survive to checkout.
    captureLandingAttribution();
    setTrackingConfig(config.meta.purchaseMode || 'instant', config.tiktok.purchaseMode || 'instant');
    // No context/marketing send until the consent requirement is known
    // and tracking is allowed; this effect re-runs when consent resolves
    // or the shopper accepts (consentChecked/consentVersion deps below).
    if (consentChecked && isTrackingAllowed()) {
      syncContext(); // begin tracking-context capture (ctxId + identifiers + url + referrer)
      captureMarketingSession(); // landing-session capture for marketing attribution (best-effort)
    }
    // P1 fix: re-sync shortly after load so _fbp/_fbc created by fbevents.js
    // (lazyOnload) reach the context row — the mount-time sync races the pixel
    // script and would otherwise miss the cookies (empty fbp/fbc coverage).
    const resync = setTimeout(() => {
      if (isTrackingAllowed()) syncContext();
    }, 3000);
    return () => clearTimeout(resync);
    // metaIdsKey is the stable identity of the pixel-id set (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metaIdsKey, tiktokCode, config.meta.purchaseMode, config.tiktok.purchaseMode, consentChecked, consentVersion]);

  // Wave-2.1 — resolve the shopper's stable external_id for the Pixel. Endpoint
  // returns null when the flag is off or there is no linked CustomerProfile, so
  // the call is always safe. Guests resolve immediately to null.
  useEffect(() => {
    if (!user) {
      setIdentity({ ready: true, externalId: null });
      return;
    }
    // Identity resolution is tracking: wait until consent is known and
    // allowed. Declined shoppers never trigger it (no scripts either).
    if (!consentChecked || !isTrackingAllowed()) return;
    let cancelled = false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    fetch(`${getTrackingApiUrl()}/tracking/identity`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', ...trackingAuthHeaders() },
      keepalive: true,
      credentials: 'include',
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((d: { externalId?: string | null; em?: string; ph?: string; fn?: string; ln?: string; fbLoginId?: string | null }) => {
        if (!cancelled) setIdentity({ ready: true, externalId: d.externalId ?? null, em: d.em, ph: d.ph, fn: d.fn, ln: d.ln, fbLoginId: d.fbLoginId ?? null });
      })
      .catch(() => {
        // timeout / network / abort → degrade to no external_id; the Meta init
        // must NOT be blocked by a hung identity lookup (B5).
        if (!cancelled) setIdentity({ ready: true, externalId: null });
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [user, consentChecked, consentVersion]);

  // Wave-2.1 — once the pixel id and identity are both known, arm the data-driven
  // Meta init. Meta events buffer in initMetaPixel until this runs (init-first).
  useEffect(() => {
    if (!metaIds.length || !identity.ready) return;
    setPixelIdentity(identity.externalId, identity.em, identity.ph, identity.fbLoginId, identity.fn, identity.ln);
    (window as any).__TRACKING_INIT_READY = true;
    if (window.__initMetaPixel) window.__initMetaPixel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metaIdsKey, identity.ready, identity.externalId, identity.em, identity.ph, identity.fn, identity.ln, identity.fbLoginId]);

  // B12: the orphaned public/scripts/tracking.js (deleted) is the only consumer
  // of __META_ID/__TIKTOK_CODE — dropped to close the latent double-fire hazard.

  if (!hasAny) return null;
  // Wave-2.3 — consent/opt-out: until /tracking/config resolves (or on revoke /
  // opt-out) suppress ALL tracking tags; nothing must load for a non-consenting
  // shopper. `consentVersion` re-evaluates this on later global consent flips.
  // While undecided, the banner is the only thing rendered.
  if (!consentChecked || !isTrackingAllowed()) {
    if (consentChecked && consentRequired && consentDecision === null) {
      return <ConsentBanner onDecision={(granted) => (window as any).__ecomateSetConsent?.(granted)} />;
    }
    return null;
  }

  return (
    <>
      <Script id="app-tracking-init" strategy="lazyOnload"
        dangerouslySetInnerHTML={{
          __html: `
          (function() {
            const metaIds = ${stringifyForScript(metaIds)};
            const tiktokCodes = ${stringifyForScript(tiktokCodes)};
            const gaIds = ${stringifyForScript(gaMeasurementIds)};
            const gaId = gaIds[0] || ${stringifyForScript(gaAdsConversionId)};
            const clarityIds = ${stringifyForScript(clarityProjectIds)};

            // Meta Pixel — one fbq install serves every enabled pixel; each id is
            // registered by initMetaPixel() once identity is resolved.
            if (metaIds.length && !window.fbq) {
              !function(f,b,e,v,n,t,s)
              {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
              n.callMethod.apply(n,arguments):n.queue.push(arguments)};
              if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
              n.queue=[];t=b.createElement(e);t.async=!0;
              t.src=v;s=b.getElementsByTagName(e)[0];
              s.parentNode.insertBefore(t,s)}(window, document,'script',
              'https://connect.facebook.net/en_US/fbevents.js');
              // Wave-2.1 — Meta init is data-driven (initMetaPixel), deferred until
              // identity is resolved so the external_id is present at init.
            }

            // TikTok Pixel
            if (tiktokCodes.length && !window.ttq) {
              !function(w,d,t){
                w.TiktokAnalyticsObject=t;
                var ttq=w[t]=w[t]||[];
                ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"];
                ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};
                for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);
                ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e};
                ttq.load=function(e,n){
                  var i="https://analytics.tiktok.com/i18n/pixel/events.js";
                  var o=n&&n.partner;ttq._i=ttq._i||{};ttq._i[e]=[];ttq._i[e]._u=i;
                  var r=document.createElement("script");r.type="text/javascript";r.async=true;r.src=i+"?sdkid="+e+"&lib="+t;
                  var a=document.getElementsByTagName("script")[0];a.parentNode.insertBefore(r,a);
                };
              }(window,document,'ttq');
              
              tiktokCodes.forEach(function(code) { ttq.load(code); });
              ttq.page();
            }

            // Google gtag.js (GA4 + Google Ads)
            if (gaId && !window.gtag) {
              window.dataLayer = window.dataLayer || [];
              window.gtag = function(){window.dataLayer.push(arguments);};
              window.gtag('js', new Date());
              // Consent Mode: this script only renders when tracking is
              // allowed (consent granted or not required), so the default
              // state declared to Google is granted.
              window.gtag('consent', 'default', {
                ad_storage: 'granted',
                analytics_storage: 'granted',
                ad_user_data: 'granted',
                ad_personalization: 'granted',
              });
              gaIds.forEach(function(id) {
                window.gtag('config', id, { send_page_view: true });
              });
              if (!gaIds.length) window.gtag('config', gaId, { send_page_view: true });
              ${gaMeasurementId && gaAdsConversionId ? `window.gtag('config', ${stringifyForScript(gaAdsConversionId)});` : ''}

              var s = document.createElement('script');
              s.async = true;
              s.src = 'https://www.googletagmanager.com/gtag/js?id=' + gaId;
              var a = document.getElementsByTagName('script')[0];
              a.parentNode.insertBefore(s, a);
            }

            // Microsoft Clarity (browser-only heatmaps/session replay).
            // Official async snippet; consentv2 granted because this script
            // only renders when tracking is allowed (see gtag consent above).
            if (clarityIds.length && !window.clarity) {
              clarityIds.forEach(function(clarityId) {
                (function(c,l,a,r,i,t,y){
                  c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
                  t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
                  y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
                })(window, document, "clarity", "script", clarityId);
              });
              window.clarity('consentv2', {
                ad_Storage: 'granted',
                analytics_Storage: 'granted',
              });
            }

            // Wave-2.1 — data-driven Meta init (external_id resolved by TrackingScripts)
            if (window.__TRACKING_INIT_READY && window.__initMetaPixel) {
              window.__initMetaPixel();
            }
            // Flush our queued events
            if (window.__flushTrackingQueue) {
              window.__flushTrackingQueue();
            }
          })();
        `}}
      />
    </>
  );
}

/**
 * Minimal consent banner. English only (one language per surface),
 * tenant-theme-aware via the storefront brand CSS variables, compact
 * bottom card. Accept loads the tracking scripts; Decline keeps every
 * script and beacon blocked. The decision persists in localStorage
 * (`ecomate_tracking_consent`) so it is asked once.
 */
function ConsentBanner({ onDecision }: { onDecision: (granted: boolean) => void }) {
  return (
    <div
      role="region"
      aria-label="Cookie consent"
      className="fixed inset-x-3 bottom-3 z-[99998] mx-auto max-w-md rounded-lg border p-3 shadow-lg sm:inset-x-auto sm:right-4 sm:mx-0"
      style={{
        backgroundColor: 'var(--color-brand-bg, #ffffff)',
        color: 'var(--color-brand-dark, #0a0a0a)',
        borderColor: 'var(--color-brand-border, #e5e7eb)',
      }}
    >
      <p className="text-sm">
        We use cookies to measure visits and improve your shopping experience.
      </p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={() => onDecision(true)}
          className="rounded-md px-3 py-1.5 text-sm font-medium text-white"
          style={{ backgroundColor: 'var(--color-brand-blue, #1446cb)' }}
        >
          Accept
        </button>
        <button
          type="button"
          onClick={() => onDecision(false)}
          className="rounded-md border px-3 py-1.5 text-sm font-medium"
          style={{ borderColor: 'var(--color-brand-border, #e5e7eb)' }}
        >
          Decline
        </button>
      </div>
    </div>
  );
}
