import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  TrackingSettingsDrizzleRepository,
  selectTrackingSettingsRead,
} from './tracking-settings-drizzle.repository';
import { TrackingNormalizer } from './tracking.normalizer';
import {
  META_DESTINATIONS_SETTING_KEY,
  TrackingDestination,
  capturedDestinationRefs,
  resolveMetaDestinations,
} from './destinations';

/**
 * Delivery success policy for a captured event's outbox.
 *
 * The DEFAULT is unchanged from the implicit pre-Step-3 behaviour (`ALL_SENT`): an
 * event is not considered delivered unless every eligible destination took it.
 * What Step 3 fixes is that the policy is now actually RECORDED on the snapshot
 * instead of being re-defaulted at every dispatch (the field existed but was never
 * written). The dispatcher's evaluation also changed so a permanently-failed
 * destination can no longer abort a sibling destination's in-flight retries — see
 * TrackingDispatcherService.advanceOutbox.
 */
export const DEFAULT_SUCCESS_POLICY = 'ALL_SENT';
export const SUCCESS_POLICY_SETTING_KEY = 'tracking_success_policy';

/**
 * GA4 + Microsoft Clarity tenant settings (Boss 2026-12-09: Tracking is one
 * feature group, each platform a separate paid feature; GA4 server-side
 * events are a settings toggle inside the GA4 feature, not a separate flag).
 * Browser ids are public; the GA4 API secret is server-only and must never
 * reach a public config response or a config snapshot.
 */
export const GA4_ENABLED_KEY = 'tracking_ga4_enabled';
export const GA4_MEASUREMENT_ID_KEY = 'tracking_ga4_measurement_id';
export const GA4_API_SECRET_KEY = 'tracking_ga4_api_secret';
export const GA4_SERVER_EVENTS_KEY = 'tracking_ga4_server_events_enabled';
export const CLARITY_ENABLED_KEY = 'tracking_clarity_enabled';
export const CLARITY_PROJECT_ID_KEY = 'tracking_clarity_project_id';
/**
 * Consent banner switch (Boss 2026-12-09): default OFF. When the tenant
 * turns it on in Tracking settings, the storefront shows a consent
 * banner and blocks every tracking script/beacon until the shopper
 * accepts. Absent/'false' = no banner, tracking as configured.
 */
export const CONSENT_REQUIRED_KEY = 'tracking_consent_required';

/**
 * Google Ads conversion settings. `tracking_google_ads_conversion_label`
 * is the PURCHASE label: EcoMate sends Purchase itself (external-site
 * model), so that label must never reach a site/app pre-purchase beacon.
 * The per-event keys below are the pre-purchase labels a companion
 * (Woo plugin / Shopify app) may fire directly from the site for the
 * matching browser event. Each is a separate tenant setting so a
 * merchant can enable only the conversions they created in Google Ads;
 * an absent/blank key means that event simply has no Google Ads
 * conversion (never fall back to the Purchase label).
 */
export const GOOGLE_ADS_CONVERSION_ID_KEY =
  'tracking_google_ads_conversion_id';
export const GOOGLE_ADS_PURCHASE_LABEL_KEY =
  'tracking_google_ads_conversion_label';

/** Pre-purchase event (snake_case, companion shape) → setting key. */
export const GOOGLE_ADS_PRE_PURCHASE_LABEL_KEYS = {
  page_view: 'tracking_google_ads_label_page_view',
  view_content: 'tracking_google_ads_label_view_content',
  add_to_cart: 'tracking_google_ads_label_add_to_cart',
  initiate_checkout: 'tracking_google_ads_label_initiate_checkout',
  add_payment_info: 'tracking_google_ads_label_add_payment_info',
  search: 'tracking_google_ads_label_search',
} as const;

export type GoogleAdsPrePurchaseEvent =
  keyof typeof GOOGLE_ADS_PRE_PURCHASE_LABEL_KEYS;

export type GoogleAdsPrePurchaseLabels = Partial<
  Record<GoogleAdsPrePurchaseEvent, string>
>;

