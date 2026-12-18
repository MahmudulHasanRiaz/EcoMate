import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { EncryptionService } from '../common/encryption.service';
import { DomainConfigService } from '../config/domain-config.service';
import {
  AD_PLATFORMS,
  getAdPlatform,
  isKnownAdPlatform,
} from '../ad-dispatch/ad-platforms';
import {
  DEFAULT_SAAS_SMTP,
  SAAS_SMTP_FREE_ALLOWANCE_MAX,
  type SaasSmtpSettings,
} from '../email-balance/email-balance.utils';
import {
  DEFAULT_SAAS_SMS,
  SAAS_SMS_FREE_ALLOWANCE_MAX,
  type SaasSmsSettings,
} from '../sms-balance/sms-balance.utils';
import {
  SMS_PROVIDERS,
  isPublicHttpsUrl,
  smsEnvOverrides,
  type SmsGatewayPublic,
  type SmsGatewaySettings,
  type SmsProviderId,
} from '../sms-gateway/sms-gateway.types';
import {
  DEFAULT_OAUTH_SETTINGS,
  OAUTH_PROVIDERS,
  buildOAuthCallbackUrl,
  isOAuthProviderConfigured,
  type OAuthProviderId,
  type OAuthProviderSettings,
  type OAuthSettings,
  type OAuthSettingsPublic,
} from './oauth-settings';
import {
  DEFAULT_SHOPIFY_OAUTH_SETTINGS,
  SHOPIFY_OAUTH_SETTING_KEY,
  isShopifyOAuthConfigured,
  type ShopifyOAuthSettings,
  type ShopifyOAuthSettingsPublic,
} from './shopify-oauth-settings';
import {
  DEFAULT_INBOX_CHANNEL_APPS_SETTINGS,
  INBOX_CHANNEL_APPS_SETTING_KEY,
  toInboxChannelAppsPublic,
  validateInboxChannelApps,
  type InboxChannelAppsSettings,
  type InboxChannelAppsSettingsPublic,
} from './inbox-channel-apps';
import {
  DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS,
  MARKETING_ATTRIBUTION_APPS_SETTING_KEY,
  MARKETING_ATTRIBUTION_SECRET_FIELDS,
  toMarketingAttributionAppsPublic,
  validateMarketingAttributionApps,
  type MarketingAttributionAppsSettings,
  type MarketingAttributionAppsSettingsPublic,
} from './marketing-attribution-apps';
import { LeadStatus } from '../generated/prisma/client';
import {
  DEFAULT_ORGANIZATION_LIMIT,
  ORGANIZATION_LIMIT_SETTING_KEY,
  parseOrganizationLimitSetting,
} from '../internal/organization-limit';
import {
  DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS,
  parsePlatformMediaRetentionMonths,
  RETENTION_SETTING_KEY,
} from '../retention/retention';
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
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  NON_SECRET_SETTING_KEYS,
  SECRET_SETTING_KEYS,
  nonSecretSettingValue,
  secretSettingValue,
  upsertNonSecretSetting,
  upsertSecretSetting,
} from './settings.drizzle';

/**
 * P4-D settings.writes audit context, threaded from the controller
 * (which owns the before-view + action name). When present and the
 * closure is on, store() writes + audits in one tx (D1) and the
 * controller skips its AuditService.record — exactly one row.
 * `after` overrides the stored value when the public view differs
 * (organization-limit source); landing's after is the stored shape
 * (no seoIndexingSource) — pinned audit-content divergence.
 */
export interface SettingsWriteContext {
  actor?: { id: string; role: string };
  action: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
}
import {
  BRANDING_IMAGE_MAX_LENGTH,
  isBrandingImageUrl,
} from './branding-url';

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass?: string;
  from: string;
  /** Display name for outgoing mail ("EcoMate" in "EcoMate <a@b>"). Split
   * out of the legacy combined `from` value (StackMate apply round). */
  fromName: string;
}

export interface SmtpSettingsPublic {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  fromName: string;
  configured: boolean;
  /** Where the effective config comes from: env wins when set, else the stored setting. */
  source: 'env' | 'setting' | 'none';
}

/**
 * What happens when a trial-plan trial ends (trial-end design 2026-11-22).
 * grace_then_suspend: PAST_DUE + grace window (shop stays up), then the
 * existing suspend/cancel jobs take over. suspend_immediately: the tenant
 * is suspended at trial end with no grace and no invoice — the hub still
 * works from the suspended state, so conversion remains possible.
 */
export type TrialEndPolicy = 'grace_then_suspend' | 'suspend_immediately';

export const TRIAL_END_POLICIES: TrialEndPolicy[] = [
  'grace_then_suspend',
  'suspend_immediately',
];

export interface TrialSettings {
  trialDays: number;
  graceDays: number;
  /**
   * Add-on slugs a new trial includes on top of the trial package's
   * own features/limits. Trial is a normal free package (Boss
   * 2026-12-13): null or [] = no extra add-ons — the package config
   * alone decides entitlements, no hardcoded full-product attach.
   * A list attaches exactly those slugs (trial-granted, never billed
   * until confirmed). Changing this affects NEW signups only;
   * existing trials are untouched.
   */
  trialAddOnSlugs: string[] | null;
  trialEndPolicy: TrialEndPolicy;
  /**
   * F4 verification requirements (2C): signup MUST start with no
   * card, and the signup email MUST be verified when this is true
   * (the default). The phone toggle is the future SMS-verification
   * switch: it exists and is honoured — when true, provisioning
   * requires a verified phone too, and fails closed while the SMS
   * integration is not yet available (no silent unverified trial).
   */
  requireEmailVerification: boolean;
  requirePhoneVerification: boolean;
}

/**
 * Billing enforcement settings (2C), stored under `billing_settings`:
 * - minDepositBdt: minimum flexible deposit (G12). The ৳2,000 seed is
 *   the SUGGESTED default-minimum, changeable in console; the tenant
 *   may deposit any amount at or above it.
 * - refundPolicy: multi-year early-termination refunds (G7/G8). NO
 *   refund by default (enabled: false); IF a policy + period is ever
 *   configured, refund requests go through operator review.
 * - posGraceOrders: default C2b POS grace (max extra POS orders after
 *   prepaid quota end). A plan's blocking.posGraceOrders overrides
 *   this per-plan; the storefront never blocks (C2c).
 */
export interface RefundPolicySettings {
  enabled: boolean;
  /** Refund window in days from the commitment start; null = unset. */
  periodDays: number | null;
}

export interface BillingSettings {
  minDepositBdt: number;
  refundPolicy: RefundPolicySettings;
  posGraceOrders: number;
}

export const DEFAULT_MIN_DEPOSIT_BDT = 2000;
export const DEFAULT_POS_GRACE_ORDERS = 10;

/**
 * Media retention settings (Slice 3, 2026-12-07), stored under the
 * `retention_settings` PlatformSetting row:
 * - platformMediaRetentionMonths: how long platform-owned media (the
 *   console media library) is kept before the cleanup job deletes it.
 *   Tenant media is NOT set here: tenant retention resolves per tenant
 *   (override > plan > 30-day default) — see retention/retention.ts.
 */
export interface RetentionSettings {
  platformMediaRetentionMonths: number;
}

export const DEFAULT_RETENTION: RetentionSettings = {
  platformMediaRetentionMonths: DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS,
};

export const DEFAULT_BILLING: BillingSettings = {
  minDepositBdt: DEFAULT_MIN_DEPOSIT_BDT,
  refundPolicy: { enabled: false, periodDays: null },
  posGraceOrders: DEFAULT_POS_GRACE_ORDERS,
};

export interface TaxSettings {
  ratePercent: number;
  label: string;
  inclusive: boolean;
}

export interface BrandingSettings {
  platformName: string;
  supportEmail: string;
  logoUrl: string;
  faviconUrl: string;
}

export interface MaintenanceSettings {
  enabled: boolean;
  message: string;
}

/**
 * Public landing behaviour (Batch 1, items 2 + 5). defaultLocale is the
 * locale a first-time visitor sees; seoIndexingEnabled is the
 * search-engine kill-switch (off = robots disallows all, no sitemap,
 * noindex meta). seoIndexingSource discloses where the effective
 * indexing value comes from: SEO_INDEXING_ENABLED env wins when set
 * (staging deploys set it false), else the stored setting.
 */
export interface LandingSettings {
  defaultLocale: 'en' | 'bn';
  seoIndexingEnabled: boolean;
  seoIndexingSource: 'env' | 'setting';
}

/**
 * Per-platform ad tracking config (CMS batch 2, item 21). One config
 * per platform id (meta, tiktok, …): the pixel/dataset id, the
 * Conversions/Events API access token (ENCRYPTED at rest like the SMTP
 * password, never returned in plaintext reads), the dispatch mode, the
 * LeadStatus that fires a validated-mode dispatch, and the event name.
 * Stored as one PlatformSetting row (`ad_tracking`), keyed by platform.
 */
export type AdTrackingMode = 'instant' | 'validated';

export interface AdPlatformSettingsInternal {
  pixelId: string;
  /** Decrypted access token — internal only, never serialized. */
  accessToken?: string;
  mode: AdTrackingMode;
  triggerStatus: string;
  eventName: string;
  enabled: boolean;
}

export interface AdPlatformSettingsPublic {
  pixelId: string;
  /** A token is stored (the value itself is never returned). */
  hasToken: boolean;
  /** Ready to dispatch: enabled + pixel id + token. */
  configured: boolean;
  mode: AdTrackingMode;
  triggerStatus: string;
  eventName: string;
  enabled: boolean;
}

export type AdTrackingSettingsInternal = Record<
  string,
  AdPlatformSettingsInternal
>;
export type AdTrackingSettingsPublic = Record<
  string,
  AdPlatformSettingsPublic
>;

export interface AllSettings {
  smtp: SmtpSettingsPublic;
  trial: TrialSettings;
  tax: TaxSettings;
  branding: BrandingSettings;
  maintenance: MaintenanceSettings;
  landing: LandingSettings;
  saasSmtp: SaasSmtpSettings;
  smsGateway: SmsGatewayPublic;
  saasSms: SaasSmsSettings;
  adTracking: AdTrackingSettingsPublic;
  /** Platform OAuth providers (Google/GitHub/Facebook) — the `oauth` row. */
  oauth: OAuthSettingsPublic;
  /** Shopify OAuth app (one-click store connect) — the `shopify_oauth` row. */
  shopifyOAuth: ShopifyOAuthSettingsPublic;
  /** Unified Inbox channel apps — the `inbox_channel_apps` row. */
  inboxChannelApps: InboxChannelAppsSettingsPublic;
  /** Marketing Attribution platform apps — the `marketing_attribution_apps` row. */
  marketingAttributionApps: MarketingAttributionAppsSettingsPublic;
  /** Max organizations per user (D12) — the `organization_limit` row. */
  organizationLimit: { limit: number; source: 'setting' | 'default' };
  /** Billing enforcement settings (2C) — the `billing_settings` row. */
  billing: BillingSettings;
  /**
   * Media retention settings (Slice 3) — the `retention_settings` row.
   * Only the platform's own media retention (months) lives here; tenant
   * retention resolves per tenant (override > plan > 30-day default).
   */
  retention: RetentionSettings;
}

export const DEFAULT_TRIAL_DAYS = 14;
export const DEFAULT_GRACE_DAYS = 7;

const DEFAULT_TRIAL: TrialSettings = {
  trialDays: DEFAULT_TRIAL_DAYS,
  graceDays: DEFAULT_GRACE_DAYS,
  trialAddOnSlugs: null,
  trialEndPolicy: 'grace_then_suspend',
  requireEmailVerification: true,
  requirePhoneVerification: false,
};

const DEFAULT_TAX: TaxSettings = {
  ratePercent: 0,
  label: '',
  inclusive: false,
};

const DEFAULT_BRANDING: BrandingSettings = {
  platformName: 'EcoMate',
  supportEmail: '',
  logoUrl: '',
  faviconUrl: '',
};

const DEFAULT_MAINTENANCE: MaintenanceSettings = {
  enabled: false,
  message: '',
};

const DEFAULT_LANDING: LandingSettings = {
  defaultLocale: 'en',
  seoIndexingEnabled: true,
  seoIndexingSource: 'setting',
};

/** Default trigger status for validated-mode dispatch (a warm lead). */
export const DEFAULT_AD_TRIGGER_STATUS = 'QUALIFIED';

/** Fresh default config for one platform (unconfigured: no id/token). */
export function defaultAdPlatform(
  platformId: string,
): AdPlatformSettingsInternal {
  return {
    pixelId: '',
    accessToken: undefined,
    mode: 'instant',
    triggerStatus: DEFAULT_AD_TRIGGER_STATUS,
    eventName: getAdPlatform(platformId)?.defaultEventName ?? 'Lead',
    enabled: true,
  };
}

