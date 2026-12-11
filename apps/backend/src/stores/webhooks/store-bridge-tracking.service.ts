/**
 * Store bridge tracking + config — WordPress companion plugin Phase 2.
 *
 * The signed bridge (store-bridge.controller.ts) gains two capabilities:
 *
 *   POST /store-bridge/v1/tracking/events   server-event ingestion
 *   GET  /store-bridge/v1/config            authenticated tenant config
 *     (incl. the tenant's own server tokens for direct pre-purchase sends)
 *
 * Ingestion forwards into the EXISTING tracking pipeline
 * (TrackingCaptureService.capture → outbox → dispatcher → Meta CAPI /
 * TikTok / GA4 / Google Ads adapters). No parallel dispatch path exists:
 * dedup, metering (one TrackingDispatch row per provider event), DLQ and
 * replay all behave exactly as for native storefront events.
 *
 * No-double-count rules (the reason this is not a thin proxy):
 *  1. Browser ↔ server: the plugin MUST send the same deterministic
 *     `eventId` it fired in the browser pixel (Meta/TikTok dedup on
 *     event_name + event_id within their window). eventId is required —
 *     the server never invents one for external events, because an
 *     invented id can never dedup against the browser copy.
 *  2. Server ↔ server: a Purchase/Refund for an order EcoMate already
 *     ingested (idempotencyKey `store:{storeId}:order:{externalId}`) is
 *     canonicalised to `purchase_{orderId}` / `refund_{orderId}` with the
 *     EcoMate order id, so it dedups against the ingest-side capture on
 *     the snapshot eventId UNIQUE + the (tenant, orderId, eventType)
 *     ledger instead of dispatching a second logical Purchase.
 *     Unknown orders use `ext:{storeId}:{externalOrderId}` as the ledger
 *     orderId so two stores of one tenant can never collide on a bare
 *     Woo order number.
 *  3. Order-originated events (Purchase/Refund) obey BR-24: external-store
 *     order tracking is OFF unless the tenant enabled
 *     `tracking_send_external_store_orders`. Pre-order events
 *     (ViewContent/AddToCart/…) are not order-gated, matching
 *     TrackingEligibilityGate.
 *  4. Entitlement: providers are filtered by the tenant's paid tracking
 *     features (integration_meta/tiktok/ga4/google_ads) on top of the
 *     capture-time config snapshot, so a plugin with locally-entered ids
 *     can never mint metered server events for a platform the tenant has
 *     not taken. No eligible provider → no snapshot at all.
 *
 * Consent: the plugin forwards the shopper's opt-out state; an opted-out
 * event is acknowledged and dropped, never captured (mirrors the
 * storefront `ecomate_tracking_optout` guard in TrackingController).
 *
 * Secrets: this service never logs payloads, signatures or secrets. The
 * config endpoint is HMAC-authenticated per store inside the tenant
 * context, so it DOES carry the tenant's own server tokens for direct
 * pre-purchase sends (external-site model) — entitled + enabled platforms
 * only, in `serverCredentials` (canonical) and mirrored into
 * `platforms.*` for the shipped Woo companion shape. Those fields must
 * never reach a public/browser projection; site components keep tokens
 * server-side and enqueue public ids only.
 */
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { PrismaService } from '../../prisma/prisma.service';
import { TrackingCaptureService } from '../../tracking/tracking-capture.service';
import { TrackingContextService } from '../../tracking/tracking-context.service';
import { TrackingSettingsService } from '../../tracking/tracking-settings.service';
import { publicMetaDestinations } from '../../tracking/destinations';
import { synthesizeFbc } from '../../tracking/context-merge';
import { sanitizeTrackingUrl } from '../../tracking/url-sanitize';
import {
  SOURCE_CONFIG_KEYS,
  SOURCE_DEFAULTS,
} from '../../tracking/order-source-policy';
import type { TrackingSnapshotPayload } from '../../tracking/tracking-snapshot.types';
import { normalizeWordpressCompanion } from './store-bridge-companion.service';

/** Browser snake_case names the plugin may send → canonical event types. */
const EVENT_NAME_MAP: Record<string, string> = {
  page_view: 'PageView',
  view_content: 'ViewContent',
  add_to_cart: 'AddToCart',
  add_to_wishlist: 'AddToWishlist',
  initiate_checkout: 'InitiateCheckout',
  add_payment_info: 'AddPaymentInfo',
  purchase: 'Purchase',
  refund: 'Refund',
  search: 'Search',
  complete_registration: 'CompleteRegistration',
  lead: 'Lead',
};