/** Google Ads conversion labels are short URL-safe tokens. */
const GOOGLE_ADS_LABEL_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Resolve raw per-event label settings into the bridge-config `labels`
 * map. Defence in depth for the Purchase rule: a value equal to the
 * stored Purchase label is dropped even if a merchant pasted it into a
 * pre-purchase field, and unknown event keys (above all `purchase`)
 * can never enter the map. Invalid/blank values are dropped, never
 * repaired by guessing.
 */
export function resolveGoogleAdsPrePurchaseLabels(
  raw: Partial<Record<string, string | null | undefined>> | null | undefined,
  purchaseLabel?: string | null,
): GoogleAdsPrePurchaseLabels {
  const out: GoogleAdsPrePurchaseLabels = {};
  if (!raw || typeof raw !== 'object') return out;
  const purchase = purchaseLabel?.trim();
  for (const event of Object.keys(
    GOOGLE_ADS_PRE_PURCHASE_LABEL_KEYS,
  ) as GoogleAdsPrePurchaseEvent[]) {
    const value = raw[event]?.trim();
    if (!value || !GOOGLE_ADS_LABEL_RE.test(value)) continue;
    if (purchase && value === purchase) continue;
    out[event] = value;
  }
  return out;
}

/** GA4 measurement ids look like `G-XXXXXXXXXX` (alphanumeric suffix). */
export function isValidGa4MeasurementId(value: string | null | undefined): boolean {
  return !!value && /^G-[A-Za-z0-9]{4,20}$/.test(value.trim());
}

/** Clarity project ids are short alphanumeric tokens (Settings → Overview). */
export function isValidClarityProjectId(value: string | null | undefined): boolean {
  return !!value && /^[A-Za-z0-9]{6,20}$/.test(value.trim());
}

/** Public (browser-safe) GA4/Clarity config. Null = hidden/unconfigured. */
export interface PublicTrackingPlatforms {
  ga4: { measurementId: string } | null;
  clarity: { projectId: string } | null;
}