function defaultAdTracking(): AdTrackingSettingsInternal {
  const out: AdTrackingSettingsInternal = {};
  for (const platform of AD_PLATFORMS) {
    out[platform.id] = defaultAdPlatform(platform.id);
  }
  return out;
}

/** Defensive parse of one stored platform row (bad fields → defaults). */
function parseAdPlatformRow(
  platformId: string,
  row: Record<string, unknown>,
): AdPlatformSettingsInternal {
  const fallback = defaultAdPlatform(platformId);
  const mode = row.mode === 'validated' ? 'validated' : 'instant';
  const triggerStatus =
    typeof row.triggerStatus === 'string' &&
    (Object.values(LeadStatus) as string[]).includes(row.triggerStatus)
      ? row.triggerStatus
      : fallback.triggerStatus;
  const eventName =
    typeof row.eventName === 'string' && row.eventName.trim()
      ? row.eventName.trim()
      : fallback.eventName;
  return {
    pixelId: asString(row.pixelId),
    accessToken: asString(row.accessToken) || undefined,
    mode,
    triggerStatus,
    eventName,
    enabled: asBoolean(row.enabled, true),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Split a legacy combined "Name <email>" from-value into its parts.
 * Pre-fromName settings (and SMTP_FROM / PLATFORM_MAIL_FROM env vars)
 * stored the display name inside `from`; parsing on read keeps those
 * rows working — and validatable, since validateSmtp requires a bare
 * email — without a migration. A bare email returns { name: '', email }.
 * The name is stripped of `"` / `<` / `>` so it can be safely quoted
 * back into a header by the mail service.
 */
export function splitFrom(value: string): { name: string; email: string } {
  const match = value.match(
    /^\s*(?:"?([^"<>]*)"?\s*)?<([^<>@\s]+@[^<>@\s]+)>\s*$/,
  );
  if (match) {
    return {
      name: (match[1] ?? '').trim().replace(/^"|"$/g, ''),
      email: match[2],
    };
  }
  return { name: '', email: value.trim() };
}

/** Max sender-name length (DTO + service agree). */
export const SMTP_FROM_NAME_MAX_LENGTH = 100;

/**
 * Whether a STORED sms_gateway row alone is usable (env overrides are
 * layered on top by SmsGatewayService). UmmahHostBD is never usable —
 * its API docs are pending, so the adapter refuses every send.
 */
function isStoredSmsGatewayConfigured(cfg: SmsGatewaySettings): boolean {
  switch (cfg.provider) {
    case 'mimsms':
      return Boolean(cfg.apiKey?.trim() && cfg.username?.trim() && cfg.senderId?.trim());
    case 'bulksmsbd':
      return Boolean(cfg.apiKey?.trim() && cfg.senderId?.trim());
    case 'automas':
      return Boolean(cfg.apiKey?.trim() && cfg.senderId?.trim() && cfg.endpoint?.trim());
    case 'ummahhostbd':
      return false;
    default:
      return false;
  }
}

/** Empty clears the value; a non-empty value must be an http(s) URL or a data:image/* URL. */
function assertImageUrl(value: string, field: string): void {
  if (!value) return;
  if (!isBrandingImageUrl(value)) {
    throw new BadRequestException(
      `${field} must be an http(s) URL or a data:image/* URL no longer than ${BRANDING_IMAGE_MAX_LENGTH} characters`,
    );
  }
}

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly logger = new Logger(SettingsService.name);
  private smtp!: SmtpSettingsPublic & { pass?: string };
  private trial: TrialSettings = { ...DEFAULT_TRIAL };
  private tax: TaxSettings = { ...DEFAULT_TAX };
  private branding: BrandingSettings = { ...DEFAULT_BRANDING };
  private maintenance: MaintenanceSettings = { ...DEFAULT_MAINTENANCE };
  private landing: LandingSettings = { ...DEFAULT_LANDING };
  private saasSmtp: SaasSmtpSettings = {
    ...DEFAULT_SAAS_SMTP,
    expiry: { ...DEFAULT_SAAS_SMTP.expiry },
  };
  /**
   * Stored SMS gateway config (decrypted apiKey held in memory, same
   * posture as the SMTP password). The effective config the gateway
   * service uses merges this with env overrides (see SmsGatewayService).
   */
  private smsGateway: SmsGatewaySettings = { provider: null };
  private saasSms: SaasSmsSettings = {
    ...DEFAULT_SAAS_SMS,
    expiry: { ...DEFAULT_SAAS_SMS.expiry },
  };
  /**
   * Stored OAuth provider config (decrypted clientSecrets held in
   * memory, same posture as the SMTP password and the SMS gateway
   * apiKey). The auth service reads the same row through
   * GET /internal/settings/oauth; a change takes effect there only
   * after an auth-service restart (Better Auth holds provider config
   * in the auth instance — it cannot hot-reload).
   */
  private oauth: OAuthSettings = {
    google: { ...DEFAULT_OAUTH_SETTINGS.google },
    github: { ...DEFAULT_OAUTH_SETTINGS.github },
    facebook: { ...DEFAULT_OAUTH_SETTINGS.facebook },
  };
  /**
   * Stored Shopify OAuth app config (decrypted clientSecret held in
   * memory, same posture as the OAuth provider secrets). The tenant
   * backend reads it through GET /internal/settings/shopify-oauth.
   * `shopifyOAuthStored` distinguishes "no console row yet" (backend
   * may fall back to the legacy env vars during migration) from a
   * saved-but-disabled row (authoritative: one-click connect off).
   */
  private shopifyOAuth: ShopifyOAuthSettings = {
    ...DEFAULT_SHOPIFY_OAUTH_SETTINGS,
  };
  private shopifyOAuthStored = false;
  /**
   * Stored Unified Inbox channel-app config (decrypted secrets held in
   * memory, same posture as the Shopify clientSecret). The tenant
   * backend reads it through GET /internal/settings/inbox-channel-apps.
   * `inboxChannelAppsStored` distinguishes "no console row yet" from a
   * saved-but-disabled row (authoritative: channel connect off).
   */
  private inboxChannelApps: InboxChannelAppsSettings = {
    meta: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.meta },
    whatsapp: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.whatsapp },
    tiktok: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.tiktok },
  };
  private inboxChannelAppsStored = false;
  /**
   * Stored Marketing Attribution platform-app config (decrypted
   * secrets held in memory, same posture as the inbox channel-app
   * secrets). The tenant backend reads it through
   * GET /internal/settings/marketing-attribution-apps.
   * `marketingAttributionAppsStored` distinguishes "no console row
   * yet" from a saved-but-disabled row (authoritative: that provider
   * connect is off). Each provider toggles independently.
   */
  private marketingAttributionApps: MarketingAttributionAppsSettings = {
    meta: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.meta },
    google: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.google },
    tiktok: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.tiktok },
  };
  private marketingAttributionAppsStored = false;
  private adTracking: AdTrackingSettingsInternal = defaultAdTracking();
  /**
   * Organization limit (D12) — cached like every other setting (loaded
   * at boot, refreshed on update). The auth service reads the same row
   * directly through GET /internal/settings/organization-limit, so a
   * change takes effect there without a restart; a direct DB edit of
   * the row (bypassing this API) shows here only after a restart.
   */
  private organizationLimit: { limit: number; source: 'setting' | 'default' } = {
    limit: DEFAULT_ORGANIZATION_LIMIT,
    source: 'default',
  };
  /** Billing enforcement settings (2C) — cached like every other setting. */
  private billing: BillingSettings = {
    ...DEFAULT_BILLING,
    refundPolicy: { ...DEFAULT_BILLING.refundPolicy },
  };
  /** Media retention settings (Slice 3) — cached like every other setting. */
  private retention: RetentionSettings = { ...DEFAULT_RETENTION };

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly encryption: EncryptionService,
    // Optional so existing 2-arg constructions (specs) keep compiling;
    // the module always provides it (SettingsModule imports
    // DomainConfigModule). Without it the OAuth redirect URIs are empty
    // (unit tests only — production always derives the central host).
    @Optional() private readonly domainConfig?: DomainConfigService,
    // Platform P3-D dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator registers the 'settings.reads' closure /
    // 'settings.read' purpose (registry + purpose tables + env).
    // SQL path serves ONLY allowlisted non-secret keys — see
    // settings.drizzle.ts; secret-bearing keys stay Prisma-pinned.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('settings.reads' as never)
    );
  }

  /**
   * P4-D settings.writes: true only for allowlisted non-secret keys
   * with the closure on (coordinator registers 'settings.writes' +
   * 'settings.write' purpose, SUPERADMIN-only per controller guard).
   * Secret-bearing keys always stay Prisma-pinned.
   */
  writesEnabledFor(key: string): boolean {
    return !!(
      NON_SECRET_SETTING_KEYS.has(key) &&
      this.platformDb &&
      this.closureFlags?.isEnabled('settings.writes' as never)
    );
  }

  /**
   * P12-C settings.secret: secret-key read/write legs under
   * strict purposes settings.secret.read/.write (unregistered —
   * registry guard keeps Prisma until coordinator registers
   * closure+purposes+env OFF). Audit payloads never carry the
   * stored value (public before view / presence only).
   */
  private secretEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      'settings.secret' in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled('settings.secret' as PlatformClosureKey)
    );
  }

  secretWritesEnabledFor(key: string): boolean {
    return SECRET_SETTING_KEYS.has(key) && this.secretEnabled();
  }

  async onModuleInit() {
    await this.loadAll();
  }

  getAll(): AllSettings {
    const { pass: _pass, ...smtp } = this.smtp;
    return {
      smtp,
      trial: this.getTrialDefaults(),
      tax: { ...this.tax },
      branding: { ...this.branding },
      maintenance: { ...this.maintenance },
      landing: { ...this.landing },
      saasSmtp: this.getSaasSmtp(),
      smsGateway: this.getSmsGatewayPublic(),
      saasSms: this.getSaasSms(),
      oauth: this.getOAuthPublic(),
      shopifyOAuth: this.getShopifyOAuthPublic(),
      inboxChannelApps: this.getInboxChannelAppsPublic(),
      marketingAttributionApps: this.getMarketingAttributionAppsPublic(),
      adTracking: this.getAdTracking(),
      organizationLimit: this.getOrganizationLimit(),
      billing: this.getBillingSettings(),
      retention: this.getRetentionSettings(),
    };
  }

  /** Full effective SMTP config (including the password) for the mail service. Null when unconfigured. */
  getSmtp(): SmtpSettings | null {
    if (!this.smtp.configured) return null;
    return {
      host: this.smtp.host,
      port: this.smtp.port,
      secure: this.smtp.secure,
      user: this.smtp.user,
      pass: this.smtp.pass,
      from: this.smtp.from,
      fromName: this.smtp.fromName,
    };
  }

  getSmtpPublic(): SmtpSettingsPublic {
    const { pass: _pass, ...smtp } = this.smtp;
    return smtp;
  }

  getTrialDefaults(): TrialSettings {
    return {
      ...this.trial,
      trialAddOnSlugs: this.trial.trialAddOnSlugs
        ? [...this.trial.trialAddOnSlugs]
        : null,
    };
  }

  /** Billing enforcement settings (2C) — a deep copy. */
  getBillingSettings(): BillingSettings {
    return {
      ...this.billing,
      refundPolicy: { ...this.billing.refundPolicy },
    };
  }

  /** Update billing enforcement settings (2C). Validated + persisted. */
  async updateBillingSettings(input: {
    minDepositBdt?: number;
    refundPolicy?: { enabled?: boolean; periodDays?: number | null };
    posGraceOrders?: number;
  }, writeCtx?: SettingsWriteContext): Promise<BillingSettings> {
    const next: BillingSettings = {
      minDepositBdt: input.minDepositBdt ?? this.billing.minDepositBdt,
      refundPolicy: {
        enabled:
          input.refundPolicy?.enabled ?? this.billing.refundPolicy.enabled,
        periodDays:
          input.refundPolicy?.periodDays !== undefined
            ? input.refundPolicy.periodDays
            : this.billing.refundPolicy.periodDays,
      },
      posGraceOrders: input.posGraceOrders ?? this.billing.posGraceOrders,
    };
    if (
      typeof next.minDepositBdt !== 'number' ||
      !Number.isFinite(next.minDepositBdt) ||
      next.minDepositBdt < 0
    ) {
      throw new BadRequestException(
        'minDepositBdt must be a non-negative number',
      );
    }
    if (
      next.refundPolicy.periodDays !== null &&
      (!Number.isInteger(next.refundPolicy.periodDays) ||
        next.refundPolicy.periodDays < 0 ||
        next.refundPolicy.periodDays > 3650)
    ) {
      throw new BadRequestException(
        'refundPolicy.periodDays must be null or an integer between 0 and 3650',
      );
    }
    if (
      !Number.isInteger(next.posGraceOrders) ||
      next.posGraceOrders < 0 ||
      next.posGraceOrders > 10000
    ) {
      throw new BadRequestException(
        'posGraceOrders must be an integer between 0 and 10000',
      );
    }
    await this.store('billing_settings', next, writeCtx);
    this.billing = next;
    return this.getBillingSettings();
  }

  getRetentionSettings(): RetentionSettings {
    return { ...this.retention };
  }

  /** Update platform media retention (months, 1–120). Validated + persisted. */
  async updateRetentionSettings(input: {
    platformMediaRetentionMonths?: number;
  }, writeCtx?: SettingsWriteContext): Promise<RetentionSettings> {
    const next: RetentionSettings = {
      platformMediaRetentionMonths:
        input.platformMediaRetentionMonths ??
        this.retention.platformMediaRetentionMonths,
    };
    if (
      parsePlatformMediaRetentionMonths(next.platformMediaRetentionMonths) ===
      null
    ) {
      throw new BadRequestException(
        'platformMediaRetentionMonths must be an integer between 1 and 120',
      );
    }
    await this.store(RETENTION_SETTING_KEY, next, writeCtx);
    this.retention = next;
    return this.getRetentionSettings();
  }

  getTax(): TaxSettings {
    return { ...this.tax };
  }

  getBranding(): BrandingSettings {
    return { ...this.branding };
  }

  getMaintenance(): MaintenanceSettings {
    return { ...this.maintenance };
  }

  isMaintenanceEnabled(): boolean {
    return this.maintenance.enabled;
  }

  getLanding(): LandingSettings {
    return { ...this.landing };
  }

  /** SaaS SMTP rate + free allowance + expiry settings (§3). A deep copy — callers must not mutate the cached row. */
  getSaasSmtp(): SaasSmtpSettings {
    return {
      ...this.saasSmtp,
      expiry: { ...this.saasSmtp.expiry },
    };
  }

  /**
   * Full stored SMS gateway config (INCLUDING the decrypted apiKey) for
   * the gateway service. Never expose via an API — the controller uses
   * getSmsGatewayPublic(). Deep copy.
   */
  getSmsGateway(): SmsGatewaySettings {
    return { ...this.smsGateway };
  }

  /**
   * Public SMS gateway view: the apiKey is replaced by `hasApiKey` (the
   * key value NEVER leaves this service via this getter) and
   * `configured` says whether the stored row alone is usable (env
   * overrides are layered by SmsGatewayService.getEffectiveConfig).
   */
  getSmsGatewayPublic(): SmsGatewayPublic {
    const cfg = this.smsGateway;
    return {
      provider: cfg.provider,
      hasApiKey: Boolean(cfg.apiKey?.trim()),
      hasUsername: Boolean(cfg.username?.trim()),
      senderId: cfg.senderId ?? null,
      endpoint: cfg.endpoint ?? null,
      configured: isStoredSmsGatewayConfigured(cfg),
      envOverrides: smsEnvOverrides(),
    };
  }

  /**
   * Full stored OAuth config (INCLUDING the decrypted clientSecrets)
   * for the auth service (GET /internal/settings/oauth). Never expose
   * via a console API — the controller uses getOAuthPublic(). Deep copy.
   */
  getOAuth(): OAuthSettings {
    return {
      google: { ...this.oauth.google },
      github: { ...this.oauth.github },
      facebook: { ...this.oauth.facebook },
    };
  }

  /**
   * Public OAuth view: each clientSecret is replaced by
   * `hasClientSecret` (the secret value NEVER leaves this service via
   * this getter) and `configured` says whether the stored row alone is
   * usable (env overrides are layered by the auth-service loader).
   * `redirectUris` is the exact callback URI to register in each
   * provider's app, derived from the central auth host.
   */
  getOAuthPublic(): OAuthSettingsPublic {
    const authHost = this.getCentralAuthHost();
    const providers = {} as Record<
      OAuthProviderId,
      OAuthSettingsPublic['providers'][OAuthProviderId]
    >;
    const redirectUris = {} as Record<OAuthProviderId, string>;
    for (const provider of OAUTH_PROVIDERS) {
      const cfg = this.oauth[provider];
      providers[provider] = {
        enabled: cfg.enabled,
        hasClientId: Boolean(cfg.clientId?.trim()),
        hasClientSecret: Boolean(cfg.clientSecret?.trim()),
        configured: isOAuthProviderConfigured(cfg),
        // Presence only (never values): the auth-service loader
        // prefers a complete env pair over the stored credentials.
        envOverride: Boolean(
          (process.env[`AUTH_${provider.toUpperCase()}_ID`] ?? '').trim() &&
            (process.env[`AUTH_${provider.toUpperCase()}_SECRET`] ?? '').trim(),
        ),
      };
      redirectUris[provider] = authHost
        ? buildOAuthCallbackUrl(authHost, provider)
        : '';
    }
    return { providers, redirectUris };
  }

  /**
   * Full stored Shopify OAuth config (INCLUDING the decrypted
   * clientSecret) for the tenant backend
   * (GET /internal/settings/shopify-oauth). Never expose via a
   * console API — the controller uses getShopifyOAuthPublic().
   * `stored` is false while no console row exists, which is the
   * backend's signal to fall back to the legacy env vars.
   */
  getShopifyOAuth(): ShopifyOAuthSettings & { stored: boolean } {
    return { ...this.shopifyOAuth, stored: this.shopifyOAuthStored };
  }

  /** Public Shopify OAuth view: the secret never leaves this service. */
  getShopifyOAuthPublic(): ShopifyOAuthSettingsPublic {
    const cfg = this.shopifyOAuth;
    return {
      enabled: cfg.enabled,
      hasClientId: Boolean(cfg.clientId?.trim()),
      hasClientSecret: Boolean(cfg.clientSecret?.trim()),
      configured: isShopifyOAuthConfigured(cfg),
    };
  }

  /**
   * Full stored Unified Inbox channel-app config (INCLUDING the
   * decrypted secrets) for the tenant backend
   * (GET /internal/settings/inbox-channel-apps). Never expose via a
   * console API — the controller uses getInboxChannelAppsPublic().
   * `stored` is false while no console row exists. Deep copy.
   */
  getInboxChannelApps(): InboxChannelAppsSettings & { stored: boolean } {
    return {
      meta: { ...this.inboxChannelApps.meta },
      whatsapp: { ...this.inboxChannelApps.whatsapp },
      tiktok: { ...this.inboxChannelApps.tiktok },
      stored: this.inboxChannelAppsStored,
    };
  }

  /** Public channel-apps view: secrets never leave this service. */
  getInboxChannelAppsPublic(): InboxChannelAppsSettingsPublic {
    return toInboxChannelAppsPublic(this.inboxChannelApps);
  }

  /**
   * Full stored Marketing Attribution app config (INCLUDING the
   * decrypted secrets) for the tenant backend
   * (GET /internal/settings/marketing-attribution-apps). Never expose
   * via a console API — the controller uses
   * getMarketingAttributionAppsPublic(). `stored` is false while no
   * console row exists (every provider unavailable; no env fallback).
   * Deep copy.
   */
  getMarketingAttributionApps(): MarketingAttributionAppsSettings & {
    stored: boolean;
  } {
    return {
      meta: { ...this.marketingAttributionApps.meta },
      google: { ...this.marketingAttributionApps.google },
      tiktok: { ...this.marketingAttributionApps.tiktok },
      stored: this.marketingAttributionAppsStored,
    };
  }

  /** Public attribution-apps view: secrets never leave this service. */
  getMarketingAttributionAppsPublic(): MarketingAttributionAppsSettingsPublic {
    return toMarketingAttributionAppsPublic(this.marketingAttributionApps);
  }

  /**
   * Console-login social row (public): the OAuth providers the
   * unauthenticated console login may actually offer, plus the central
   * auth host the buttons navigate to. Only the CONSOLE-CONFIGURED
   * providers are listed — a provider counts only when its stored row
   * is enabled AND has both a client id and a client secret
   * (isOAuthProviderConfigured). Env-only credentials on the auth
   * service are NOT advertised here: OAuth is configured from the
   * console UI only, never env vars, so the stored row is the whole
   * source of truth for this endpoint. No secrets leave this service:
   * only provider ids + the public central host (the same hostname
   * the branding endpoint already serves). An empty list means no
   * social row, never a guessed button.
   */
  getOAuthProvidersPublic(): {
    providers: OAuthProviderId[];
    centralAuthHost: string;
  } {
    const providers = OAUTH_PROVIDERS.filter((provider) =>
      isOAuthProviderConfigured(this.oauth[provider]),
    );
    const authHost = this.getCentralAuthHost();
    // Full URL (not the bare host): the login navigates straight to
    // `<centralAuthHost>/auth/social/start` — same shape as the
    // tenant branding endpoint's `centralAuthHost`.
    return {
      providers,
      centralAuthHost: authHost ? `https://${authHost}` : '',
    };
  }

  /**
   * Central auth host (`auth.<app-domain>`) — same derivation as the
   * internal auth-mail allowlist. Empty when DomainConfigService is
   * unavailable (unit tests without the optional dep).
   */
  private getCentralAuthHost(): string {
    const cfg = this.domainConfig?.getConfig();
    if (!cfg) return '';
    return `auth.${cfg.appDomain ?? cfg.primaryDomain}`;
  }

  /** SaaS SMS rate + free allowance + expiry settings. A deep copy — callers must not mutate the cached row. */
  getSaasSms(): SaasSmsSettings {
    return {
      ...this.saasSms,
      expiry: { ...this.saasSms.expiry },
    };
  }

  /**
   * Public per-platform ad config: tokens are replaced by `hasToken`
   * and `configured` — the token value NEVER leaves this service via
   * this getter. Every known platform is present (defaults merged),
   * so the console renders a card per platform without its own list.
   * Deep copy — callers must not mutate the cached row.
   */
  getAdTracking(): AdTrackingSettingsPublic {
    const out: AdTrackingSettingsPublic = {};
    for (const platform of AD_PLATFORMS) {
      const cfg =
        this.adTracking[platform.id] ?? defaultAdPlatform(platform.id);
      const hasToken = (cfg.accessToken?.trim().length ?? 0) > 0;
      out[platform.id] = {
        pixelId: cfg.pixelId,
        hasToken,
        configured: cfg.enabled && cfg.pixelId.trim().length > 0 && hasToken,
        mode: cfg.mode,
        triggerStatus: cfg.triggerStatus,
        eventName: cfg.eventName,
        enabled: cfg.enabled,
      };
    }
    return out;
  }

  /** Full per-platform ad config (decrypted tokens) for the dispatcher. Deep copy. */
  getAdTrackingInternal(): AdTrackingSettingsInternal {
    const out: AdTrackingSettingsInternal = {};
    for (const platform of AD_PLATFORMS) {
      const cfg =
        this.adTracking[platform.id] ?? defaultAdPlatform(platform.id);
      out[platform.id] = { ...cfg };
    }
    return out;
  }

  /** Effective search-indexing flag for the public landing. */
  isSeoIndexingEnabled(): boolean {
    return this.landing.seoIndexingEnabled;
  }

  /** Max organizations per user (D12) — the `organization_limit` row. */
  getOrganizationLimit(): { limit: number; source: 'setting' | 'default' } {
    return { ...this.organizationLimit };
  }

  /**
   * Update the organization limit. The console UI range is 1–100 (a
   * value above 100 from the console is a 400, not a silent clamp —
   * survey Q9); the stored value is clamped server-side to [1, 1000]
   * via the shared helper, matching the internal read endpoint.
   */
  async updateOrganizationLimit(
    limit: number,
    writeCtx?: SettingsWriteContext,
  ): Promise<{ limit: number; source: 'setting' | 'default' }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException(
        'limit must be an integer between 1 and 100',
      );
    }
    await this.store(ORGANIZATION_LIMIT_SETTING_KEY, { limit }, writeCtx && { ...writeCtx, after: parseOrganizationLimitSetting({ limit }) });
    this.organizationLimit = parseOrganizationLimitSetting({ limit });
    return this.getOrganizationLimit();
  }

  async updateSmtp(input: {
    host?: string;
    port?: number;
    secure?: boolean;
    user?: string;
    pass?: string;
    from?: string;
    fromName?: string;
  }, writeCtx?: SettingsWriteContext): Promise<SmtpSettingsPublic> {
    const stored = await this.readSmtpStored();
    const current: Partial<SmtpSettings> = isRecord(stored) ? stored : {};
    // Omit = keep the stored password; an explicit value replaces it.
    // `current.pass` is already decrypted by readSmtpStored; store()
    // re-encrypts it, so a kept password is never double-encrypted.
    const pass =
      input.pass !== undefined
        ? input.pass.trim() || undefined
        : current.pass;
    // The incoming `from` may still be a legacy combined "Name <email>"
    // (a direct API caller, or the stored value on a partial PATCH) —
    // split it so `from` is always stored as a bare email. The sender
    // name changes only when explicitly provided, or when the incoming
    // `from` carries one; otherwise the stored name is kept.
    const incomingFrom = (input.from ?? current.from ?? '').trim();
    const parsedFrom = splitFrom(incomingFrom);
    const fromName =
      input.fromName !== undefined
        ? input.fromName.trim().replace(/["<>]/g, '')
        : parsedFrom.name ||
          (typeof current.fromName === 'string' ? current.fromName : '');
    const next: SmtpSettings = {
      host: (input.host ?? current.host ?? '').trim(),
      port: input.port ?? asNumber(current.port, 587),
      secure: input.secure ?? asBoolean(current.secure, false),
      user: (input.user ?? current.user ?? '').trim(),
      pass,
      from: parsedFrom.email,
      fromName,
    };
    this.validateSmtp(next);
    await this.store('smtp', next, writeCtx);
    // The effective config may still come from env; reload to recompute it.
    await this.loadSmtp();
    this.logger.log(
      `SMTP settings updated (effective source: ${this.smtp.source})`,
    );
    return this.getSmtpPublic();
  }

  async updateTrial(input: {
    trialDays?: number;
    graceDays?: number;
    trialAddOnSlugs?: string[] | null;
    trialEndPolicy?: TrialEndPolicy;
    requireEmailVerification?: boolean;
    requirePhoneVerification?: boolean;
  }, writeCtx?: SettingsWriteContext): Promise<TrialSettings> {
    const next: TrialSettings = {
      trialDays: input.trialDays ?? this.trial.trialDays,
      graceDays: input.graceDays ?? this.trial.graceDays,
      trialAddOnSlugs:
        input.trialAddOnSlugs !== undefined
          ? input.trialAddOnSlugs
          : this.trial.trialAddOnSlugs,
      trialEndPolicy: input.trialEndPolicy ?? this.trial.trialEndPolicy,
      requireEmailVerification:
        input.requireEmailVerification ??
        this.trial.requireEmailVerification,
      requirePhoneVerification:
        input.requirePhoneVerification ??
        this.trial.requirePhoneVerification,
    };
    if (
      !Number.isInteger(next.trialDays) ||
      next.trialDays < 0 ||
      next.trialDays > 365
    ) {
      throw new BadRequestException(
        'trialDays must be an integer between 0 and 365',
      );
    }
    if (
      !Number.isInteger(next.graceDays) ||
      next.graceDays < 0 ||
      next.graceDays > 90
    ) {
      throw new BadRequestException(
        'graceDays must be an integer between 0 and 90',
      );
    }
    if (
      next.trialAddOnSlugs !== null &&
      (!Array.isArray(next.trialAddOnSlugs) ||
        next.trialAddOnSlugs.some((slug) => typeof slug !== 'string'))
    ) {
      throw new BadRequestException(
        'trialAddOnSlugs must be null or an array of add-on slugs',
      );
    }
    if (!TRIAL_END_POLICIES.includes(next.trialEndPolicy)) {
      throw new BadRequestException(
        'trialEndPolicy must be grace_then_suspend or suspend_immediately',
      );
    }
    if (
      typeof next.requireEmailVerification !== 'boolean' ||
      typeof next.requirePhoneVerification !== 'boolean'
    ) {
      throw new BadRequestException(
        'requireEmailVerification and requirePhoneVerification must be booleans',
      );
    }
    // Normalise: trim slugs, drop empties and duplicates (stable order).
    if (next.trialAddOnSlugs) {
      next.trialAddOnSlugs = [
        ...new Set(next.trialAddOnSlugs.map((slug) => slug.trim())),
      ].filter(Boolean);
    }
    await this.store('trial_defaults', next, writeCtx);
    this.trial = next;
    return this.getTrialDefaults();
  }

  async updateTax(input: {
    ratePercent?: number;
    label?: string;
    inclusive?: boolean;
  }, writeCtx?: SettingsWriteContext): Promise<TaxSettings> {
    const next: TaxSettings = {
      ratePercent: input.ratePercent ?? this.tax.ratePercent,
      label: (input.label ?? this.tax.label).trim(),
      inclusive: input.inclusive ?? this.tax.inclusive,
    };
    if (
      typeof next.ratePercent !== 'number' ||
      !Number.isFinite(next.ratePercent) ||
      next.ratePercent < 0 ||
      next.ratePercent > 100
    ) {
      throw new BadRequestException(
        'ratePercent must be a number between 0 and 100',
      );
    }
    if (next.label.length > 100) {
      throw new BadRequestException('label must be at most 100 characters');
    }
    await this.store('tax', next, writeCtx);
    this.tax = next;
    return { ...next };
  }

  async updateBranding(input: {
    platformName?: string;
    supportEmail?: string;
    logoUrl?: string;
    faviconUrl?: string;
  }, writeCtx?: SettingsWriteContext): Promise<BrandingSettings> {
    const next: BrandingSettings = {
      platformName: (input.platformName ?? this.branding.platformName).trim(),
      supportEmail: (input.supportEmail ?? this.branding.supportEmail).trim(),
      logoUrl: (input.logoUrl ?? this.branding.logoUrl).trim(),
      faviconUrl: (input.faviconUrl ?? this.branding.faviconUrl).trim(),
    };
    if (!next.platformName || next.platformName.length > 100) {
      throw new BadRequestException(
        'platformName is required and must be at most 100 characters',
      );
    }
    if (
      next.supportEmail &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next.supportEmail)
    ) {
      throw new BadRequestException('supportEmail must be a valid email');
    }
    assertImageUrl(next.logoUrl, 'logoUrl');
    assertImageUrl(next.faviconUrl, 'faviconUrl');
    await this.store('branding', next, writeCtx);
    this.branding = next;
    return { ...next };
  }

  async updateMaintenance(input: {
    enabled?: boolean;
    message?: string;
  }, writeCtx?: SettingsWriteContext): Promise<MaintenanceSettings> {
    const next: MaintenanceSettings = {
      enabled: input.enabled ?? this.maintenance.enabled,
      message: (input.message ?? this.maintenance.message).trim(),
    };
    if (next.message.length > 500) {
      throw new BadRequestException('message must be at most 500 characters');
    }
    await this.store('maintenance', next, writeCtx);
    this.maintenance = next;
    this.logger.log(
      `Maintenance mode ${next.enabled ? 'ENABLED' : 'disabled'}`,
    );
    return { ...next };
  }

  async updateLanding(input: {
    defaultLocale?: string;
    seoIndexingEnabled?: boolean;
  }, writeCtx?: SettingsWriteContext): Promise<LandingSettings> {
    const defaultLocale =
      input.defaultLocale ?? this.landing.defaultLocale;
    if (defaultLocale !== 'en' && defaultLocale !== 'bn') {
      throw new BadRequestException("defaultLocale must be 'en' or 'bn'");
    }
    const storedIndexing =
      input.seoIndexingEnabled ?? this.storedIndexing;
    await this.store('landing', {
      defaultLocale,
      seoIndexingEnabled: storedIndexing,
    }, writeCtx);
    // Reload so the env override (if set) recomputes the effective value.
    await this.loadLanding();
    return { ...this.landing };
  }

  /**
   * Update the SaaS SMTP settings (smtp-balance-design.md §3). Partial:
   * omitted fields keep their stored value; an explicit null pricePerUnit
   * clears the rate (top-ups disabled until a rate is set again).
   * Changing the expiry setting never rewrites existing lots
   * (grandfathering, §5.2) — only lots granted after the change use it.
   */
  async updateSaasSmtp(input: {
    unit?: string;
    pricePerUnit?: number | null;
    freeAllowance?: number;
    lowBalanceThreshold?: number;
    expiry?: { mode?: string; days?: number; warnDays?: number };
  }, writeCtx?: SettingsWriteContext): Promise<SaasSmtpSettings> {
    const current = this.saasSmtp;
    const unit = input.unit ?? current.unit;
    if (unit !== 'PER_EMAIL' && unit !== 'PER_1000') {
      throw new BadRequestException("unit must be 'PER_EMAIL' or 'PER_1000'");
    }
    const pricePerUnit =
      input.pricePerUnit !== undefined
        ? input.pricePerUnit
        : current.pricePerUnit;
    if (
      pricePerUnit !== null &&
      (typeof pricePerUnit !== 'number' ||
        !Number.isFinite(pricePerUnit) ||
        pricePerUnit < 0)
    ) {
      throw new BadRequestException(
        'pricePerUnit must be null or a number >= 0',
      );
    }
    const freeAllowance = input.freeAllowance ?? current.freeAllowance;
    if (
      !Number.isInteger(freeAllowance) ||
      freeAllowance < 0 ||
      freeAllowance > SAAS_SMTP_FREE_ALLOWANCE_MAX
    ) {
      throw new BadRequestException(
        `freeAllowance must be an integer between 0 and ${SAAS_SMTP_FREE_ALLOWANCE_MAX}`,
      );
    }
    const lowBalanceThreshold =
      input.lowBalanceThreshold ?? current.lowBalanceThreshold;
    if (!Number.isInteger(lowBalanceThreshold) || lowBalanceThreshold < 0) {
      throw new BadRequestException(
        'lowBalanceThreshold must be an integer >= 0',
      );
    }
    const expiryMode = input.expiry?.mode ?? current.expiry.mode;
    if (
      expiryMode !== 'NONE' &&
      expiryMode !== 'FIXED_DAYS' &&
      expiryMode !== 'END_OF_PERIOD'
    ) {
      throw new BadRequestException(
        "expiry.mode must be 'NONE', 'FIXED_DAYS' or 'END_OF_PERIOD'",
      );
    }
    const expiryDays = input.expiry?.days ?? current.expiry.days;
    if (!Number.isInteger(expiryDays) || expiryDays < 1) {
      throw new BadRequestException('expiry.days must be an integer >= 1');
    }
    const warnDays = input.expiry?.warnDays ?? current.expiry.warnDays;
    if (!Number.isInteger(warnDays) || warnDays < 0) {
      throw new BadRequestException('expiry.warnDays must be an integer >= 0');
    }
    const next: SaasSmtpSettings = {
      unit,
      pricePerUnit,
      freeAllowance,
      lowBalanceThreshold,
      expiry: { mode: expiryMode, days: expiryDays, warnDays },
    };
    await this.store('saas_smtp', next, writeCtx);
    this.saasSmtp = next;
    return this.getSaasSmtp();
  }

  /**
   * Update the stored SMS gateway config. Omit = keep the stored value;
   * an explicit empty string clears the field (secrets included). The
   * apiKey is re-encrypted at rest by store(); the cache is reloaded
   * (decrypted) afterwards. Returns the public view (never the key).
   */
  async updateSmsGateway(input: {
    provider?: SmsProviderId | null;
    apiKey?: string;
    username?: string;
    senderId?: string;
    endpoint?: string;
  }, writeCtx?: SettingsWriteContext): Promise<SmsGatewayPublic> {
    const stored = await this.readSmsGatewayStored();
    const current: Partial<SmsGatewaySettings> = isRecord(stored)
      ? stored
      : {};
    const provider =
      input.provider !== undefined ? input.provider : current.provider ?? null;
    if (
      provider !== null &&
      !(SMS_PROVIDERS as readonly string[]).includes(provider)
    ) {
      throw new BadRequestException(
        `provider must be one of ${SMS_PROVIDERS.join(', ')}`,
      );
    }
    const pick = (next: string | undefined, prev: unknown): string | null => {
      if (next === undefined) {
        const kept = asString(prev as string);
        return kept || null;
      }
      const trimmed = next.trim();
      return trimmed || null;
    };
    const apiKey = pick(input.apiKey, current.apiKey);
    const username = pick(input.username, current.username);
    const senderId = pick(input.senderId, current.senderId);
    const endpoint = pick(input.endpoint, current.endpoint);
    if (apiKey !== null && apiKey.length > 512) {
      throw new BadRequestException('apiKey must be at most 512 characters');
    }
    if (senderId !== null && senderId.length > 64) {
      throw new BadRequestException('senderId must be at most 64 characters');
    }
    if (endpoint !== null && !isPublicHttpsUrl(endpoint)) {
      throw new BadRequestException(
        'endpoint must be an https URL on a public host (no http, localhost, or private addresses)',
      );
    }
    const next: SmsGatewaySettings = {
      provider,
      apiKey,
      username,
      senderId,
      endpoint,
    };
    await this.store('sms_gateway', next, writeCtx);
    await this.loadSmsGateway();
    this.logger.log(
      `SMS gateway settings updated (provider: ${provider ?? 'none'})`,
    );
    return this.getSmsGatewayPublic();
  }

  /**
   * Update the stored OAuth provider config. Per provider, omitted
   * fields keep their stored value; an explicit empty string clears
   * the field (secrets included); `enabled` omitted keeps its stored
   * value. The clientSecrets are re-encrypted at rest by store(); the
   * cache is reloaded (decrypted) afterwards. Returns the public view
   * (never the secrets). NOTE: the auth service reads provider config
   * at boot — a change takes effect there only after an auth-service
   * restart (see getOAuth).
   */
  async updateOAuth(input: {
    google?: Partial<OAuthProviderSettings>;
    github?: Partial<OAuthProviderSettings>;
    facebook?: Partial<OAuthProviderSettings>;
  }, writeCtx?: SettingsWriteContext): Promise<OAuthSettingsPublic> {
    const stored = await this.readOAuthStored();
    const current: Partial<OAuthSettings> = isRecord(stored)
      ? (stored as Partial<OAuthSettings>)
      : {};
    const pick = (
      next: string | null | undefined,
      prev: unknown,
    ): string | null => {
      if (next === undefined || next === null) {
        const kept = asString(prev as string);
        return kept || null;
      }
      const trimmed = next.trim();
      return trimmed || null;
    };
    const next = {} as OAuthSettings;
    for (const provider of OAUTH_PROVIDERS) {
      const prev: Partial<OAuthProviderSettings> =
        current[provider] ?? {};
      const patch: Partial<OAuthProviderSettings> = input[provider] ?? {};
      const enabled =
        patch.enabled !== undefined
          ? patch.enabled
          : asBoolean(prev.enabled, false);
      const clientId = pick(patch.clientId, prev.clientId);
      const clientSecret = pick(patch.clientSecret, prev.clientSecret);
      if (clientId !== null && clientId.length > 512) {
        throw new BadRequestException(
          `${provider} clientId must be at most 512 characters`,
        );
      }
      if (clientSecret !== null && clientSecret.length > 512) {
        throw new BadRequestException(
          `${provider} clientSecret must be at most 512 characters`,
        );
      }
      next[provider] = { enabled, clientId, clientSecret };
    }
    await this.store('oauth', next, writeCtx);
    await this.loadOAuth();
    this.logger.log('OAuth settings updated');
    return this.getOAuthPublic();
  }

  /**
   * Update the stored Shopify OAuth app config. Omitted fields keep
   * their stored value; an explicit empty string clears the field
   * (secret included); `enabled` omitted keeps its stored value. The
   * clientSecret is re-encrypted at rest by store(); the cache is
   * reloaded (decrypted) afterwards. Returns the public view (never
   * the secret). The tenant backend picks the change up within its
   * 60 s config cache — no restart needed.
   */
  async updateShopifyOAuth(
    input: Partial<ShopifyOAuthSettings>,
    writeCtx?: SettingsWriteContext,
  ): Promise<ShopifyOAuthSettingsPublic> {
    const stored = await this.readShopifyOAuthStored();
    const current: Partial<ShopifyOAuthSettings> = isRecord(stored)
      ? (stored as Partial<ShopifyOAuthSettings>)
      : {};
    const pick = (
      next: string | null | undefined,
      prev: unknown,
    ): string | null => {
      if (next === undefined || next === null) {
        const kept = asString(prev as string);
        return kept || null;
      }
      const trimmed = next.trim();
      return trimmed || null;
    };
    const clientId = pick(input.clientId, current.clientId);
    const clientSecret = pick(input.clientSecret, current.clientSecret);
    if (clientId !== null && clientId.length > 512) {
      throw new BadRequestException(
        'shopify clientId must be at most 512 characters',
      );
    }
    if (clientSecret !== null && clientSecret.length > 512) {
      throw new BadRequestException(
        'shopify clientSecret must be at most 512 characters',
      );
    }
    const next: ShopifyOAuthSettings = {
      enabled:
        input.enabled !== undefined
          ? input.enabled
          : asBoolean(current.enabled, false),
      clientId,
      clientSecret,
    };
    await this.store(SHOPIFY_OAUTH_SETTING_KEY, next, writeCtx);
    await this.loadShopifyOAuth();
    this.logger.log('Shopify OAuth settings updated');
    return this.getShopifyOAuthPublic();
  }

  /**
   * Update the stored Unified Inbox channel-app config. Per channel,
   * omitted fields keep their stored value; an explicit empty string
   * clears the field (secrets included); `enabled` omitted keeps its
   * stored value. The secrets are re-encrypted at rest by store(); the
   * cache is reloaded (decrypted) afterwards. Returns the public view
   * (never the secrets).
   */
  async updateInboxChannelApps(input: {
    meta?: Partial<InboxChannelAppsSettings['meta']>;
    whatsapp?: Partial<InboxChannelAppsSettings['whatsapp']>;
    tiktok?: Partial<InboxChannelAppsSettings['tiktok']>;
  }, writeCtx?: SettingsWriteContext): Promise<InboxChannelAppsSettingsPublic> {
    const stored = await this.readInboxChannelAppsStored();
    const current: Partial<InboxChannelAppsSettings> = isRecord(stored)
      ? (stored as Partial<InboxChannelAppsSettings>)
      : {};
    const pick = (
      next: string | null | undefined,
      prev: unknown,
      field: string,
      maxLength = 512,
    ): string | null => {
      const value =
        next === undefined || next === null
          ? asString(prev as string) || null
          : next.trim() || null;
      if (value !== null && value.length > maxLength) {
        throw new BadRequestException(
          `${field} must be at most ${maxLength} characters`,
        );
      }
      return value;
    };
    const metaPrev: Partial<InboxChannelAppsSettings['meta']> =
      current.meta ?? {};
    const whatsappPrev: Partial<InboxChannelAppsSettings['whatsapp']> =
      current.whatsapp ?? {};
    const tiktokPrev: Partial<InboxChannelAppsSettings['tiktok']> =
      current.tiktok ?? {};
    const authUrl = pick(
      input.tiktok?.authUrl,
      tiktokPrev.authUrl,
      'tiktok authUrl',
      2048,
    );
    const next: InboxChannelAppsSettings = {
      meta: {
        enabled:
          input.meta?.enabled !== undefined
            ? input.meta.enabled
            : asBoolean(metaPrev.enabled, false),
        appId: pick(input.meta?.appId, metaPrev.appId, 'meta appId'),
        appSecret: pick(
          input.meta?.appSecret,
          metaPrev.appSecret,
          'meta appSecret',
        ),
        configId: pick(
          input.meta?.configId,
          metaPrev.configId,
          'meta configId',
        ),
        verifyToken: pick(
          input.meta?.verifyToken,
          metaPrev.verifyToken,
          'meta verifyToken',
        ),
        graphVersion: pick(
          input.meta?.graphVersion,
          metaPrev.graphVersion,
          'meta graphVersion',
          32,
        ),
      },
      whatsapp: {
        enabled:
          input.whatsapp?.enabled !== undefined
            ? input.whatsapp.enabled
            : asBoolean(whatsappPrev.enabled, false),
        configId: pick(
          input.whatsapp?.configId,
          whatsappPrev.configId,
          'whatsapp configId',
        ),
      },
      tiktok: {
        enabled:
          input.tiktok?.enabled !== undefined
            ? input.tiktok.enabled
            : asBoolean(tiktokPrev.enabled, false),
        clientId: pick(
          input.tiktok?.clientId,
          tiktokPrev.clientId,
          'tiktok clientId',
        ),
        clientSecret: pick(
          input.tiktok?.clientSecret,
          tiktokPrev.clientSecret,
          'tiktok clientSecret',
        ),
        authUrl,
      },
    };
    const validationError = validateInboxChannelApps(next);
    if (validationError) throw new BadRequestException(validationError);
    await this.store(INBOX_CHANNEL_APPS_SETTING_KEY, next, writeCtx);
    await this.loadInboxChannelApps();
    this.logger.log('Inbox channel app settings updated');
    return this.getInboxChannelAppsPublic();
  }

  /**
   * Update the stored Marketing Attribution platform-app config. Per
   * provider, omitted fields keep their stored value; an explicit
   * empty string clears the field (secrets included); `enabled`
   * omitted keeps its stored value. Providers are independent: one
   * provider may be enabled while the others stay disabled drafts.
   * The secrets are re-encrypted at rest by store(); the cache is
   * reloaded (decrypted) afterwards. Returns the public view (never
   * the secrets).
   */
  async updateMarketingAttributionApps(input: {
    meta?: Partial<MarketingAttributionAppsSettings['meta']>;
    google?: Partial<MarketingAttributionAppsSettings['google']>;
    tiktok?: Partial<MarketingAttributionAppsSettings['tiktok']>;
  }, writeCtx?: SettingsWriteContext): Promise<MarketingAttributionAppsSettingsPublic> {
    const stored = await this.readMarketingAttributionAppsStored();
    const current: Partial<MarketingAttributionAppsSettings> = isRecord(
      stored,
    )
      ? (stored as Partial<MarketingAttributionAppsSettings>)
      : {};
    const pick = (
      next: string | null | undefined,
      prev: unknown,
      field: string,
      maxLength = 512,
    ): string | null => {
      const value =
        next === undefined || next === null
          ? asString(prev as string) || null
          : next.trim() || null;
      if (value !== null && value.length > maxLength) {
        throw new BadRequestException(
          `${field} must be at most ${maxLength} characters`,
        );
      }
      return value;
    };
    const metaPrev: Partial<MarketingAttributionAppsSettings['meta']> =
      current.meta ?? {};
    const googlePrev: Partial<MarketingAttributionAppsSettings['google']> =
      current.google ?? {};
    const tiktokPrev: Partial<MarketingAttributionAppsSettings['tiktok']> =
      current.tiktok ?? {};
    const next: MarketingAttributionAppsSettings = {
      meta: {
        enabled:
          input.meta?.enabled !== undefined
            ? input.meta.enabled
            : asBoolean(metaPrev.enabled, false),
        appId: pick(input.meta?.appId, metaPrev.appId, 'meta appId'),
        appSecret: pick(
          input.meta?.appSecret,
          metaPrev.appSecret,
          'meta appSecret',
        ),
      },
      google: {
        enabled:
          input.google?.enabled !== undefined
            ? input.google.enabled
            : asBoolean(googlePrev.enabled, false),
        clientId: pick(
          input.google?.clientId,
          googlePrev.clientId,
          'google clientId',
        ),
        clientSecret: pick(
          input.google?.clientSecret,
          googlePrev.clientSecret,
          'google clientSecret',
        ),
        developerToken: pick(
          input.google?.developerToken,
          googlePrev.developerToken,
          'google developerToken',
        ),
        loginCustomerId: pick(
          input.google?.loginCustomerId,
          googlePrev.loginCustomerId,
          'google loginCustomerId',
          32,
        ),
      },
      tiktok: {
        enabled:
          input.tiktok?.enabled !== undefined
            ? input.tiktok.enabled
            : asBoolean(tiktokPrev.enabled, false),
        appId: pick(input.tiktok?.appId, tiktokPrev.appId, 'tiktok appId'),
        appSecret: pick(
          input.tiktok?.appSecret,
          tiktokPrev.appSecret,
          'tiktok appSecret',
        ),
      },
    };
    const validationError = validateMarketingAttributionApps(next);
    if (validationError) throw new BadRequestException(validationError);
    await this.store(MARKETING_ATTRIBUTION_APPS_SETTING_KEY, next, writeCtx);
    await this.loadMarketingAttributionApps();
    this.logger.log('Marketing attribution app settings updated');
    return this.getMarketingAttributionAppsPublic();
  }

  /** Mirror of updateSaasSmtp for the SMS rate rules (unit PER_SMS|PER_1000). */
  async updateSaasSms(input: {
    unit?: string;
    pricePerUnit?: number | null;
    freeAllowance?: number;
    lowBalanceThreshold?: number;
    expiry?: { mode?: string; days?: number; warnDays?: number };
  }, writeCtx?: SettingsWriteContext): Promise<SaasSmsSettings> {
    const current = this.saasSms;
    const unit = input.unit ?? current.unit;
    if (unit !== 'PER_SMS' && unit !== 'PER_1000') {
      throw new BadRequestException("unit must be 'PER_SMS' or 'PER_1000'");
    }
    const pricePerUnit =
      input.pricePerUnit !== undefined
        ? input.pricePerUnit
        : current.pricePerUnit;
    if (
      pricePerUnit !== null &&
      (typeof pricePerUnit !== 'number' ||
        !Number.isFinite(pricePerUnit) ||
        pricePerUnit < 0)
    ) {
      throw new BadRequestException(
        'pricePerUnit must be null or a number >= 0',
      );
    }
    const freeAllowance = input.freeAllowance ?? current.freeAllowance;
    if (
      !Number.isInteger(freeAllowance) ||
      freeAllowance < 0 ||
      freeAllowance > SAAS_SMS_FREE_ALLOWANCE_MAX
    ) {
      throw new BadRequestException(
        `freeAllowance must be an integer between 0 and ${SAAS_SMS_FREE_ALLOWANCE_MAX}`,
      );
    }
    const lowBalanceThreshold =
      input.lowBalanceThreshold ?? current.lowBalanceThreshold;
    if (!Number.isInteger(lowBalanceThreshold) || lowBalanceThreshold < 0) {
      throw new BadRequestException(
        'lowBalanceThreshold must be an integer >= 0',
      );
    }
    const expiryMode = input.expiry?.mode ?? current.expiry.mode;
    if (
      expiryMode !== 'NONE' &&
      expiryMode !== 'FIXED_DAYS' &&
      expiryMode !== 'END_OF_PERIOD'
    ) {
      throw new BadRequestException(
        "expiry.mode must be 'NONE', 'FIXED_DAYS' or 'END_OF_PERIOD'",
      );
    }
    const expiryDays = input.expiry?.days ?? current.expiry.days;
    if (!Number.isInteger(expiryDays) || expiryDays < 1) {
      throw new BadRequestException('expiry.days must be an integer >= 1');
    }
    const warnDays = input.expiry?.warnDays ?? current.expiry.warnDays;
    if (!Number.isInteger(warnDays) || warnDays < 0) {
      throw new BadRequestException('expiry.warnDays must be an integer >= 0');
    }
    const next: SaasSmsSettings = {
      unit,
      pricePerUnit,
      freeAllowance,
      lowBalanceThreshold,
      expiry: { mode: expiryMode, days: expiryDays, warnDays },
    };
    await this.store('saas_sms', next, writeCtx);
    this.saasSms = next;
    return this.getSaasSms();
  }

  /**
   * Update one platform's ad tracking config (CMS batch 2, item 21).
   * Partial: omitted fields keep their stored value. accessToken
   * omitted = keep the stored token; an empty string clears it.
   * `store()` encrypts the token at rest (same pattern as the SMTP
   * password); the returned public view never carries the token.
   */
  async updateAdTracking(
    platformId: string,
    input: {
      pixelId?: string;
      accessToken?: string;
      mode?: string;
      triggerStatus?: string;
      eventName?: string;
      enabled?: boolean;
    },
    writeCtx?: SettingsWriteContext,
  ): Promise<AdPlatformSettingsPublic> {
    if (!isKnownAdPlatform(platformId)) {
      throw new BadRequestException(`Unknown ad platform: ${platformId}`);
    }
    const current =
      this.adTracking[platformId] ?? defaultAdPlatform(platformId);
    const pixelId = (input.pixelId ?? current.pixelId).trim();
    if (pixelId.length > 100) {
      throw new BadRequestException('pixelId must be at most 100 characters');
    }
    // Omit = keep the stored token; an explicit value replaces it
    // (empty clears). `current.accessToken` is already decrypted;
    // store() re-encrypts it, so a kept token is never double-encrypted.
    const accessToken =
      input.accessToken !== undefined
        ? input.accessToken.trim() || undefined
        : current.accessToken;
    if ((accessToken?.length ?? 0) > 500) {
      throw new BadRequestException(
        'accessToken must be at most 500 characters',
      );
    }
    const mode = input.mode ?? current.mode;
    if (mode !== 'instant' && mode !== 'validated') {
      throw new BadRequestException(
        "mode must be 'instant' or 'validated'",
      );
    }
    const triggerStatus = input.triggerStatus ?? current.triggerStatus;
    if (
      !(Object.values(LeadStatus) as string[]).includes(triggerStatus)
    ) {
      throw new BadRequestException(
        `triggerStatus must be a lead status (${Object.values(LeadStatus).join(', ')})`,
      );
    }
    const eventName =
      input.eventName !== undefined
        ? input.eventName.trim() ||
          getAdPlatform(platformId)?.defaultEventName ||
          'Lead'
        : current.eventName;
    if (eventName.length > 100) {
      throw new BadRequestException(
        'eventName must be at most 100 characters',
      );
    }
    const next: AdPlatformSettingsInternal = {
      pixelId,
      accessToken,
      mode,
      triggerStatus,
      eventName,
      enabled: input.enabled ?? current.enabled,
    };
    const stored = this.getAdTrackingInternal();
    stored[platformId] = next;
    await this.store('ad_tracking', stored, writeCtx);
    this.adTracking = stored;
    return this.getAdTracking()[platformId]!;
  }

  /** Stored indexing value as last read from the DB (env-independent). */
  private storedIndexing = true;

  /**
   * Landing settings precedence (same rule as SMTP): the
   * SEO_INDEXING_ENABLED env var wins when set to 'true'/'false' (staging
   * deploys set it false so staging is never indexed); otherwise the
   * stored PlatformSetting; otherwise the default (indexing on). The
   * stored setting is kept even while env wins, so removing the env var
   * later reveals it again. defaultLocale has no env override.
   */
  private async loadLanding(): Promise<void> {
    const stored = await this.readStored('landing');
    let defaultLocale: 'en' | 'bn' = 'en';
    let storedIndexing = true;
    if (isRecord(stored)) {
      if (stored.defaultLocale === 'en' || stored.defaultLocale === 'bn') {
        defaultLocale = stored.defaultLocale;
      }
      storedIndexing = asBoolean(stored.seoIndexingEnabled, true);
    }
    this.storedIndexing = storedIndexing;
    const envRaw = (process.env.SEO_INDEXING_ENABLED ?? '').trim().toLowerCase();
    if (envRaw === 'true' || envRaw === 'false') {
      this.landing = {
        defaultLocale,
        seoIndexingEnabled: envRaw === 'true',
        seoIndexingSource: 'env',
      };
      return;
    }
    this.landing = {
      defaultLocale,
      seoIndexingEnabled: storedIndexing,
      seoIndexingSource: 'setting',
    };
  }

  private async loadAll(): Promise<void> {
    await this.loadSmtp();
    const trial = await this.readStored('trial_defaults');
    if (isRecord(trial)) {
      const storedSlugs = Array.isArray(trial.trialAddOnSlugs)
        ? trial.trialAddOnSlugs.filter(
            (slug): slug is string =>
              typeof slug === 'string' && slug.trim().length > 0,
          )
        : null;
      const storedPolicy =
        trial.trialEndPolicy === 'suspend_immediately'
          ? 'suspend_immediately'
          : 'grace_then_suspend';
      this.trial = {
        trialDays: asNumber(trial.trialDays, DEFAULT_TRIAL_DAYS),
        graceDays: asNumber(trial.graceDays, DEFAULT_GRACE_DAYS),
        trialAddOnSlugs: storedSlugs,
        trialEndPolicy: storedPolicy,
        requireEmailVerification: asBoolean(
          trial.requireEmailVerification,
          true,
        ),
        requirePhoneVerification: asBoolean(
          trial.requirePhoneVerification,
          false,
        ),
      };
    }
    const billing = await this.readStored('billing_settings');
    if (isRecord(billing)) {
      const refund = isRecord(billing.refundPolicy)
        ? billing.refundPolicy
        : null;
      this.billing = {
        minDepositBdt: asNumber(
          billing.minDepositBdt,
          DEFAULT_MIN_DEPOSIT_BDT,
        ),
        refundPolicy: {
          enabled: asBoolean(refund?.enabled, false),
          periodDays:
            typeof refund?.periodDays === 'number' &&
            Number.isInteger(refund.periodDays) &&
            refund.periodDays >= 0
              ? refund.periodDays
              : null,
        },
        posGraceOrders: asNumber(
          billing.posGraceOrders,
          DEFAULT_POS_GRACE_ORDERS,
        ),
      };
    }
    const tax = await this.readStored('tax');
    if (isRecord(tax)) {
      this.tax = {
        ratePercent: asNumber(tax.ratePercent, 0),
        label: asString(tax.label),
        inclusive: asBoolean(tax.inclusive, false),
      };
    }
    const branding = await this.readStored('branding');
    if (isRecord(branding)) {
      this.branding = {
        platformName:
          asString(branding.platformName) || DEFAULT_BRANDING.platformName,
        supportEmail: asString(branding.supportEmail),
        logoUrl: asString(branding.logoUrl),
        faviconUrl: asString(branding.faviconUrl),
      };
    }
    const maintenance = await this.readStored('maintenance');
    if (isRecord(maintenance)) {
      this.maintenance = {
        enabled: asBoolean(maintenance.enabled, false),
        message: asString(maintenance.message),
      };
    }
    await this.loadLanding();
    await this.loadSaasSmtp();
    await this.loadSmsGateway();
    await this.loadOAuth();
    await this.loadShopifyOAuth();
    await this.loadInboxChannelApps();
    await this.loadMarketingAttributionApps();
    await this.loadSaasSms();
    await this.loadAdTracking();
    const organizationLimit = await this.readStored(
      ORGANIZATION_LIMIT_SETTING_KEY,
    );
    this.organizationLimit = parseOrganizationLimitSetting(organizationLimit);
    const retention = await this.readStored(RETENTION_SETTING_KEY);
    if (isRecord(retention)) {
      const months = parsePlatformMediaRetentionMonths(
        retention.platformMediaRetentionMonths,
      );
      this.retention = {
        platformMediaRetentionMonths:
          months ?? DEFAULT_PLATFORM_MEDIA_RETENTION_MONTHS,
      };
    }
  }

  /**
   * SaaS SMTP settings: the stored PlatformSetting, defensively parsed
   * (a malformed row falls back to defaults field by field, never
   * crashing the boot). A missing row means the backfill has not run —
   * defaults apply (top-ups disabled: pricePerUnit null).
   */
  private async loadSaasSmtp(): Promise<void> {
    const stored = await this.readStored('saas_smtp');
    if (!isRecord(stored)) return;
    const expiry = isRecord(stored.expiry) ? stored.expiry : {};
    const mode = expiry.mode;
    const next: SaasSmtpSettings = {
      unit: stored.unit === 'PER_1000' ? 'PER_1000' : 'PER_EMAIL',
      pricePerUnit:
        typeof stored.pricePerUnit === 'number' &&
        Number.isFinite(stored.pricePerUnit) &&
        stored.pricePerUnit >= 0
          ? stored.pricePerUnit
          : null,
      freeAllowance: Math.min(
        Math.max(0, Math.floor(asNumber(stored.freeAllowance, 10))),
        SAAS_SMTP_FREE_ALLOWANCE_MAX,
      ),
      lowBalanceThreshold: Math.max(
        0,
        Math.floor(asNumber(stored.lowBalanceThreshold, 10)),
      ),
      expiry: {
        mode:
          mode === 'FIXED_DAYS' || mode === 'END_OF_PERIOD'
            ? mode
            : 'NONE',
        days: Math.max(1, Math.floor(asNumber(expiry.days, 90))),
        warnDays: Math.max(0, Math.floor(asNumber(expiry.warnDays, 7))),
      },
    };
    this.saasSmtp = next;
  }

  /**
   * SMS gateway setting: the stored PlatformSetting, defensively
   * parsed (a malformed row falls back to "no provider", never
   * crashing the boot). The apiKey arrives decrypted via
   * readSmsGatewayStored.
   */
  private async loadSmsGateway(): Promise<void> {
    const stored = await this.readSmsGatewayStored();
    if (!isRecord(stored)) {
      this.smsGateway = { provider: null };
      return;
    }
    const provider = asString(stored.provider);
    this.smsGateway = {
      provider: (SMS_PROVIDERS as readonly string[]).includes(provider)
        ? (provider as SmsProviderId)
        : null,
      apiKey: asString(stored.apiKey) || null,
      username: asString(stored.username) || null,
      senderId: asString(stored.senderId) || null,
      endpoint: asString(stored.endpoint) || null,
    };
  }

  /**
   * OAuth setting: the stored PlatformSetting, defensively parsed (a
   * malformed row falls back to "all providers disabled", never
   * crashing the boot). The clientSecrets arrive decrypted via
   * readOAuthStored.
   */
  private async loadOAuth(): Promise<void> {
    const stored = await this.readOAuthStored();
    if (!isRecord(stored)) {
      this.oauth = {
        google: { ...DEFAULT_OAUTH_SETTINGS.google },
        github: { ...DEFAULT_OAUTH_SETTINGS.github },
        facebook: { ...DEFAULT_OAUTH_SETTINGS.facebook },
      };
      return;
    }
    const next = {} as OAuthSettings;
    for (const provider of OAUTH_PROVIDERS) {
      const row = isRecord(stored[provider])
        ? (stored[provider] as Record<string, unknown>)
        : {};
      next[provider] = {
        enabled: asBoolean(row.enabled, false),
        clientId: asString(row.clientId) || null,
        clientSecret: asString(row.clientSecret) || null,
      };
    }
    this.oauth = next;
  }

  /**
   * Shopify OAuth setting: the stored PlatformSetting, defensively
   * parsed (a malformed row falls back to disabled, never crashing
   * the boot). The clientSecret arrives decrypted via
   * readShopifyOAuthStored.
   */
  private async loadShopifyOAuth(): Promise<void> {
    const stored = await this.readShopifyOAuthStored();
    if (!isRecord(stored)) {
      this.shopifyOAuth = { ...DEFAULT_SHOPIFY_OAUTH_SETTINGS };
      this.shopifyOAuthStored = false;
      return;
    }
    this.shopifyOAuthStored = true;
    this.shopifyOAuth = {
      enabled: asBoolean(stored.enabled, false),
      clientId: asString(stored.clientId) || null,
      clientSecret: asString(stored.clientSecret) || null,
    };
  }

  /**
   * Unified Inbox channel-app setting: the stored PlatformSetting,
   * defensively parsed (a malformed row falls back to all channels
   * disabled, never crashing the boot). The secrets arrive decrypted
   * via readInboxChannelAppsStored.
   */
  private async loadInboxChannelApps(): Promise<void> {
    const stored = await this.readInboxChannelAppsStored();
    if (!isRecord(stored)) {
      this.inboxChannelApps = {
        meta: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.meta },
        whatsapp: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.whatsapp },
        tiktok: { ...DEFAULT_INBOX_CHANNEL_APPS_SETTINGS.tiktok },
      };
      this.inboxChannelAppsStored = false;
      return;
    }
    const meta = isRecord(stored.meta) ? stored.meta : {};
    const whatsapp = isRecord(stored.whatsapp) ? stored.whatsapp : {};
    const tiktok = isRecord(stored.tiktok) ? stored.tiktok : {};
    this.inboxChannelAppsStored = true;
    this.inboxChannelApps = {
      meta: {
        enabled: asBoolean(meta.enabled, false),
        appId: asString(meta.appId) || null,
        appSecret: asString(meta.appSecret) || null,
        configId: asString(meta.configId) || null,
        verifyToken: asString(meta.verifyToken) || null,
        graphVersion: asString(meta.graphVersion) || null,
      },
      whatsapp: {
        enabled: asBoolean(whatsapp.enabled, false),
        configId: asString(whatsapp.configId) || null,
      },
      tiktok: {
        enabled: asBoolean(tiktok.enabled, false),
        clientId: asString(tiktok.clientId) || null,
        clientSecret: asString(tiktok.clientSecret) || null,
        authUrl: asString(tiktok.authUrl) || null,
      },
    };
  }

  /**
   * Marketing Attribution app setting: the stored PlatformSetting,
   * defensively parsed (a malformed row falls back to all providers
   * disabled, never crashing the boot). The secrets arrive decrypted
   * via readMarketingAttributionAppsStored.
   */
  private async loadMarketingAttributionApps(): Promise<void> {
    const stored = await this.readMarketingAttributionAppsStored();
    if (!isRecord(stored)) {
      this.marketingAttributionApps = {
        meta: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.meta },
        google: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.google },
        tiktok: { ...DEFAULT_MARKETING_ATTRIBUTION_APPS_SETTINGS.tiktok },
      };
      this.marketingAttributionAppsStored = false;
      return;
    }
    const meta = isRecord(stored.meta) ? stored.meta : {};
    const google = isRecord(stored.google) ? stored.google : {};
    const tiktok = isRecord(stored.tiktok) ? stored.tiktok : {};
    this.marketingAttributionAppsStored = true;
    this.marketingAttributionApps = {
      meta: {
        enabled: asBoolean(meta.enabled, false),
        appId: asString(meta.appId) || null,
        appSecret: asString(meta.appSecret) || null,
      },
      google: {
        enabled: asBoolean(google.enabled, false),
        clientId: asString(google.clientId) || null,
        clientSecret: asString(google.clientSecret) || null,
        developerToken: asString(google.developerToken) || null,
        loginCustomerId: asString(google.loginCustomerId) || null,
      },
      tiktok: {
        enabled: asBoolean(tiktok.enabled, false),
        appId: asString(tiktok.appId) || null,
        appSecret: asString(tiktok.appSecret) || null,
      },
    };
  }

  /**
   * SaaS SMS settings: the stored PlatformSetting, defensively parsed
   * (a malformed row falls back to defaults field by field, never
   * crashing the boot). A missing row means the backfill has not run —
   * defaults apply (top-ups disabled: pricePerUnit null).
   */
  private async loadSaasSms(): Promise<void> {
    const stored = await this.readStored('saas_sms');
    if (!isRecord(stored)) return;
    const expiry = isRecord(stored.expiry) ? stored.expiry : {};
    const mode = expiry.mode;
    const next: SaasSmsSettings = {
      unit: stored.unit === 'PER_1000' ? 'PER_1000' : 'PER_SMS',
      pricePerUnit:
        typeof stored.pricePerUnit === 'number' &&
        Number.isFinite(stored.pricePerUnit) &&
        stored.pricePerUnit >= 0
          ? stored.pricePerUnit
          : null,
      freeAllowance: Math.min(
        Math.max(0, Math.floor(asNumber(stored.freeAllowance, 10))),
        SAAS_SMS_FREE_ALLOWANCE_MAX,
      ),
      lowBalanceThreshold: Math.max(
        0,
        Math.floor(asNumber(stored.lowBalanceThreshold, 10)),
      ),
      expiry: {
        mode:
          mode === 'FIXED_DAYS' || mode === 'END_OF_PERIOD'
            ? mode
            : 'NONE',
        days: Math.max(1, Math.floor(asNumber(expiry.days, 90))),
        warnDays: Math.max(0, Math.floor(asNumber(expiry.warnDays, 7))),
      },
    };
    this.saasSms = next;
  }


  private async loadAdTracking(): Promise<void> {
    const stored = await this.readAdTrackingStored();
    const next = defaultAdTracking();
    if (isRecord(stored)) {
      for (const platform of AD_PLATFORMS) {
        const row = stored[platform.id];
        if (!isRecord(row)) continue;
        next[platform.id] = parseAdPlatformRow(platform.id, row);
      }
    }
    this.adTracking = next;
  }

  /**
   * Read the stored ad_tracking setting with each platform's
   * `accessToken` decrypted when it is ciphertext (same pattern as
   * readSmtpStored, per platform). A legacy PLAINTEXT token is lazily
   * migrated; an undecryptable token (missing/rotated key) fails
   * closed for that platform only — the token is dropped, the
   * platform reads as unconfigured, and the operator gets a loud log
   * line. Other platforms are unaffected.
   */
  private async readAdTrackingStored(): Promise<unknown> {
    const stored = await this.readStored('ad_tracking');
    if (!isRecord(stored)) return stored;
    let migrated = false;
    const next: Record<string, unknown> = { ...stored };
    for (const platform of AD_PLATFORMS) {
      const row = stored[platform.id];
      if (!isRecord(row)) continue;
      const token = asString(row.accessToken);
      if (!token) continue;
      if (EncryptionService.isEncrypted(token)) {
        try {
          next[platform.id] = {
            ...row,
            accessToken: this.encryption.decrypt(token),
          };
        } catch (err) {
          this.logger.error(
            `Stored ${platform.id} ad token cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); ${platform.id} dispatch is disabled until the token is re-entered: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          next[platform.id] = { ...row, accessToken: undefined };
        }
      } else if (this.encryption.isConfigured()) {
        // Legacy plaintext row: migrate it now (no-op without a key).
        migrated = true;
      }
    }
    if (migrated) {
      try {
        await this.store('ad_tracking', stored);
        this.logger.log(
          'Migrated legacy plaintext ad token(s) to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `Ad token re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return next;
  }

  /**
   * SMTP precedence (same rule as DEFAULT_PLAN_VERSION_ID): env wins when
   * SMTP_HOST is set; otherwise the stored PlatformSetting; otherwise
   * unconfigured. The stored setting is kept even while env wins, so
   * removing the env vars later reveals it again.
   */
  private async loadSmtp(): Promise<void> {
    const envHost = (process.env.SMTP_HOST ?? '').trim();
    if (envHost) {
      const envFrom = splitFrom(
        process.env.SMTP_FROM ?? process.env.PLATFORM_MAIL_FROM ?? '',
      );
      this.smtp = {
        host: envHost,
        port: Number(process.env.SMTP_PORT ?? 587) || 587,
        secure: process.env.SMTP_SECURE === 'true',
        user: (process.env.SMTP_USER ?? '').trim(),
        pass: process.env.SMTP_PASS || undefined,
        from: envFrom.email,
        fromName: envFrom.name,
        configured: true,
        source: 'env',
      };
      return;
    }
    const stored = await this.readSmtpStored();
    if (isRecord(stored) && asString(stored.host)) {
      // Legacy rows stored "Name <email>" in `from` with no fromName —
      // parse it on read so the console shows two clean fields.
      const storedFrom = splitFrom(asString(stored.from));
      this.smtp = {
        host: asString(stored.host),
        port: asNumber(stored.port, 587),
        secure: asBoolean(stored.secure, false),
        user: asString(stored.user),
        pass: asString(stored.pass) || undefined,
        from: storedFrom.email,
        fromName: asString(stored.fromName) || storedFrom.name,
        configured: true,
        source: 'setting',
      };
      return;
    }
    const fallbackFrom = splitFrom(process.env.PLATFORM_MAIL_FROM ?? '');
    this.smtp = {
      host: '',
      port: 587,
      secure: false,
      user: '',
      pass: undefined,
      from: fallbackFrom.email,
      fromName: fallbackFrom.name,
      configured: false,
      source: 'none',
    };
  }

  private validateSmtp(config: SmtpSettings): void {
    if (!config.host) {
      throw new BadRequestException('SMTP host is required');
    }
    if (
      !Number.isInteger(config.port) ||
      config.port < 1 ||
      config.port > 65535
    ) {
      throw new BadRequestException('SMTP port must be between 1 and 65535');
    }
    if (config.from && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.from)) {
      throw new BadRequestException('SMTP from must be a valid email');
    }
    if (config.fromName.length > SMTP_FROM_NAME_MAX_LENGTH) {
      throw new BadRequestException(
        `SMTP sender name must be at most ${SMTP_FROM_NAME_MAX_LENGTH} characters`,
      );
    }
  }

  private async readStored(key: string): Promise<unknown> {
    try {
      if (this.secretEnabled() && SECRET_SETTING_KEYS.has(key)) {
        // P12-C boot/reload load path: system identity, strict
        // secret purpose; decrypt-at-load stays in the callers.
        return await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'internal-settings-secret',
            purpose: 'settings.secret.read' as PlatformPurpose,
            operationClass: 'read',
          }),
          (tx) => secretSettingValue(tx, key),
        );
      }
      if (this.readsEnabled() && NON_SECRET_SETTING_KEYS.has(key)) {
        // Boot/reload load path: no operator — system identity (D2).
        return await this.platformDb!.withPlatform(
          mintSystemContext({
            job: 'settings-load',
            purpose: 'settings.read' as never,
            operationClass: 'read',
          }),
          (tx) => nonSecretSettingValue(tx, key),
        );
      }
      // Prisma fallback: secret-bearing keys when settings.secret
      // is OFF/unregistered, and any unreviewed future key.
      // See settings.drizzle.ts.
      const row = await this.prisma.platformSetting.findUnique({
        where: { key },
      });
      return row?.value ?? null;
    } catch (err) {
      this.logger.warn(
        `PlatformSetting.${key} unavailable; using defaults: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /**
   * Read the stored SMTP setting with `pass` decrypted when it is
   * ciphertext. A legacy PLAINTEXT password is lazily migrated: it is
   * returned as-is for this boot and re-encrypted at rest (when a key is
   * configured) so the next read finds ciphertext. An undecryptable
   * password (missing/rotated key) fails closed — the setting is treated
   * as absent and the operator gets a loud log line, never a silent
   * plaintext fallback.
   */
  private async readSmtpStored(): Promise<unknown> {
    const stored = await this.readStored('smtp');
    if (!isRecord(stored) || !asString(stored.pass)) return stored;
    const pass = asString(stored.pass);
    if (EncryptionService.isEncrypted(pass)) {
      try {
        return { ...stored, pass: this.encryption.decrypt(pass) };
      } catch (err) {
        this.logger.error(
          `Stored SMTP password cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); SMTP is unconfigured until the password is re-entered: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return { ...stored, pass: undefined, host: '' };
      }
    }
    // Legacy plaintext row: migrate it now (no-op without a key).
    if (this.encryption.isConfigured()) {
      try {
        await this.store('smtp', stored);
        this.logger.log(
          'Migrated a legacy plaintext SMTP password to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `SMTP password re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return stored;
  }

  /**
   * Read the stored sms_gateway setting with `apiKey` decrypted when
   * it is ciphertext (same pattern as readSmtpStored). A legacy
   * PLAINTEXT key is lazily migrated; an undecryptable key fails
   * closed — the gateway reads as unconfigured and the operator gets
   * a loud log line, never a silent plaintext fallback.
   */
  private async readSmsGatewayStored(): Promise<unknown> {
    const stored = await this.readStored('sms_gateway');
    if (!isRecord(stored) || !asString(stored.apiKey)) return stored;
    const apiKey = asString(stored.apiKey);
    if (EncryptionService.isEncrypted(apiKey)) {
      try {
        return { ...stored, apiKey: this.encryption.decrypt(apiKey) };
      } catch (err) {
        this.logger.error(
          `Stored SMS gateway apiKey cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); SMS gateway is unconfigured until the key is re-entered: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return { ...stored, apiKey: undefined, provider: null };
      }
    }
    // Legacy plaintext row: migrate it now (no-op without a key).
    if (this.encryption.isConfigured()) {
      try {
        await this.store('sms_gateway', stored);
        this.logger.log(
          'Migrated a legacy plaintext SMS gateway apiKey to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `SMS gateway apiKey re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return stored;
  }

  /**
   * Read the stored OAuth setting with each clientSecret decrypted
   * when it is ciphertext. A secret that cannot be decrypted disables
   * just that provider (unlike the SMS gateway, where one key guards
   * the whole gateway). A legacy PLAINTEXT secret is returned as-is
   * for this boot and re-encrypted at rest (when a key is configured).
   */
  private async readOAuthStored(): Promise<unknown> {
    const stored = await this.readStored('oauth');
    if (!isRecord(stored)) return stored;
    let migrated = false;
    const next: Record<string, unknown> = { ...stored };
    for (const provider of OAUTH_PROVIDERS) {
      const row = stored[provider];
      if (!isRecord(row)) continue;
      const secret = asString(row.clientSecret);
      if (!secret) continue;
      if (EncryptionService.isEncrypted(secret)) {
        try {
          next[provider] = {
            ...row,
            clientSecret: this.encryption.decrypt(secret),
          };
        } catch (err) {
          this.logger.error(
            `Stored OAuth ${provider} clientSecret cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); ${provider} is disabled until the secret is re-entered: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          next[provider] = {
            ...row,
            clientSecret: undefined,
            enabled: false,
          };
        }
      } else if (this.encryption.isConfigured()) {
        migrated = true;
      }
    }
    if (migrated) {
      try {
        await this.store('oauth', stored);
        this.logger.log(
          'Migrated legacy plaintext OAuth clientSecrets to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `OAuth clientSecret re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return next;
  }

  /**
   * Read the stored shopify_oauth setting with `clientSecret`
   * decrypted when it is ciphertext (same pattern as
   * readSmsGatewayStored). A legacy PLAINTEXT secret is lazily
   * migrated; an undecryptable secret fails closed — the row reads
   * as disabled/unconfigured and the operator gets a loud log line,
   * never a silent plaintext fallback.
   */
  private async readShopifyOAuthStored(): Promise<unknown> {
    const stored = await this.readStored(SHOPIFY_OAUTH_SETTING_KEY);
    if (!isRecord(stored) || !asString(stored.clientSecret)) return stored;
    const secret = asString(stored.clientSecret);
    if (EncryptionService.isEncrypted(secret)) {
      try {
        return { ...stored, clientSecret: this.encryption.decrypt(secret) };
      } catch (err) {
        this.logger.error(
          `Stored Shopify OAuth clientSecret cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); Shopify one-click connect is disabled until the secret is re-entered: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return { ...stored, clientSecret: undefined, enabled: false };
      }
    }
    if (this.encryption.isConfigured()) {
      try {
        await this.store(SHOPIFY_OAUTH_SETTING_KEY, stored);
        this.logger.log(
          'Migrated a legacy plaintext Shopify OAuth clientSecret to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `Shopify OAuth clientSecret re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return stored;
  }

  /**
   * Read the stored inbox_channel_apps setting with each secret
   * (meta.appSecret, meta.verifyToken, tiktok.clientSecret) decrypted
   * when it is ciphertext. A secret that cannot be decrypted disables
   * just that channel (same posture as readOAuthStored). A legacy
   * PLAINTEXT secret is returned as-is for this boot and re-encrypted
   * at rest (when a key is configured).
   */
  private async readInboxChannelAppsStored(): Promise<unknown> {
    const stored = await this.readStored(INBOX_CHANNEL_APPS_SETTING_KEY);
    if (!isRecord(stored)) return stored;
    const secretFields: [string, string][] = [
      ['meta', 'appSecret'],
      ['meta', 'verifyToken'],
      ['tiktok', 'clientSecret'],
    ];
    let migrated = false;
    const next: Record<string, unknown> = { ...stored };
    for (const [channel, field] of secretFields) {
      const row = next[channel];
      if (!isRecord(row)) continue;
      const secret = asString(row[field]);
      if (!secret) continue;
      if (EncryptionService.isEncrypted(secret)) {
        try {
          next[channel] = { ...row, [field]: this.encryption.decrypt(secret) };
        } catch (err) {
          this.logger.error(
            `Stored inbox ${channel} ${field} cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); ${channel} channel connect is disabled until the secret is re-entered: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          next[channel] = { ...row, [field]: undefined, enabled: false };
        }
      } else if (this.encryption.isConfigured()) {
        migrated = true;
      }
    }
    if (migrated) {
      try {
        await this.store(INBOX_CHANNEL_APPS_SETTING_KEY, stored);
        this.logger.log(
          'Migrated legacy plaintext inbox channel app secrets to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `Inbox channel app secret re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return next;
  }

  /**
   * Read the stored marketing_attribution_apps setting with each
   * secret (meta.appSecret, google.clientSecret,
   * google.developerToken, tiktok.appSecret) decrypted when it is
   * ciphertext. A secret that cannot be decrypted disables just that
   * provider (same posture as readInboxChannelAppsStored). A legacy
   * PLAINTEXT secret is returned as-is for this boot and re-encrypted
   * at rest (when a key is configured).
   */
  private async readMarketingAttributionAppsStored(): Promise<unknown> {
    const stored = await this.readStored(
      MARKETING_ATTRIBUTION_APPS_SETTING_KEY,
    );
    if (!isRecord(stored)) return stored;
    let migrated = false;
    const next: Record<string, unknown> = { ...stored };
    for (const [provider, field] of MARKETING_ATTRIBUTION_SECRET_FIELDS) {
      const row = next[provider];
      if (!isRecord(row)) continue;
      const secret = asString(row[field]);
      if (!secret) continue;
      if (EncryptionService.isEncrypted(secret)) {
        try {
          next[provider] = { ...row, [field]: this.encryption.decrypt(secret) };
        } catch (err) {
          this.logger.error(
            `Stored marketing attribution ${provider} ${field} cannot be decrypted (APP_ENCRYPTION_KEY missing or rotated); ${provider} attribution connect is disabled until the secret is re-entered: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          next[provider] = { ...row, [field]: undefined, enabled: false };
        }
      } else if (this.encryption.isConfigured()) {
        migrated = true;
      }
    }
    if (migrated) {
      try {
        await this.store(MARKETING_ATTRIBUTION_APPS_SETTING_KEY, stored);
        this.logger.log(
          'Migrated legacy plaintext marketing attribution app secrets to encrypted storage',
        );
      } catch (err) {
        this.logger.warn(
          `Marketing attribution app secret re-encryption failed; using the plaintext row this boot: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return next;
  }

  private async store(key: string, value: unknown, writeCtx?: SettingsWriteContext): Promise<void> {
    // The SMTP password is encrypted at rest (AES-256-GCM); every other
    // setting is stored as-is. An already-encrypted value is left alone.
    if (key === 'sms_gateway' && isRecord(value)) {
      const apiKey = asString(value.apiKey);
      if (apiKey && !EncryptionService.isEncrypted(apiKey)) {
        value = { ...value, apiKey: this.encryption.encrypt(apiKey) };
      }
    }
    if (key === 'smtp' && isRecord(value)) {
      const pass = asString(value.pass);
      if (pass && !EncryptionService.isEncrypted(pass)) {
        value = { ...value, pass: this.encryption.encrypt(pass) };
      }
    }
    // Ad tracking access tokens are encrypted the same way, per
    // platform (the ad_tracking row is a record keyed by platform id).
    if (key === 'ad_tracking' && isRecord(value)) {
      const next: Record<string, unknown> = {};
      for (const [platformId, cfg] of Object.entries(value)) {
        if (!isRecord(cfg)) {
          next[platformId] = cfg;
          continue;
        }
        const token = asString(cfg.accessToken);
        next[platformId] =
          token && !EncryptionService.isEncrypted(token)
            ? { ...cfg, accessToken: this.encryption.encrypt(token) }
            : cfg;
      }
      value = next;
    }
    // OAuth client secrets are encrypted the same way, per provider
    // (the oauth row is a record keyed by provider id).
    if (key === 'oauth' && isRecord(value)) {
      const next: Record<string, unknown> = {};
      for (const [providerId, cfg] of Object.entries(value)) {
        if (!isRecord(cfg)) {
          next[providerId] = cfg;
          continue;
        }
        const secret = asString(cfg.clientSecret);
        next[providerId] =
          secret && !EncryptionService.isEncrypted(secret)
            ? { ...cfg, clientSecret: this.encryption.encrypt(secret) }
            : cfg;
      }
      value = next;
    }
    // Shopify OAuth client secret, encrypted the same way.
    if (key === SHOPIFY_OAUTH_SETTING_KEY && isRecord(value)) {
      const secret = asString(value.clientSecret);
      if (secret && !EncryptionService.isEncrypted(secret)) {
        value = { ...value, clientSecret: this.encryption.encrypt(secret) };
      }
    }
    // Unified Inbox channel-app secrets, encrypted the same way, per
    // channel (meta.appSecret, meta.verifyToken, tiktok.clientSecret).
    if (key === INBOX_CHANNEL_APPS_SETTING_KEY && isRecord(value)) {
      const secretFields: [string, string][] = [
        ['meta', 'appSecret'],
        ['meta', 'verifyToken'],
        ['tiktok', 'clientSecret'],
      ];
      const next: Record<string, unknown> = { ...value };
      for (const [channel, field] of secretFields) {
        const row = next[channel];
        if (!isRecord(row)) continue;
        const secret = asString(row[field]);
        if (secret && !EncryptionService.isEncrypted(secret)) {
          next[channel] = { ...row, [field]: this.encryption.encrypt(secret) };
        }
      }
      value = next;
    }
    // Marketing Attribution app secrets, encrypted the same way, per
    // provider (meta.appSecret, google.clientSecret,
    // google.developerToken, tiktok.appSecret).
    if (key === MARKETING_ATTRIBUTION_APPS_SETTING_KEY && isRecord(value)) {
      const next: Record<string, unknown> = { ...value };
      for (const [provider, field] of MARKETING_ATTRIBUTION_SECRET_FIELDS) {
        const row = next[provider];
        if (!isRecord(row)) continue;
        const secret = asString(row[field]);
        if (secret && !EncryptionService.isEncrypted(secret)) {
          next[provider] = {
            ...row,
            [field]: this.encryption.encrypt(secret),
          };
        }
      }
      value = next;
    }
    if (this.secretWritesEnabledFor(key)) {
      // P12-C secret write, Packet27-B migrate leg wired:
      // operator updates carry writeCtx (controller threads it);
      // the lazy plaintext re-encryption migration (no writeCtx,
      // read*Stored boot/reload legs) mints the registered
      // SYSTEM job 'settings-migrate' for purpose
      // settings.secret.write. Audit after is presence only —
      // the stored value never enters the audit payload. The
      // migrate leg gains one SYSTEM audit row vs Prisma's
      // unaudited store (D1).
      if (writeCtx && (!writeCtx.actor?.id || !writeCtx.actor.role)) {
        throw new BadRequestException(
          'Operator identity with role is required for this write',
        );
      }
      const ctx = writeCtx
        ? mintOperatorContext({
            operatorId: writeCtx.actor!.id,
            role: writeCtx.actor!.role as PlatformRole,
            purpose: 'settings.secret.write' as PlatformPurpose,
            operationClass: 'write',
          })
        : mintSystemContext({
            job: 'settings-migrate',
            purpose: 'settings.secret.write' as PlatformPurpose,
            operationClass: 'write',
          });
      await this.platformDb!.withPlatform(
        ctx,
        (tx) => upsertSecretSetting(tx, key, value, new Date()),
        {
          audit: writeCtx
            ? {
                action: writeCtx.action,
                entity: 'PlatformSetting',
                entityId: writeCtx.entityId,
                before: writeCtx.before,
                after: writeCtx.after ?? { key, updated: true },
              }
            : {
                action: 'settings.secret.reencrypted',
                entity: 'PlatformSetting',
                entityId: key,
                after: { key, updated: true },
              },
        },
      );
      return;
    }
    if (this.writesEnabledFor(key)) {
      // Fail closed: a non-secret write with the closure on must
      // carry operator identity + audit context (D1). Secret keys
      // never reach here — writesEnabledFor is allowlist-gated and
      // their encryption transforms above stay Prisma-pinned.
      if (!writeCtx?.actor?.id || !writeCtx.actor.role) {
        throw new BadRequestException(
          'Operator identity with role is required for this write',
        );
      }
      await this.platformDb!.withPlatform(
        mintOperatorContext({
          operatorId: writeCtx.actor.id,
          role: writeCtx.actor.role as PlatformRole,
          purpose: 'settings.write' as never,
          operationClass: 'write',
        }),
        (tx) => upsertNonSecretSetting(tx, key, value, new Date()),
        {
          audit: {
            action: writeCtx.action,
            entity: 'PlatformSetting',
            entityId: writeCtx.entityId,
            before: writeCtx.before,
            after: writeCtx.after ?? value,
          },
        },
      );
      return;
    }
    await this.prisma.platformSetting.upsert({
      where: { key },
      update: { value: value as any },
      create: { key, value: value as any },
    });
  }
}