/** Order-originated types gated by BR-24 (external-store policy). */
const ORDER_ORIGINATED = new Set(['Purchase', 'Refund']);

/** Provider → paid tracking feature that must be entitled to dispatch. */
const PROVIDER_FEATURE: Record<string, string> = {
  meta: 'integration_meta',
  tiktok: 'integration_tiktok',
  ga4: 'integration_ga4',
  google_ads: 'integration_google_ads',
};

const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_CONTENT_ITEMS = 100;
/** Meta rejects events older than 7 days; mirror that bound at intake. */
const MAX_EVENT_AGE_SECONDS = 7 * 24 * 60 * 60;
const MAX_EVENT_FUTURE_SECONDS = 5 * 60;

export interface BridgeTrackingResult {
  accepted: boolean;
  /** CAPTURED | DEDUPED when accepted; machine-readable skip reason otherwise. */
  status: string;
  eventId?: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asString(v: unknown, max = 512): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
}

function asNumber(v: unknown): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .map((x) => asString(x, 128))
    .filter((x): x is string => !!x)
    .slice(0, MAX_CONTENT_ITEMS);
  return out.length ? out : undefined;
}

@Injectable()
export class StoreBridgeTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly capture: TrackingCaptureService,
    private readonly settings: TrackingSettingsService,
    private readonly context: TrackingContextService,
    // Global FeatureFlagsModule (tenant entitlement snapshot). Optional so
    // unit construction keeps working; absent = no entitlement filter,
    // matching TrackingSettingsService.hasFeature.
    @Optional() private readonly featureFlags?: FeatureFlagsService,
  ) {}

  private entitled(featureKey: string): boolean {
    return !this.featureFlags || this.featureFlags.canUse(featureKey);
  }

  /** BR-24 external-store order policy (default OFF, fail-closed). */
  async externalStoreOrdersEnabled(): Promise<boolean> {
    const key = SOURCE_CONFIG_KEYS.EXTERNAL_STORE;
    const setting = await this.prisma.systemSetting.findFirst({
      where: { key },
      select: { value: true },
    });
    return setting ? setting.value === 'true' : SOURCE_DEFAULTS.EXTERNAL_STORE;
  }

  /**
   * Capture one signed external event. Caller (controller) has already
   * authenticated the store and entered the tenant context; every read
   * and write here is tenant-scoped by that context (RLS).
   */
  async ingest(
    storeId: string,
    rawBody: unknown,
  ): Promise<BridgeTrackingResult> {
    const body = asRecord(rawBody);
    const eventName = asString(body.eventName, 64) ?? '';
    const eventType = EVENT_NAME_MAP[eventName];
    if (!eventType) {
      throw new BadRequestException(
        `Unknown eventName: ${eventName || '(empty)'}`,
      );
    }
    const suppliedEventId = asString(body.eventId, 128);
    if (!suppliedEventId || !EVENT_ID_RE.test(suppliedEventId)) {
      throw new BadRequestException(
        'eventId is required and must be the deterministic id shared with the browser pixel',
      );
    }

    const consent = asRecord(body.consent);
    if (consent.trackingOptOut === true) {
      return { accepted: false, status: 'opted_out', eventId: suppliedEventId };
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const eventTime = asNumber(body.eventTime) ?? nowSeconds;
    if (
      eventTime < nowSeconds - MAX_EVENT_AGE_SECONDS ||
      eventTime > nowSeconds + MAX_EVENT_FUTURE_SECONDS
    ) {
      return {
        accepted: false,
        status: 'event_time_out_of_window',
        eventId: suppliedEventId,
      };
    }

    // Tracking model §2: the site NEVER fires Purchase — EcoMate sends it
    // (EcoMate order id, tenant timing). A plugin-sent Purchase is
    // acknowledged and dropped, never captured/metered, so a stale plugin
    // cannot double-fire against the EcoMate-sent event.
    if (eventType === 'Purchase') {
      return {
        accepted: false,
        status: 'purchase_sent_by_ecomate_only',
        eventId: suppliedEventId,
      };
    }

    const externalOrderId =
      asString(body.externalOrderId, 64) ??
      asString(asRecord(body.customData).order_id, 64);

    if (ORDER_ORIGINATED.has(eventType)) {
      if (!externalOrderId) {
        throw new BadRequestException(
          'externalOrderId is required for purchase/refund events',
        );
      }
      if (!(await this.externalStoreOrdersEnabled())) {
        return {
          accepted: false,
          status: 'external_store_tracking_disabled',
          eventId: suppliedEventId,
        };
      }
    }

    // Capture-time provider work set, entitlement-filtered. No eligible
    // provider → acknowledge without writing a snapshot that could never
    // dispatch (and without metering anything).
    const configSnapshot = await this.settings.buildConfigSnapshot();
    const providers = (
      Array.isArray(configSnapshot.enabledProviders)
        ? (configSnapshot.enabledProviders as string[])
        : []
    ).filter((p) => {
      const feature = PROVIDER_FEATURE[p];
      return !feature || this.entitled(feature);
    });
    if (providers.length === 0) {
      return {
        accepted: false,
        status: 'no_eligible_provider',
        eventId: suppliedEventId,
      };
    }
    configSnapshot.enabledProviders = providers;

    // Canonicalise order events against EcoMate's own ingest identity so
    // plugin + ingest captures are ONE logical event (see header rule 2).
    let eventId = suppliedEventId;
    let orderId: string | undefined;
    if (ORDER_ORIGINATED.has(eventType) && externalOrderId) {
      const order = await this.prisma.order.findFirst({
        where: {
          idempotencyKey: `store:${storeId}:order:${externalOrderId}`,
        },
        select: { id: true },
      });
      if (order) {
        orderId = order.id;
        eventId = `${eventType === 'Purchase' ? 'purchase' : 'refund'}_${order.id}`;
      } else {
        orderId = `ext:${storeId}:${externalOrderId}`;
      }
    }

    const custom = asRecord(body.customData);
    const user = asRecord(body.userData);
    const ctxId = asString(body.ctxId, 128);
    const shopperIp = asString(user.ip, 64);
    const shopperUa = asString(user.userAgent, 512);
    const url = sanitizeTrackingUrl(asString(user.url, 2048)) ?? undefined;
    const referrer =
      sanitizeTrackingUrl(asString(user.referrer, 2048)) ?? undefined;
    const fbp = asString(user.fbp, 256);
    let fbc = asString(user.fbc, 256);
    if (!fbc && asString(user.fbclid, 512)) {
      fbc = synthesizeFbc(asString(user.fbclid, 512)!);
    }

    const contentsRaw = Array.isArray(custom.contents) ? custom.contents : [];
    const contents = contentsRaw
      .slice(0, MAX_CONTENT_ITEMS)
      .map((item) => {
        const it = asRecord(item);
        const id = asString(it.id, 128);
        if (!id) return null;
        return {
          id,
          quantity: Math.max(1, Math.floor(asNumber(it.quantity) ?? 1)),
          ...(asNumber(it.item_price) !== undefined
            ? { item_price: asNumber(it.item_price) }
            : {}),
          ...(asString(it.name, 256) ? { name: asString(it.name, 256) } : {}),
          ...(asString(it.category, 256)
            ? { category: asString(it.category, 256) }
            : {}),
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);

    const value = asNumber(custom.value);
    const payload: TrackingSnapshotPayload = {
      ...(eventType === 'Purchase' ? { triggerMode: 'browser' as const } : {}),
      ...(value !== undefined && value >= 0 ? { value } : {}),
      currency: asString(custom.currency, 8)?.toUpperCase(),
      content_ids: asStringArray(custom.content_ids),
      content_type:
        custom.content_type === 'product_group' ? 'product_group' : 'product',
      content_name: asString(custom.content_name, 256),
      content_category: asString(custom.content_category, 256),
      ...(contents.length ? { contents } : {}),
      num_items:
        asNumber(custom.num_items) !== undefined
          ? Math.max(0, Math.floor(asNumber(custom.num_items)!))
          : undefined,
      search_string: asString(custom.search_string, 256),
      // Business order id for GA4 transaction_id etc. — the external id the
      // shopper saw, not the ledger orderId above.
      orderId: externalOrderId,
      customer: {
        email: asString(user.email, 320),
        phone: asString(user.phone, 32),
        firstName: asString(user.firstName, 128) ?? asString(user.name, 128),
        lastName: asString(user.lastName, 128),
        city: asString(user.city, 128),
        state: asString(user.state, 128),
        country: asString(user.country, 64),
        zip: asString(user.zip, 32),
      },
      // Frozen identity: the dispatcher prefers this for Purchase, so a
      // dispatch minutes later still carries checkout-time fbp/fbc/ip/ua.
      ...(ORDER_ORIGINATED.has(eventType)
        ? {
            trackingIdentity: {
              ip: shopperIp,
              userAgent: shopperUa,
              url,
              referrer,
              fbp,
              fbc,
              gclid: asString(user.gclid, 512),
              ttclid: asString(user.ttclid, 512),
            },
          }
        : {}),
    };

    const result = await this.capture.capture({
      eventId,
      eventType,
      orderId,
      ctxId,
      eventTime: Math.floor(eventTime),
      actionSource: 'website',
      payload,
      configSnapshot: {
        ...configSnapshot,
        source: 'external_store',
        storeId,
        externalOrderId: externalOrderId ?? null,
        capturedAt: new Date().toISOString(),
        ip: shopperIp,
        userAgent: shopperUa,
      },
    });

    // Pre-order identity lives on TrackingContext (dispatcher reads it by
    // ctxId); fold the plugin journey's identifiers in, best-effort, the
    // same way the browser mirror does. Never fails the capture ack.
    if (ctxId && (fbp || fbc || url || referrer)) {
      void this.context
        .upsertContext(
          ctxId,
          {
            identifiers: { meta: { fbp, ...(fbc ? { fbc } : {}) } },
            url,
            referrer,
          },
          shopperIp ?? '',
          shopperUa ?? '',
        )
        .catch(() => undefined);
    }

    return { accepted: true, status: result.status, eventId };
  }

  /**
   * Authenticated bridge config: public pixel/measurement ids, per-platform
   * entitlement + enabled state, BR-24 server-event policy, consent flag,
   * block messages/rules, and the tenant's own server credentials for
   * direct pre-purchase sends — so the merchant configures once in EcoMate
   * and the plugin/app mirrors only what the tenant is entitled to.
   * Canonical credential shape is `serverCredentials`; the same tokens are
   * mirrored into `platforms.*` (meta.destinations[].accessToken,
   * tiktok.accessToken, ga4.apiSecret, googleAds.conversionId/labels)
   * because Woo companion v0.3.0 shipped reading that shape — both shapes
   * are emitted until consumers move to the canonical one.
   * Read-only: no singleton creation, no writes of any kind.
   */
  async config(storeId: string): Promise<Record<string, unknown>> {
    const [
      metaDestinations,
      metaEnabled,
      tiktokEnabled,
      tiktokPixelCode,
      platforms,
      ga4Server,
      externalOrders,
      consentRequired,
      currency,
      blockSettings,
      tiktokAccessToken,
      metaPurchaseMode,
      tiktokPurchaseMode,
      googleAdsConversionId,
      googleAdsConversionLabel,
    ] = await Promise.all([
      this.settings.getMetaDestinations(),
      this.settings.isEnabled('tracking_meta_enabled'),
      this.settings.isEnabled('tracking_tiktok_enabled'),
      this.settings.get('tracking_tiktok_pixel_code', 'TIKTOK_PIXEL_CODE'),
      this.settings.getPublicPlatforms(),
      this.settings.getGa4ServerConfig(),
      this.externalStoreOrdersEnabled(),
      this.settings.isEnabledOrDefault(
        'tracking_consent_required',
        false,
        'TRACKING_CONSENT_REQUIRED',
      ),
      this.settings.get('currency', null),
      this.prisma.blockSettings.findFirst({
        where: { id: 'singleton' },
        select: { data: true },
      }),
      this.settings.get('tracking_tiktok_access_token', 'TIKTOK_ACCESS_TOKEN'),
      this.settings.get('tracking_meta_purchase_mode', null),
      this.settings.get('tracking_tiktok_purchase_mode', null),
      this.settings.get(
        'tracking_google_ads_conversion_id',
        'GA_ADS_CONVERSION_ID',
      ),
      this.settings.get(
        'tracking_google_ads_conversion_label',
        'GA_ADS_CONVERSION_LABEL',
      ),
    ]);

    const metaEntitled = this.entitled('integration_meta');
    const tiktokEntitled = this.entitled('integration_tiktok');
    const ga4Entitled = this.entitled('integration_ga4');
    const googleAdsEntitled = this.entitled('integration_google_ads');
    const metaOn = metaEntitled && metaEnabled;
    const tiktokOn = tiktokEntitled && tiktokEnabled;
    // Google Ads has no tenant on/off flag yet: entitled + a configured
    // conversion id IS the enabled state (same rule as serverCredentials).
    const googleAdsOn = googleAdsEntitled && !!googleAdsConversionId;
    // Browser destinations (public projection) joined back to their full
    // destination for the server token / test code. Server-only
    // destinations (browserPixelEnabled=false) stay out of this list so
    // older plugins never browser-init them; they are in
    // serverCredentials.meta for consumers that read the canonical shape.
    const metaDestinationsOut = metaOn
      ? publicMetaDestinations(metaDestinations).map((pub) => {
          const full = metaDestinations.find((d) => d.id === pub.id);
          return {
            pixelId: pub.pixelId,
            ...(full?.accessToken ? { accessToken: full.accessToken } : {}),
            ...(full?.testMode && full.testEventCode
              ? { testEventCode: full.testEventCode }
              : {}),
          };
        })
      : [];
    const block = asRecord(blockSettings?.data);
    const messages = asRecord(block.blockMessages);

    return {
      version: 1,
      storeId,
      currency: currency || 'BDT',
      platforms: {
        meta: {
          entitled: metaEntitled,
          enabled: metaOn,
          pixelIds: metaDestinationsOut.map((d) => d.pixelId),
          // Woo companion shape: browser destinations + their server
          // tokens (authenticated response only — never enqueue tokens).
          destinations: metaDestinationsOut,
        },
        tiktok: {
          entitled: tiktokEntitled,
          enabled: tiktokOn,
          pixelCode: tiktokOn ? tiktokPixelCode || null : null,
          accessToken: tiktokOn ? tiktokAccessToken || null : null,
        },
        ga4: {
          entitled: ga4Entitled,
          enabled: !!platforms.ga4,
          measurementId: platforms.ga4?.measurementId ?? null,
          serverEvents: ga4Server.enabled,
          apiSecret:
            ga4Entitled && ga4Server.enabled
              ? (ga4Server.apiSecret ?? null)
              : null,
        },
        clarity: {
          entitled: this.entitled('integration_clarity'),
          enabled: !!platforms.clarity,
          projectId: platforms.clarity?.projectId ?? null,
        },
        googleAds: {
          entitled: googleAdsEntitled,
          enabled: googleAdsOn,
          conversionId: googleAdsOn ? googleAdsConversionId : null,
          // The single stored label is the PURCHASE conversion label
          // (EcoMate-sent); it must never fire pre-purchase on the site.
          // Per-event pre-purchase labels do not exist in settings yet,
          // so `labels` stays empty until they do — nothing invented.
          conversionLabel: googleAdsOn
            ? googleAdsConversionLabel || null
            : null,
          labels: {},
        },
      },
      serverEvents: {
        // BR-24: plugin Purchase/Refund server events are accepted only
        // when the tenant opted external-store orders into tracking.
        externalStoreOrders: externalOrders,
      },
      // External-site tracking model (docs/external-site-tracking-model.md):
      // pre-purchase browser+server events go DIRECT from the site to the
      // platform (not through EcoMate, not metered); Purchase is sent only
      // by EcoMate per tenant timing — the site must suppress it. Config
      // TTL bounds how long a downgraded tenant's site keeps sending.
      externalTracking: {
        model: 'direct_pre_purchase_ecomate_purchase',
        purchaseSender: 'ecomate',
        suppressPurchaseOnSite: true,
        contentId: 'sku',
        configTtlSeconds: 3600,
        purchaseTiming: {
          meta: metaPurchaseMode || 'validated',
          tiktok: tiktokPurchaseMode || 'validated',
        },
      },
      // Server credentials for the site's DIRECT pre-purchase sends.
      // This endpoint is HMAC-authenticated per store inside the tenant
      // context, so tokens are the tenant's own; they are included only
      // for entitled + enabled platforms and rotate by re-pull. NEVER
      // add these to any public/browser config projection.
      serverCredentials: {
        meta: metaOn
          ? metaDestinations
              .filter((d) => d.enabled && !d.removedAt && d.accessToken)
              .map((d) => ({ pixelId: d.pixelId, accessToken: d.accessToken }))
          : [],
        tiktok:
          tiktokOn && tiktokAccessToken
            ? {
                pixelCode: tiktokPixelCode || null,
                accessToken: tiktokAccessToken,
              }
            : null,
        ga4:
          ga4Entitled && ga4Server.enabled
            ? {
                measurementId: ga4Server.measurementId ?? null,
                apiSecret: ga4Server.apiSecret ?? null,
              }
            : null,
        googleAds: googleAdsOn
          ? {
              conversionId: googleAdsConversionId,
              conversionLabel: googleAdsConversionLabel || null,
              labels: {},
            }
          : null,
      },
      consent: { required: consentRequired },
      blocking: {
        messages: {
          orderBlockPhone: asRecord(messages.orderBlockPhone).message ?? null,
          orderBlockIp: asRecord(messages.orderBlockIp).message ?? null,
        },
        phoneOrderRestriction: block.phoneOrderRestriction ?? null,
        ipOrderRestriction: block.ipOrderRestriction ?? null,
      },
      // WordPress companion feature settings (order-restriction mode
      // global/site_only, incomplete capture, phone validation, COD
      // ceiling) — tenant-configured once in EcoMate, plugin mirrors.
      wordpressCompanion: normalizeWordpressCompanion(block),
    };
  }
}
