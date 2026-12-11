import { TrackingNormalizer } from '../tracking.normalizer';
import { sanitizeProviderText } from '../sanitize';
import {
  TrackingContextView,
  TrackingSnapshotPayload,
} from '../tracking-snapshot.types';
import {
  AdapterSupportsOptions,
  DispatchResult,
  ProviderConfig,
  ProviderPayload,
  TrackingProviderAdapter,
} from './tracking-provider.adapter';

const GA4_MP_COLLECT_URL = 'https://www.google-analytics.com/mp/collect';
const REQUEST_TIMEOUT_MS = 1500;
const MAX_RAW_RESPONSE_CHARS = 500;

/**
 * Events the browser already fires via gtag in instant mode. GA4 Measurement
 * Protocol has no dedup key, so a server copy with the same client_id would
 * double-count — the GA4 adapter suppresses these in instant mode (design §4.6).
 */
const BROWSER_INSTANT_EVENTS: readonly string[] = [
  'Purchase',
  'ViewContent',
  'AddToCart',
  'InitiateCheckout',
  'AddPaymentInfo',
  'Search',
  'CompleteRegistration',
];

/** Canonical event type → GA4 Measurement Protocol event name. */
const EVENT_NAME_MAP: Record<string, string> = {
  Purchase: 'purchase',
  AddToCart: 'add_to_cart',
  InitiateCheckout: 'begin_checkout',
  ViewContent: 'view_item',
  Search: 'search',
  CompleteRegistration: 'sign_up',
  AddPaymentInfo: 'add_payment_info',
  Refund: 'refund',
};

/**
 * GA4 Measurement Protocol adapter (design §4.6). GA4 MP cannot dedup, so in
 * instant mode it must NOT double-fire events the browser already sends via
 * gtag: supports() returns false for BROWSER_INSTANT_EVENTS unless the
 * dispatcher passes `{ serverOnly: true }` (validated/offline events, driven by
 * the provider's `ga4Server` config flag). Events with no browser-fired
 * counterpart (Refund — server-authoritative only, and Lead) stay supported
 * even in instant mode, since a server copy cannot double-count them.
 *
 * build() is deliberately policy-agnostic: it maps any mappable snapshot type.
 * The dispatch policy lives in supports(); the dispatcher gates via supports()
 * first (with serverOnly for validated/offline events), so build() re-applying
 * the instant-mode suppression would drop validated Purchases. GA4 never
 * hashes PII — it takes `client_id` raw (design §4.5). send() POSTs to the
 * Measurement Protocol collect endpoint with measurement_id + api_secret as
 * query params.
 */
export class Ga4Adapter implements TrackingProviderAdapter {
  readonly provider = 'ga4';
  readonly version = 1;
  readonly providerApiVersion = 'mp/collect';

  supports(eventType: string, opts?: AdapterSupportsOptions): boolean {
    if (!EVENT_NAME_MAP[eventType]) return false;
    // Validated/offline events have no browser counterpart → full support.
    if (opts?.serverOnly) return true;
    // Instant mode: suppress events the browser already fires via gtag.
    return !BROWSER_INSTANT_EVENTS.includes(eventType);
  }

  build(
    snapshot: TrackingSnapshotPayload,
    ctx: TrackingContextView,
    _normalizer: TrackingNormalizer,
  ): ProviderPayload | null {
    const eventType =
      snapshot.eventType ?? (snapshot.value !== undefined ? 'Purchase' : undefined);
    const eventName = eventType ? EVENT_NAME_MAP[eventType] : undefined;
    if (!eventType || !eventName) return null;

    const eventId = this.resolveEventId(eventType, snapshot);
    if (!eventId) return null; // no dedup id → refuse to build

    // Business event time (design §4.2) — snapshot.eventTime when captured;
    // fall back to dispatch time only when the snapshot carries none.
    const eventTime = snapshot.eventTime ?? Math.floor(Date.now() / 1000);
    const params = this.buildParams(snapshot, ctx, eventId);

    return {
      eventName,
      eventId,
      eventTime,
      eventType,
      client_id: normalizeGaClientId(ctx.gaClientId) || ctx.externalId,
      // Measurement Protocol takes timestamp_micros at request level
      // (microseconds since epoch), not inside event params.
      timestamp_micros: eventTime * 1_000_000,
      events: [{ name: eventName, params }],
    };
  }

