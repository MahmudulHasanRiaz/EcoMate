import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { EncryptionService } from '../common/encryption.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from '../database';
import {
  ownTrackingSettingValue,
  upsertOwnTrackingSetting,
} from './own-tracking.drizzle';

/** P12-C audit context threaded from the controller (public views). */
export interface OwnTrackingWriteContext {
  actor?: { id: string; role: string };
  before?: unknown;
}

/**
 * EcoMate's OWN product tracking (Boss, 2026-12-09): the SaaS landing
 * page + SaaS console carry the operator's own GA4 / Microsoft Clarity /
 * Meta / TikTok / Google Ads tags, configured in console Settings —
 * never env/Portainer. Unconfigured = no script, no dispatch, no fake
 * "connected" state.
 *
 * Meta + TikTok pixel ids and access tokens are NOT duplicated here:
 * they already live in the `ad_tracking` setting (Settings → Ad
 * tracking, lead dispatch). This module reads them from SettingsService
 * so the operator enters each credential once; the same pixel/token
 * powers the browser pixel, lead CAPI/Events API, and the server relay
 * below. This module's own row (`own_tracking`) holds only what
 * ad_tracking does not: GA4, Clarity, and Google Ads.
 *
 * The GA4 api_secret is encrypted at rest (AES-256-GCM via
 * EncryptionService, same as the SMTP password / ad tokens), is never
 * returned by any read (masked `hasApiSecret` only), and is never
 * logged. It travels only in the server-to-Google Measurement Protocol
 * request URL, per Google's protocol design.
 */
export const OWN_TRACKING_SETTING_KEY = 'own_tracking';

export interface OwnTrackingInternal {
  /**
   * Consent banner on the landing page (Boss 2026-12-09): default OFF.
   * When ON, landing tracking scripts load only after the visitor
   * accepts the banner.
   */
  consentRequired: boolean;
  ga4: { measurementId: string; apiSecret?: string; enabled: boolean };
  clarity: { projectId: string; enabled: boolean };
  googleAds: {
    conversionId: string;
    /** Conversion label for the signup conversion action. */
    signupLabel: string;
    /** Conversion label for the lead conversion action. */
    leadLabel: string;
    enabled: boolean;
  };
}

export interface OwnTrackingPublic {
  ga4: {
    measurementId: string;
    hasApiSecret: boolean;
    /** Browser tag ready: enabled + measurement id. */
    configured: boolean;
    /** Server Measurement Protocol ready: configured + api secret. */
    serverConfigured: boolean;
    enabled: boolean;
  };
  clarity: { projectId: string; configured: boolean; enabled: boolean };
  googleAds: {
    conversionId: string;
    signupLabel: string;
    leadLabel: string;
    configured: boolean;
    enabled: boolean;
  };
  consentRequired: boolean;
  /** Read-only status of the reused ad_tracking credentials. */
  meta: { pixelId: string; hasToken: boolean; enabled: boolean };
  tiktok: { pixelId: string; hasToken: boolean; enabled: boolean };
}

/** Browser-safe ids only — no secret ever leaves through this shape. */
export interface OwnTrackingBrowserConfig {
  ga4MeasurementId: string | null;
  clarityProjectId: string | null;
  googleAdsConversionId: string | null;
  googleAdsSignupLabel: string | null;
  googleAdsLeadLabel: string | null;
  metaPixelId: string | null;
  tiktokPixelId: string | null;
  consentRequired: boolean;
}

export interface OwnTrackingEvent {
  /** Allowlisted event key (see EVENT_MAP). */
  event: string;
  /** Dedup id generated once in the browser, shared browser+server. */
  eventId: string;
  email?: string;
  eventSourceUrl?: string;
  fbp?: string;
  fbc?: string;
  ttclid?: string;
  ttp?: string;
  /** GA4 client_id from the _ga cookie, when the browser has one. */
  ga4ClientId?: string;
  /** True when the browser gtag event already fired (GA4 has no dedup,
   * so the server copy is sent only when the browser copy did not). */
  ga4BrowserFired?: boolean;
  ip?: string;
  userAgent?: string;
}

