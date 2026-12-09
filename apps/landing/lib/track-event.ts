/**
 * Client conversion events for EcoMate's own tracking. One event_id is
 * generated per action and shared by the browser pixel and the server
 * relay (Meta/TikTok dedup on event name + event_id). Every call is a
 * no-op for platforms that are not configured (their globals simply do
 * not exist), and nothing here ever throws into the user flow.
 */
type AnyWindow = Window & Record<string, unknown>;

function readCookie(name: string): string | undefined {
  const match = document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

function ga4ClientId(): string | undefined {
  // _ga cookie: GA1.1.<client_id part1>.<part2>
  const ga = readCookie('_ga');
  if (!ga) return undefined;
  const parts = ga.split('.');
  return parts.length >= 4 ? `${parts[2]}.${parts[3]}` : undefined;
}

export interface TrackConversionOptions {
  /** Meta/TikTok standard event name, e.g. Lead, CompleteRegistration. */
  eventName: string;
  /** GA4 event name, e.g. generate_lead, sign_up. */
  ga4EventName: string;
  /** Shared dedup id (reuse the lead form's ids when they exist). */
  eventId: string;
  /** Separate TikTok dedup id when the form generated one. */
  tiktokEventId?: string;
  email?: string;
  /** Which Google Ads conversion label applies, if configured. */
  adsLabel?: 'signup' | 'lead';
  /**
   * Send the server copy through /api/public/tracking-event. Lead
   * passes false: its server event already flows through ad-dispatch
   * with the same dedup ids.
   */
  serverRelay: boolean;
}

export function trackConversion(options: TrackConversionOptions): void {
  try {
    const w = window as unknown as AnyWindow;
    const fbq = w.fbq as ((...args: unknown[]) => void) | undefined;
    fbq?.('track', options.eventName, {}, { eventID: options.eventId });

    const ttq = w.ttq as
      | { track?: (name: string, props: unknown, opts: unknown) => void }
      | undefined;
    ttq?.track?.(
      options.eventName,
      {},
      { event_id: options.tiktokEventId ?? options.eventId },
    );

    const gtag = w.gtag as ((...args: unknown[]) => void) | undefined;
    const ga4BrowserFired = Boolean(gtag);
    gtag?.('event', options.ga4EventName);
    const ads = w.__ecomateAds as
      | {
          conversionId?: string;
          signupLabel?: string | null;
          leadLabel?: string | null;
        }
      | undefined;
    const label =
      options.adsLabel === 'signup'
        ? ads?.signupLabel
        : options.adsLabel === 'lead'
          ? ads?.leadLabel
          : null;
    if (gtag && ads?.conversionId && label) {
      gtag('event', 'conversion', {
        send_to: `${ads.conversionId}/${label}`,
      });
    }

    if (!options.serverRelay) return;
    const params = new URLSearchParams(window.location.search);
    void fetch('/api/public/tracking-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        event: options.eventName,
        eventId: options.eventId,
        ...(options.email ? { email: options.email } : {}),
        eventSourceUrl: window.location.href,
        ...(readCookie('_fbp') ? { fbp: readCookie('_fbp') } : {}),
        ...(readCookie('_fbc') ? { fbc: readCookie('_fbc') } : {}),
        ...(params.get('ttclid') ? { ttclid: params.get('ttclid') } : {}),
        ...(readCookie('_ttp') ? { ttp: readCookie('_ttp') } : {}),
        ...(ga4ClientId() ? { ga4ClientId: ga4ClientId() } : {}),
        ga4BrowserFired,
      }),
    }).catch(() => undefined);
  } catch {
    // Tracking must never break the user flow.
  }
}
