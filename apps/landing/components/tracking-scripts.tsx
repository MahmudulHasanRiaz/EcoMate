import Script from 'next/script';
import { fetchTrackingConfig } from '@/lib/tracking-config';
import { ConsentGate } from './consent-gate';

/**
 * EcoMate's own tracking tags (GA4, Clarity, Meta, TikTok, Google Ads)
 * for the landing page. Rendered only for platforms the operator
 * configured in console Settings → Tracking / Ad tracking; all scripts
 * are afterInteractive/async — nothing blocks render. Ids are
 * format-validated server-side and JSON-encoded here.
 *
 * Consent banner (Boss 2026-12-09): default OFF in console Settings →
 * Tracking. When enabled, ConsentGate holds every tag below until the
 * visitor accepts; declining keeps them blocked.
 */
export async function TrackingScripts() {
  const config = await fetchTrackingConfig();
  const googleId = config.ga4MeasurementId ?? config.googleAdsConversionId;
  const json = (value: string) => JSON.stringify(value);

  return (
    <ConsentGate consentRequired={config.consentRequired}>
      {googleId ? (
        <>
          <Script
            id="ecomate-gtag"
            strategy="afterInteractive"
            src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(googleId)}`}
          />
          <Script
            id="ecomate-gtag-init"
            strategy="afterInteractive"
            dangerouslySetInnerHTML={{
              __html:
                'window.dataLayer=window.dataLayer||[];' +
                'function gtag(){dataLayer.push(arguments)}' +
                "gtag('js',new Date());" +
                (config.ga4MeasurementId
                  ? `gtag('config',${json(config.ga4MeasurementId)});`
                  : '') +
                (config.googleAdsConversionId
                  ? `gtag('config',${json(config.googleAdsConversionId)});`
                  : ''),
            }}
          />
        </>
      ) : null}
      {config.clarityProjectId ? (
        <Script
          id="ecomate-clarity"
          strategy="afterInteractive"
          dangerouslySetInnerHTML={{
            __html:
              '(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};' +
              't=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;' +
              'y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);' +
              `})(window,document,"clarity","script",${json(config.clarityProjectId)});`,
          }}
        />
      ) : null}
      {config.metaPixelId ? (
        <Script
          id="ecomate-meta-pixel"
          strategy="afterInteractive"
          dangerouslySetInnerHTML={{
            __html:
              '!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?' +
              'n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;' +
              'n.push=n;n.loaded=!0;n.version="2.0";n.queue=[];t=b.createElement(e);t.async=!0;' +
              't.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}' +
              '(window,document,"script","https://connect.facebook.net/en_US/fbevents.js");' +
              `fbq('init',${json(config.metaPixelId)});fbq('track','PageView');`,
          }}
        />
      ) : null}
      {config.tiktokPixelId ? (
        <Script
          id="ecomate-tiktok-pixel"
          strategy="afterInteractive"
          dangerouslySetInnerHTML={{
            __html:
              '!function(w,d,t){w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];' +
              'ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"];' +
              'ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};' +
              'for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);' +
              'ttq.load=function(e){var n=d.createElement("script");n.async=!0;' +
              'n.src="https://analytics.tiktok.com/i18n/pixel/events.js?sdkid="+e+"&lib="+t;' +
              'var s=d.getElementsByTagName("script")[0];s.parentNode.insertBefore(n,s)};' +
              `ttq.load(${json(config.tiktokPixelId)});ttq.page();}(window,document,"ttq");`,
          }}
        />
      ) : null}
      {/* Google Ads conversion labels for the client event helper. */}
      {config.googleAdsConversionId ? (
        <Script
          id="ecomate-ads-labels"
          strategy="afterInteractive"
          dangerouslySetInnerHTML={{
            __html:
              'window.__ecomateAds=' +
              JSON.stringify({
                conversionId: config.googleAdsConversionId,
                signupLabel: config.googleAdsSignupLabel,
                leadLabel: config.googleAdsLeadLabel,
              }) +
              ';',
          }}
        />
      ) : null}
    </ConsentGate>
  );
}