/**
 * Relay allowlist: only events that actually exist in the product.
 * CompleteRegistration = landing signup wizard success. Lead is NOT
 * relayed — the lead form's server event already flows through
 * ad-dispatch with the same dedup ids; the browser Lead pixel event
 * pairs with it. Purchase/login server events are planned, not wired
 * (no browser checkout success moment exists; billing is manual).
 */
const EVENT_MAP: Record<
  string,
  { meta: string; tiktok: string; ga4: string }
> = {
  CompleteRegistration: {
    meta: 'CompleteRegistration',
    tiktok: 'CompleteRegistration',
    ga4: 'sign_up',
  },
};

export const OWN_TRACKING_EVENTS = Object.keys(EVENT_MAP);

const GA4_ID_RE = /^G-[A-Z0-9]{4,20}$/i;
const ADS_ID_RE = /^AW-[0-9]{5,20}$/i;
const CLARITY_ID_RE = /^[a-z0-9]{6,20}$/i;
const LABEL_RE = /^[A-Za-z0-9_-]{0,60}$/;

function defaults(): OwnTrackingInternal {
  return {
    consentRequired: false,
    ga4: { measurementId: '', enabled: true },
    clarity: { projectId: '', enabled: true },
    googleAds: {
      conversionId: '',
      signupLabel: '',
      leadLabel: '',
      enabled: true,
    },
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}
function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class OwnTrackingService implements OnModuleInit {
  private readonly logger = new Logger(OwnTrackingService.name);
  private config: OwnTrackingInternal = defaults();

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly encryption: EncryptionService,
    private readonly settings: SettingsService,
    // P12-C settings.secret dual-path (flag OFF/unregistered
    // = Prisma below; lazy pool, construction never connects).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private secretEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'settings.secret' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(
        'settings.secret' as PlatformClosureKey,
      )
    );
  }

  secretWritesEnabled(): boolean {
    return this.secretEnabled();
  }

  async onModuleInit(): Promise<void> {
    await this.load();
  }

  private async load(): Promise<void> {
    // P12-C: secret-bearing load under settings.secret /
    // 'settings.secret.read' (system job own-tracking);
    // Prisma fallback when OFF/unregistered. Decrypt-at-load
    // below is unchanged on both paths.
    let stored: unknown = null;
    try {
      if (this.secretEnabled()) {
        stored = await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'own-tracking',
            purpose: 'settings.secret.read' as PlatformPurpose,
            operationClass: 'read',
          }),
          (tx) => ownTrackingSettingValue(tx),
        );
      } else {
        const row = await this.prisma.platformSetting.findUnique({
          where: { key: OWN_TRACKING_SETTING_KEY },
        });
        stored = row?.value ?? null;
      }
    } catch (err) {
      this.logger.warn(
        `PlatformSetting.${OWN_TRACKING_SETTING_KEY} unavailable; ` +
          `own tracking stays unconfigured: ${
            err instanceof Error ? err.message : String(err)
          }`,
      );
      return;
    }
    if (!isRecord(stored)) return;
    const next = defaults();
    next.consentRequired = asBool(stored.consentRequired, false);
    if (isRecord(stored.ga4)) {
      next.ga4.measurementId = asString(stored.ga4.measurementId);
      next.ga4.enabled = asBool(stored.ga4.enabled, true);
      const secret = asString(stored.ga4.apiSecret);
      if (secret) {
        if (EncryptionService.isEncrypted(secret)) {
          try {
            next.ga4.apiSecret = this.encryption.decrypt(secret);
          } catch {
            // Fail closed: an undecryptable secret disables GA4 server
            // dispatch only; never fall back to treating it as plaintext.
            this.logger.warn(
              'Stored GA4 api_secret could not be decrypted; GA4 ' +
                'server dispatch disabled until it is re-entered.',
            );
          }
        } else {
          // Legacy/manual plaintext row: accept for this boot; the next
          // update re-encrypts it (update() always encrypts on store).
          next.ga4.apiSecret = secret;
        }
      }
    }
    if (isRecord(stored.clarity)) {
      next.clarity.projectId = asString(stored.clarity.projectId);
      next.clarity.enabled = asBool(stored.clarity.enabled, true);
    }
    if (isRecord(stored.googleAds)) {
      next.googleAds.conversionId = asString(stored.googleAds.conversionId);
      next.googleAds.signupLabel = asString(stored.googleAds.signupLabel);
      next.googleAds.leadLabel = asString(stored.googleAds.leadLabel);
      next.googleAds.enabled = asBool(stored.googleAds.enabled, true);
    }
    this.config = next;
  }

  /** Operator view: ids + set-indicators, never a secret value. */
  getPublic(): OwnTrackingPublic {
    return this.publicView(this.config);
  }

  private publicView(config: OwnTrackingInternal): OwnTrackingPublic {
    const ad = this.settings.getAdTracking();
    const { ga4, clarity, googleAds } = config;
    return {
      consentRequired: config.consentRequired,
      ga4: {
        measurementId: ga4.measurementId,
        hasApiSecret: Boolean(ga4.apiSecret),
        configured: ga4.enabled && Boolean(ga4.measurementId),
        serverConfigured:
          ga4.enabled && Boolean(ga4.measurementId && ga4.apiSecret),
        enabled: ga4.enabled,
      },
      clarity: {
        projectId: clarity.projectId,
        configured: clarity.enabled && Boolean(clarity.projectId),
        enabled: clarity.enabled,
      },
      googleAds: {
        conversionId: googleAds.conversionId,
        signupLabel: googleAds.signupLabel,
        leadLabel: googleAds.leadLabel,
        configured: googleAds.enabled && Boolean(googleAds.conversionId),
        enabled: googleAds.enabled,
      },
      meta: {
        pixelId: ad.meta?.pixelId ?? '',
        hasToken: ad.meta?.hasToken ?? false,
        enabled: ad.meta?.enabled ?? false,
      },
      tiktok: {
        pixelId: ad.tiktok?.pixelId ?? '',
        hasToken: ad.tiktok?.hasToken ?? false,
        enabled: ad.tiktok?.enabled ?? false,
      },
    };
  }

  /** Public browser config: only enabled + configured ids, else null. */
  getBrowserConfig(): OwnTrackingBrowserConfig {
    const pub = this.getPublic();
    return {
      ga4MeasurementId: pub.ga4.configured ? pub.ga4.measurementId : null,
      clarityProjectId: pub.clarity.configured ? pub.clarity.projectId : null,
      googleAdsConversionId: pub.googleAds.configured
        ? pub.googleAds.conversionId
        : null,
      googleAdsSignupLabel:
        pub.googleAds.configured && pub.googleAds.signupLabel
          ? pub.googleAds.signupLabel
          : null,
      googleAdsLeadLabel:
        pub.googleAds.configured && pub.googleAds.leadLabel
          ? pub.googleAds.leadLabel
          : null,
      metaPixelId:
        pub.meta.enabled && pub.meta.pixelId ? pub.meta.pixelId : null,
      tiktokPixelId:
        pub.tiktok.enabled && pub.tiktok.pixelId ? pub.tiktok.pixelId : null,
      consentRequired: pub.consentRequired,
    };
  }

  /**
   * Partial update. ga4ApiSecret omitted = keep stored secret; empty
   * string clears it. Ids are format-validated so a mistyped id fails
   * loudly in the console instead of silently never firing.
   */
  async update(input: {
    ga4MeasurementId?: string;
    ga4ApiSecret?: string;
    ga4Enabled?: boolean;
    clarityProjectId?: string;
    clarityEnabled?: boolean;
    googleAdsConversionId?: string;
    googleAdsSignupLabel?: string;
    googleAdsLeadLabel?: string;
    googleAdsEnabled?: boolean;
    consentRequired?: boolean;
  }, writeCtx?: OwnTrackingWriteContext): Promise<OwnTrackingPublic> {
    const next: OwnTrackingInternal = {
      consentRequired: this.config.consentRequired,
      ga4: { ...this.config.ga4 },
      clarity: { ...this.config.clarity },
      googleAds: { ...this.config.googleAds },
    };
    if (input.ga4MeasurementId !== undefined) {
      const id = input.ga4MeasurementId.trim().toUpperCase();
      if (id && !GA4_ID_RE.test(id)) {
        throw new BadRequestException(
          'GA4 measurement ID must look like G-XXXXXXXXXX',
        );
      }
      next.ga4.measurementId = id;
    }
    if (input.ga4ApiSecret !== undefined) {
      const secret = input.ga4ApiSecret.trim();
      if (secret.length > 200) {
        throw new BadRequestException(
          'GA4 api_secret must be at most 200 characters',
        );
      }
      next.ga4.apiSecret = secret || undefined;
    }
    if (input.ga4Enabled !== undefined) next.ga4.enabled = input.ga4Enabled;
    if (input.clarityProjectId !== undefined) {
      const id = input.clarityProjectId.trim().toLowerCase();
      if (id && !CLARITY_ID_RE.test(id)) {
        throw new BadRequestException(
          'Clarity project ID must be the alphanumeric id from the Clarity setup snippet',
        );
      }
      next.clarity.projectId = id;
    }
    if (input.clarityEnabled !== undefined) {
      next.clarity.enabled = input.clarityEnabled;
    }
    if (input.googleAdsConversionId !== undefined) {
      const id = input.googleAdsConversionId.trim().toUpperCase();
      if (id && !ADS_ID_RE.test(id)) {
        throw new BadRequestException(
          'Google Ads conversion ID must look like AW-123456789',
        );
      }
      next.googleAds.conversionId = id;
    }
    for (const [field, key] of [
      ['googleAdsSignupLabel', 'signupLabel'],
      ['googleAdsLeadLabel', 'leadLabel'],
    ] as const) {
      const raw = input[field];
      if (raw !== undefined) {
        const label = raw.trim();
        if (!LABEL_RE.test(label)) {
          throw new BadRequestException(
            'Google Ads conversion label contains invalid characters',
          );
        }
        next.googleAds[key] = label;
      }
    }
    if (input.googleAdsEnabled !== undefined) {
      next.googleAds.enabled = input.googleAdsEnabled;
    }
    if (input.consentRequired !== undefined) {
      next.consentRequired = input.consentRequired;
    }

    const stored: Record<string, unknown> = {
      consentRequired: next.consentRequired,
      ga4: {
        measurementId: next.ga4.measurementId,
        enabled: next.ga4.enabled,
        ...(next.ga4.apiSecret
          ? { apiSecret: this.encryption.encrypt(next.ga4.apiSecret) }
          : {}),
      },
      clarity: { ...next.clarity },
      googleAds: { ...next.googleAds },
    };
    if (this.secretEnabled()) {
      // P12-C secret write, D1 audit in-tx with public
      // before/after views only (secret never audited).
      if (!writeCtx?.actor?.id || !writeCtx.actor.role) {
        throw new BadRequestException(
          'Operator identity with role is required for this write',
        );
      }
      const after = this.publicView(next);
      await this.platformDb!.withPlatform(
        mintOperatorContext({
          operatorId: writeCtx.actor.id,
          role: writeCtx.actor.role as PlatformRole,
          purpose: 'settings.secret.write' as PlatformPurpose,
          operationClass: 'write',
        }),
        (tx) => upsertOwnTrackingSetting(tx, stored, new Date()),
        {
          audit: {
            action: 'settings.own-tracking.update',
            entity: 'PlatformSetting',
            entityId: OWN_TRACKING_SETTING_KEY,
            before: writeCtx.before,
            after,
          },
        },
      );
    } else {
      await this.prisma.platformSetting.upsert({
        where: { key: OWN_TRACKING_SETTING_KEY },
        update: { value: stored as never },
        create: { key: OWN_TRACKING_SETTING_KEY, value: stored as never },
      });
    }
    this.config = next;
    return this.getPublic();
  }

  /**
   * Server-side dispatch for one allowlisted event. No-op per platform
   * when unconfigured/disabled. Never throws to the caller: tracking
   * must not break signup. Failures log platform + status only — never
   * a token, secret, or payload.
   */
  async dispatch(input: OwnTrackingEvent): Promise<{ dispatched: string[] }> {
    const names = EVENT_MAP[input.event];
    if (!names) {
      throw new BadRequestException(
        `Unknown tracking event: ${input.event}`,
      );
    }
    const dispatched: string[] = [];
    const ad = this.settings.getAdTrackingInternal();
    const jobs: [string, Promise<void>][] = [];

    const meta = ad.meta;
    if (meta?.enabled && meta.pixelId && meta.accessToken) {
      jobs.push(['meta', this.sendMeta(names.meta, input, meta.pixelId, meta.accessToken)]);
    }
    const tiktok = ad.tiktok;
    if (tiktok?.enabled && tiktok.pixelId && tiktok.accessToken) {
      jobs.push([
        'tiktok',
        this.sendTikTok(names.tiktok, input, tiktok.pixelId, tiktok.accessToken),
      ]);
    }
    const { ga4 } = this.config;
    if (
      ga4.enabled &&
      ga4.measurementId &&
      ga4.apiSecret &&
      input.ga4ClientId &&
      !input.ga4BrowserFired
    ) {
      jobs.push(['ga4', this.sendGa4(names.ga4, input)]);
    }

    const results = await Promise.allSettled(jobs.map(([, job]) => job));
    results.forEach((result, index) => {
      const platform = jobs[index]![0];
      if (result.status === 'fulfilled') {
        dispatched.push(platform);
      } else {
        this.logger.warn(
          `Own-tracking ${platform} dispatch failed: ${
            result.reason instanceof Error
              ? result.reason.message
              : 'unknown error'
          }`,
        );
      }
    });
    return { dispatched };
  }

  private async sendMeta(
    eventName: string,
    input: OwnTrackingEvent,
    pixelId: string,
    accessToken: string,
  ): Promise<void> {
    const userData: Record<string, unknown> = {};
    if (input.email?.includes('@')) {
      userData.em = [sha256(input.email.trim().toLowerCase())];
    }
    if (input.fbp) userData.fbp = input.fbp;
    if (input.fbc) userData.fbc = input.fbc;
    if (input.ip) userData.client_ip_address = input.ip;
    if (input.userAgent) userData.client_user_agent = input.userAgent;
    const event: Record<string, unknown> = {
      event_name: eventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: input.eventId,
      action_source: 'website',
      user_data: userData,
    };
    if (input.eventSourceUrl) event.event_source_url = input.eventSourceUrl;
    const response = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events` +
        `?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: [event] }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error(`Meta CAPI ${response.status}`);
  }

  private async sendTikTok(
    eventName: string,
    input: OwnTrackingEvent,
    pixelId: string,
    accessToken: string,
  ): Promise<void> {
    const user: Record<string, unknown> = {};
    if (input.email?.includes('@')) {
      user.email = sha256(input.email.trim().toLowerCase());
    }
    if (input.ttclid) user.ttclid = input.ttclid;
    if (input.ttp) user.ttp = input.ttp;
    if (input.ip) user.ip = input.ip;
    if (input.userAgent) user.user_agent = input.userAgent;
    const body: Record<string, unknown> = {
      event_source: 'web',
      event_source_id: pixelId,
      data: [
        {
          event: eventName,
          event_time: Math.floor(Date.now() / 1000),
          event_id: input.eventId,
          user,
          ...(input.eventSourceUrl
            ? { page: { url: input.eventSourceUrl } }
            : {}),
        },
      ],
    };
    const response = await fetch(
      'https://business-api.tiktok.com/open_api/v1.3/event/track/',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Access-Token': accessToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const payload: unknown = await response.json().catch(() => null);
    const code =
      isRecord(payload) && typeof payload.code === 'number'
        ? payload.code
        : undefined;
    if (!response.ok || code !== 0) {
      throw new Error(`TikTok Events API ${response.status}`);
    }
  }

  private async sendGa4(
    eventName: string,
    input: OwnTrackingEvent,
  ): Promise<void> {
    const { ga4 } = this.config;
    const response = await fetch(
      'https://www.google-analytics.com/mp/collect' +
        `?measurement_id=${encodeURIComponent(ga4.measurementId)}` +
        `&api_secret=${encodeURIComponent(ga4.apiSecret ?? '')}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: input.ga4ClientId,
          events: [{ name: eventName, params: { method: 'signup' } }],
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) throw new Error(`GA4 MP ${response.status}`);
  }
}