@Injectable()
export class TrackingSettingsService {
  private readonly logger = new Logger(TrackingSettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    // Global FeatureFlagsModule provides this in the app; optional so unit
    // tests / standalone construction keep working (absent = no entitlement
    // gate, matching the pre-gating behaviour of the other providers).
    @Optional() private readonly featureFlags?: FeatureFlagsService,
    // Packet42-B dual-path ('tracking.settings-read', flag OFF).
    // TrackingModule already imports DatabaseModule +
    // ClosureFlagsModule; optional so unit construction stays Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    // Packet60-G shadow (OFF): settings-read dual-read.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzle = database
      ? new TrackingSettingsDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzle?: TrackingSettingsDrizzleRepository;

  /** Paid-feature gate; absent service (tests) never blocks. */
  private hasFeature(key: string): boolean {
    return !this.featureFlags || this.featureFlags.canUse(key);
  }

  /**
   * Effective GA4 browser config. Tenant settings win; the legacy env pair
   * (`GA_MEASUREMENT_ID`) keeps working only while the tenant has not made
   * an explicit choice (`tracking_ga4_enabled` absent). An explicit
   * 'false' disables GA4 even when env is set. Returns null when the
   * `integration_ga4` feature is not entitled, disabled, or unconfigured —
   * the storefront then loads no gtag for GA4 (never fake-connected).
   */
  async getGa4BrowserConfig(): Promise<{ measurementId: string } | null> {
    if (!this.hasFeature('integration_ga4')) return null;
    const [enabled, measurementId] = await Promise.all([
      this.get(GA4_ENABLED_KEY, null),
      this.get(GA4_MEASUREMENT_ID_KEY, null),
    ]);
    if (enabled === 'true' && isValidGa4MeasurementId(measurementId)) {
      return { measurementId: measurementId!.trim() };
    }
    if (enabled === null) {
      const envId = this.config.get<string>('GA_MEASUREMENT_ID');
      if (isValidGa4MeasurementId(envId)) return { measurementId: envId!.trim() };
    }
    return null;
  }

  /**
   * GA4 server-side (Measurement Protocol) state: the settings toggle plus
   * credentials. Server events are metered like Meta/TikTok (one
   * TrackingDispatch row per sent event), so the toggle defaults OFF —
   * including for legacy env installs, which previously dispatched
   * offline/refund events whenever env credentials existed. Turning the
   * toggle on is the tenant's explicit opt-in to metered server events.
   */
  async getGa4ServerConfig(): Promise<{
    enabled: boolean;
    measurementId?: string;
    apiSecret?: string;
  }> {
    const [browser, toggle, secretSetting, measurementSetting] =
      await Promise.all([
        this.getGa4BrowserConfig(),
        this.get(GA4_SERVER_EVENTS_KEY, null),
        this.get(GA4_API_SECRET_KEY, null),
        this.get(GA4_MEASUREMENT_ID_KEY, null),
      ]);
    const apiSecret =
      secretSetting?.trim() || this.config.get<string>('GA_API_SECRET') || undefined;
    // Credential resolution is deliberately independent of the enabled /
    // entitlement state: an event captured while GA4 server events were on
    // must still deliver if the tenant disables GA4 before dispatch
    // (disabling is forward-looking, same rule as Meta destinations).
    // `enabled` alone governs whether NEW captures join the work set.
    const measurementId =
      browser?.measurementId ??
      (isValidGa4MeasurementId(measurementSetting)
        ? measurementSetting!.trim()
        : isValidGa4MeasurementId(this.config.get<string>('GA_MEASUREMENT_ID'))
          ? this.config.get<string>('GA_MEASUREMENT_ID')!.trim()
          : undefined);
    return {
      enabled: !!browser && toggle === 'true' && !!apiSecret,
      measurementId,
      apiSecret,
    };
  }

  /**
   * Effective Microsoft Clarity config: entitled (`integration_clarity`) +
   * enabled + a valid project id, otherwise null (script never loads).
   * Clarity is browser-only; there is no server event path.
   */
  async getClarityConfig(): Promise<{ projectId: string } | null> {
    if (!this.hasFeature('integration_clarity')) return null;
    const [enabled, projectId] = await Promise.all([
      this.get(CLARITY_ENABLED_KEY, null),
      this.get(CLARITY_PROJECT_ID_KEY, null),
    ]);
    if (enabled === 'true' && isValidClarityProjectId(projectId)) {
      return { projectId: projectId!.trim() };
    }
    return null;
  }

  /**
   * Per-event Google Ads pre-purchase labels from tenant settings.
   * `purchaseLabel` is passed only so a copy-pasted Purchase label is
   * dropped (see resolveGoogleAdsPrePurchaseLabels); it is never
   * returned. Labels are public conversion identifiers (they fire from
   * the browser), unlike server tokens.
   */
  async getGoogleAdsPrePurchaseLabels(
    purchaseLabel?: string | null,
  ): Promise<GoogleAdsPrePurchaseLabels> {
    const events = Object.keys(
      GOOGLE_ADS_PRE_PURCHASE_LABEL_KEYS,
    ) as GoogleAdsPrePurchaseEvent[];
    const values = await Promise.all(
      events.map((event) =>
        this.get(GOOGLE_ADS_PRE_PURCHASE_LABEL_KEYS[event], null),
      ),
    );
    return resolveGoogleAdsPrePurchaseLabels(
      Object.fromEntries(events.map((event, i) => [event, values[i]])),
      purchaseLabel,
    );
  }

  /** Browser-safe platform config for the public /tracking/config endpoint. */
  async getPublicPlatforms(): Promise<PublicTrackingPlatforms> {
    const [ga4, clarity] = await Promise.all([
      this.getGa4BrowserConfig(),
      this.getClarityConfig(),
    ]);
    return { ga4, clarity };
  }

  /** Read a system setting, falling back to an env var when the setting is absent or unreadable. */
  async get(systemKey: string, envKey: string | null): Promise<string | null> {
    // Packet42-B 'tracking.settings-read' (flag OFF): selection
    // before the try so enabled-but-unwired throws instead of
    // being swallowed into the env fallback below.
    const drizzle = selectTrackingSettingsRead(this.flags, this.drizzle);
    try {
      // Packet60-G shadow (OFF): setting value dual-read
      // compare on the Prisma path (diffs hashed only, raw
      // value never logged — secret-bearing keys funnel
      // through here too); dispatch never dual-executed.
      const prismaLeg = async (): Promise<string | null> =>
        (
          await this.prisma.systemSetting.findFirst({
            where: { key: systemKey },
          })
        )?.value ?? null;
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzle;
      const value = drizzle
        ? await drizzle.repository.settingValue(drizzle.tenantId, systemKey)
        : ((await shadowReadOrNull(
            this.shadow,
            'tracking.settings-read',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.settingValue(tenantId, systemKey)
              : null,
          )) ?? (await prismaLeg()));
      if (value) return value;
    } catch (err) {
      this.logger.warn(`Failed to read setting ${systemKey}: ${err}`);
    }
    if (envKey) return this.config.get(envKey) || null;
    return null;
  }

  async isEnabled(enabledKey: string): Promise<boolean> {
    return (await this.get(enabledKey, null)) === 'true';
  }

  /**
   * Read a boolean setting that defaults to `defaultValue` when absent (unlike
   * isEnabled, which treats an absent key as false). Used for safety guards that
   * are ON by default but can be disabled per server with an explicit 'false'
   * (e.g. the 7-day event-age guard). An env fallback, when provided, is read
   * only when the setting is absent (matching get()).
   */
  async isEnabledOrDefault(
    key: string,
    defaultValue: boolean,
    envKey?: string,
  ): Promise<boolean> {
    const raw = await this.get(key, envKey ?? null);
    return raw === null ? defaultValue : raw === 'true';
  }

  /**
   * test_event_code is honored only when the provider's explicit test-mode flag is set,
   * so a leftover value can never leak into production traffic (design v2 §4.11, fixes D10).
   */
  async getTestEventCode(provider: string): Promise<string | null> {
    const testMode = await this.get(`tracking_${provider}_test_mode`, null);
    if (testMode !== 'true') return null;
    return this.get(`tracking_${provider}_test_code`, null);
  }

  /**
   * Resolve the effective Meta destination list: the configured array when present,
   * otherwise the legacy single-pixel synthesis (Step 3 backward compatibility).
   *
   * This is the ONE place the fallback rule lives — the dispatcher (`buildCfg`) and
   * the public storefront config mapper both call it, so the browser can never
   * initialize a pixel the server does not deliver to.
   *
   * The returned objects contain the SECRET access token. Never serialize the
   * result into an API response, a config snapshot, or a log; project it through
   * `publicMetaDestinations()` for anything browser-facing.
   */
  async getMetaDestinations(): Promise<TrackingDestination[]> {
    const [raw, legacyPixelId, legacyAccessToken] = await Promise.all([
      this.get(META_DESTINATIONS_SETTING_KEY, null),
      this.get('tracking_meta_pixel_id', 'META_PIXEL_ID'),
      this.get('tracking_meta_access_token', 'META_ACCESS_TOKEN'),
    ]);
    return resolveMetaDestinations(raw, legacyPixelId, legacyAccessToken);
  }

  /**
   * Delivery success policy for new captures. Persisted (not re-defaulted at
   * dispatch time) so a policy change is auditable and a replay reproduces the
   * policy the event was captured under.
   */
  async getSuccessPolicy(): Promise<string> {
    return (
      (await this.get(SUCCESS_POLICY_SETTING_KEY, null)) ?? DEFAULT_SUCCESS_POLICY
    );
  }

  /**
   * Capture-time snapshot of the tracking configuration. Stored on the outbox
   * row (`TrackingOutbox.configSnapshot`) so a later relay/dispatch (or replay)
   * can reproduce the providers + destinations + policy the business event was
   * captured under.
   *
   * CAPTURE-TIME SEMANTICS (Step 3): `destinations` is the set of destinations
   * eligible at the moment of capture. A destination disabled afterwards still
   * receives this event (disabling is forward-looking); a destination added
   * afterwards never does (no historical backfill). This mirrors the pre-existing
   * `enabledProviders`-at-capture behaviour.
   *
   * SECURITY: the snapshot is copied verbatim into the durable replay archive, so
   * it must never carry an access token. `capturedDestinationRefs()` emits only
   * destinationId + pixelId + mode.
   *
   * The dispatcher still re-checks provider capability (`supports()`) at dispatch
   * time — this is an audit/replay record, not a lock.
   */
  async buildConfigSnapshot(
    triggerMode?: 'instant' | 'validated' | 'offline' | 'browser',
  ): Promise<Record<string, unknown>> {
    const keys = [
      'tracking_meta_enabled',
      'tracking_tiktok_enabled',
      'tracking_meta_purchase_mode',
      'tracking_meta_validated_status',
      'tracking_tiktok_purchase_mode',
      'tracking_tiktok_validated_status',
      'currency',
    ];
    const [values, metaDestinations, successPolicy, ga4Server] =
      await Promise.all([
        Promise.all(keys.map((key) => this.get(key, null))),
        this.getMetaDestinations(),
        this.getSuccessPolicy(),
        this.getGa4ServerConfig(),
      ]);
    const map = Object.fromEntries(keys.map((key, i) => [key, values[i]]));

    const metaPurchaseMode = map['tracking_meta_purchase_mode'] || 'validated';
    const metaDestinationsAtCapture = capturedDestinationRefs(
      metaDestinations,
      metaPurchaseMode,
    );

    // A provider with no eligible destination is not an enabled provider — the
    // work set must not contain a provider that has nowhere to deliver. This
    // preserves the old behaviour for a legacy install (which always resolves to
    // exactly one destination when a pixel id is set).
    // Per-platform entitlement (Boss 2026-12-09: each tracking platform
    // is a separate paid feature). A configured-but-unentitled platform
    // never joins the capture work set — same rule GA4/Clarity already
    // applied to their browser config. Offline conversions (POS/manual
    // trigger) additionally require the offline_conversion feature on
    // top of the platform feature; without it an offline capture
    // dispatches nowhere (the snapshot is still recorded).
    const offlineBlocked =
      triggerMode === 'offline' && !this.hasFeature('offline_conversion');
    const enabledProviders: string[] = [];
    if (!offlineBlocked) {
      if (
        map['tracking_meta_enabled'] === 'true' &&
        metaDestinationsAtCapture.length > 0 &&
        this.hasFeature('integration_meta')
      )
        enabledProviders.push('meta');
      if (
        map['tracking_tiktok_enabled'] === 'true' &&
        this.hasFeature('integration_tiktok')
      )
        enabledProviders.push('tiktok');
      // GA4 joins the server work set only when the tenant opted in to
      // metered server-side events (settings toggle) with usable credentials.
      // Browser GA4 is flat/unmetered and never appears here. (Its
      // integration_ga4 entitlement is already inside ga4Server.enabled
      // via getGa4BrowserConfig.)
      if (ga4Server.enabled) enabledProviders.push('ga4');
      if (
        this.config.get('GA_ADS_CONVERSION_ID') &&
        this.hasFeature('integration_google_ads')
      )
        enabledProviders.push('google_ads');
    }

    return {
      enabledProviders,
      // Capture-time destination eligibility (token-free). The dispatcher
      // materializes exactly these dispatch rows — never a destination that was
      // added later.
      destinations: enabledProviders.includes('meta')
        ? metaDestinationsAtCapture
        : [],
      successPolicy,
      normalizerVersion: new TrackingNormalizer().version,
      capturedAt: new Date().toISOString(),
      // Single source of truth for currency: the storefront public config and
      // every server-side Purchase capture read the same `currency` setting.
      currency: map['currency'] || 'BDT',
      purchaseModes: {
        meta: metaPurchaseMode,
        tiktok: map['tracking_tiktok_purchase_mode'] || 'validated',
      },
      validatedStatuses: {
        meta: map['tracking_meta_validated_status'] || 'Confirmed',
        tiktok: map['tracking_tiktok_validated_status'] || 'Confirmed',
      },
      // Capture-time GA4 server-events opt-in (no credentials): the
      // dispatcher uses it to allow server Purchase/Refund dispatch with
      // transaction_id dedup against the browser gtag event.
      ga4ServerEvents: ga4Server.enabled,
    };
  }
}