  async send(payload: ProviderPayload, cfg: ProviderConfig): Promise<DispatchResult> {
    const { measurementId, apiSecret } = cfg;
    if (!measurementId || !apiSecret) {
      return {
        ok: false,
        retryable: false,
        httpStatus: 0,
        rawResponse: 'missing measurementId or apiSecret',
      };
    }

    const url =
      `${GA4_MP_COLLECT_URL}?measurement_id=${encodeURIComponent(measurementId)}` +
      `&api_secret=${encodeURIComponent(apiSecret)}`;
    const body = {
      client_id: payload.client_id,
      ...(payload.timestamp_micros
        ? { timestamp_micros: payload.timestamp_micros }
        : {}),
      events: payload.events,
    };

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const rawResponse = sanitizeProviderText(await response.text()).slice(
        0,
        MAX_RAW_RESPONSE_CHARS,
      );

      if (response.ok) {
        return {
          ok: true,
          retryable: false,
          providerEventId: payload.eventId,
          httpStatus: response.status,
          rawResponse,
        };
      }
      const retryable = response.status === 429 || response.status >= 500;
      return {
        ok: false,
        retryable,
        providerEventId: payload.eventId,
        httpStatus: response.status,
        rawResponse,
      };
    } catch (err) {
      // Network error or AbortSignal timeout → safe to retry.
      return {
        ok: false,
        retryable: true,
        providerEventId: payload.eventId,
        rawResponse: (err as Error).message.slice(0, MAX_RAW_RESPONSE_CHARS),
      };
    }
  }

  private buildParams(
    snapshot: TrackingSnapshotPayload,
    ctx: TrackingContextView,
    eventId: string,
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {
      // Canonical EcoMate event id, sent as a custom param so browser and
      // server copies of one logical event can be reconciled in GA4
      // (MP itself has no event-level dedup key; purchase dedup is
      // transaction_id below, EcoMate-side dedup is the snapshot UNIQUE).
      event_id: eventId,
    };
    // Session join: session_id + engagement_time_msec attach the server
    // event to the browser session that produced it (attribution,
    // geography, device). Only sent when a real browser session id was
    // captured — a fabricated one would spawn a phantom session.
    const sessionId = normalizeGaSessionId(ctx.gaSessionId);
    if (sessionId !== undefined) {
      params.session_id = sessionId;
      params.engagement_time_msec = 1;
    }
    if (snapshot.value !== undefined) params.value = snapshot.value;
    if (snapshot.currency) params.currency = snapshot.currency;

    const items = this.buildItems(snapshot);
    if (items.length) {
      params.items = items;
      params.content_type = 'product';
    }
    if (snapshot.search_string) params.search_term = snapshot.search_string;
    if (snapshot.orderId) params.transaction_id = snapshot.orderId;
    return params;
  }

  /** GA4 item shape: item_id/quantity/price from contents, or item_id from content_ids. */
  private buildItems(snapshot: TrackingSnapshotPayload): Record<string, unknown>[] {
    if (snapshot.contents?.length) {
      return snapshot.contents.map((item) => ({
        item_id: item.id,
        quantity: item.quantity,
        ...(item.item_price !== undefined ? { price: item.item_price } : {}),
      }));
    }
    if (snapshot.content_ids?.length) {
      return snapshot.content_ids.map((id) => ({ item_id: id }));
    }
    return [];
  }

  /**
   * Informational dedup id for dispatch bookkeeping. GA4 MP itself has no dedup
   * key — the dispatcher's work-set rule prevents duplicate sends to GA4
   * (design §4.7), so this id is never sent to Google. Uses snapshot.eventId
   * verbatim for consistency with the Meta/TikTok adapters (canonical internal
   * event identity = purchase_{uuid} / refund_{uuid}).
   */
  private resolveEventId(
    _eventType: string,
    snapshot: TrackingSnapshotPayload,
  ): string | undefined {
    return snapshot.eventId;
  }
}

/**
 * The `_ga` cookie value is `GA1.<n>.<clientId1>.<clientId2>`; the
 * Measurement Protocol `client_id` is only the trailing
 * `<clientId1>.<clientId2>` pair. Sending the raw cookie would register a
 * different GA4 user than the browser tag. Already-normalized values pass
 * through unchanged.
 */
export function normalizeGaClientId(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  const parts = value.trim().split('.');
  if (parts.length >= 4 && /^GA\d+$/.test(parts[0])) {
    return parts.slice(-2).join('.');
  }
  return value.trim() || undefined;
}

/** GA4 session ids are positive integers; anything else is not a session. */
export function normalizeGaSessionId(
  value: string | undefined,
): number | undefined {
  if (!value) return undefined;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
