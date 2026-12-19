import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import { ModuleRef } from '@nestjs/core';
import { notifyBridgeConfigChanged } from '../stores/bridge-notify';
import {
  Controller,
  Get,
  Inject,
  Post,
  Put,
  Body,
  Param,
  Query,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Optional,
  Res,
  Logger,
} from '@nestjs/common';
import { FeatureFlagsService } from '@ecomate/feature-flags';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { MediaService } from '../media/media.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { CacheService } from '../cache/cache.service';
import { CachePurgeService } from '../cache-purge/cache-purge.service';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { SmsAvailabilityService } from './sms-availability.service';
import { PlatformOAuthProvidersService } from './platform-oauth-providers.service';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import {
  resolveMetaDestinations,
  publicMetaDestinations,
  validateMetaDestinations,
} from '../tracking/destinations';
import * as nodemailer from 'nodemailer';
import type { FastifyReply } from 'fastify';
import {
  buildAdminPwaManifest,
  buildInboxPwaManifest,
  buildPosPwaManifest,
  buildStorefrontPwaManifest,
  renderAdminPwaIcon,
  type AdminPwaBranding,
  type AdminPwaIconKind,
} from './admin-pwa';
import {
  buildStarterFooter,
  findBrokenFooterItems,
  footerRefIds,
  migrateLegacyFooter,
  resolveFooterGroups,
  validateFooterConfig,
  type FooterConfig,
  type FooterEntityRef,
  type FooterPageRef,
} from './footer-config';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SystemSettingsDrizzleRepository } from './system-settings-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  SystemSettingsSecretPresenceDrizzleRepository,
  systemSettingsDrizzleSecretPresence,
} from './system-settings-secret-presence-drizzle.repository';
import {
  SystemSettingsSecretWriteDrizzleRepository,
  systemSettingsDrizzleSecretWrite,
} from './system-settings-secret-write-drizzle.repository';
import {
  SystemSettingsTrackingDestinationSecretDrizzleRepository,
  systemSettingsDrizzleTrackingDestinationSecret,
} from './system-settings-tracking-destination-secret-drizzle.repository';

interface HeroSlide {
  image: string;
  link?: string;
  alt?: string;
}

interface StoreSystem {
  id: string;
  name: string;
  logo: string;
  display: 'name' | 'logo' | 'name+logo';
}

type CatalogImageRatioPreset = 'square' | '4-3' | '3-4' | '16-9';
type CatalogImageRatioScope = 'all' | 'product' | 'combo';
type CatalogImageRatioMode = 'preset' | 'custom';

interface CatalogImageRatio {
  mode: CatalogImageRatioMode;
  preset?: CatalogImageRatioPreset;
  custom?: { width: number; height: number };
  scope: CatalogImageRatioScope;
}

const DEFAULT_CATALOG_IMAGE_RATIO: CatalogImageRatio = {
  mode: 'preset',
  preset: 'square',
  scope: 'all',
};

function parseCatalogImageRatio(
  raw: string | undefined | null,
): CatalogImageRatio {
  if (!raw) return { ...DEFAULT_CATALOG_IMAGE_RATIO };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_CATALOG_IMAGE_RATIO };
  }
  if (!parsed || typeof parsed !== 'object')
    return { ...DEFAULT_CATALOG_IMAGE_RATIO };

  const obj = parsed as Record<string, unknown>;
  const scope: CatalogImageRatioScope =
    obj['scope'] === 'product' ||
    obj['scope'] === 'combo' ||
    obj['scope'] === 'all'
      ? obj['scope']
      : 'all';

  if (
    obj['mode'] === 'custom' &&
    obj['custom'] &&
    typeof obj['custom'] === 'object'
  ) {
    const custom = obj['custom'] as Record<string, unknown>;
    const w = Number(custom['width']);
    const h = Number(custom['height']);
    if (
      Number.isInteger(w) &&
      Number.isInteger(h) &&
      w > 0 &&
      h > 0 &&
      w <= 999 &&
      h <= 999
    ) {
      return { mode: 'custom', custom: { width: w, height: h }, scope };
    }
    return { ...DEFAULT_CATALOG_IMAGE_RATIO, scope };
  }

  if (obj['mode'] === 'preset') {
    const preset: CatalogImageRatioPreset =
      obj['preset'] === 'square' ||
      obj['preset'] === '4-3' ||
      obj['preset'] === '3-4' ||
      obj['preset'] === '16-9'
        ? obj['preset']
        : 'square';
    return { mode: 'preset', preset, scope };
  }

  return { ...DEFAULT_CATALOG_IMAGE_RATIO, scope };
}

function validateCatalogImageRatio(raw: string): CatalogImageRatio {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestException('catalogImageRatio must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new BadRequestException('catalogImageRatio must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  const scope: CatalogImageRatioScope =
    obj['scope'] === 'product' ||
    obj['scope'] === 'combo' ||
    obj['scope'] === 'all'
      ? obj['scope']
      : 'all';

  if (obj['mode'] === 'custom') {
    if (!obj['custom'] || typeof obj['custom'] !== 'object') {
      throw new BadRequestException(
        'catalogImageRatio custom requires width and height',
      );
    }
    const custom = obj['custom'] as Record<string, unknown>;
    const w = Number(custom['width']);
    const h = Number(custom['height']);
    if (
      !Number.isInteger(w) ||
      !Number.isInteger(h) ||
      w < 1 ||
      h < 1 ||
      w > 999 ||
      h > 999
    ) {
      throw new BadRequestException(
        'catalogImageRatio custom width and height must be integers between 1 and 999',
      );
    }
    return { mode: 'custom', custom: { width: w, height: h }, scope };
  }

  if (obj['mode'] === 'preset') {
    const preset: CatalogImageRatioPreset =
      obj['preset'] === 'square' ||
      obj['preset'] === '4-3' ||
      obj['preset'] === '3-4' ||
      obj['preset'] === '16-9'
        ? obj['preset']
        : 'square';
    return { mode: 'preset', preset, scope };
  }

  throw new BadRequestException(
    'catalogImageRatio mode must be "preset" or "custom"',
  );
}

// Canonical domain (SystemSetting `canonical_domain`) — THE centralized
// source for the storefront's public origin (sitemap, robots, canonical
// URLs, metadataBase). Rules mirror the storefront's isPublicHttpsOrigin
// (apps/storefront/lib/site-url.ts) exactly, so a value the backend
// accepts is one the storefront trusts: public https:// URL, NO port,
// no userinfo, never example.com, never an internal host. The parse
// result carries the precise reason so an invalid save fails with a 400
// naming the problem — a bad value must never be persisted.
type CanonicalDomainResult =
  { ok: true; origin: string } | { ok: false; reason: string };

function isInternalCanonicalHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'backend' || h === 'localhost' || h === '127.0.0.1' || h === '::1')
    return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  const m = h.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function parseCanonicalDomain(raw: string): CanonicalDomainResult {
  const value = (raw || '').trim().replace(/\/$/, '');
  // Empty clears the setting (the storefront then falls back to the
  // deployment-derived domain / request host) — not an error.
  if (!value) return { ok: true, origin: '' };
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return {
      ok: false,
      reason:
        'canonical_domain must be a valid URL, e.g. https://demo.ecomate.bd',
    };
  }
  if (u.protocol !== 'https:') {
    return {
      ok: false,
      reason: `canonical_domain must use https:// (got ${u.protocol}//${u.host})`,
    };
  }
  if (u.port) {
    return {
      ok: false,
      reason: `canonical_domain must not include a port (got :${u.port})`,
    };
  }
  if (!u.hostname) {
    return {
      ok: false,
      reason:
        'canonical_domain must include a domain, e.g. https://demo.ecomate.bd',
    };
  }
  if (u.hostname === 'example.com') {
    return {
      ok: false,
      reason:
        'canonical_domain must not be example.com — save the store’s real public domain',
    };
  }
  if (u.username || u.password) {
    return {
      ok: false,
      reason: 'canonical_domain must not include a username or password',
    };
  }
  if (isInternalCanonicalHostname(u.hostname)) {
    return {
      ok: false,
      reason: `canonical_domain must be a public domain, not an internal host (got ${u.hostname})`,
    };
  }
  // URL.origin normalises: lowercases the host, drops a default :443.
  return { ok: true, origin: u.origin };
}

function validateCanonicalDomain(raw: string): string {
  const parsed = parseCanonicalDomain(raw);
  if (!parsed.ok) throw new BadRequestException(parsed.reason);
  return parsed.origin;
}

// Effective canonical domain for the storefront-config payload: the
// saved `canonical_domain` value first; when unset, derive from the
// tenant's deployment domain (CLIENT_DOMAIN). Returns '' when neither
// yields a valid public https origin — the caller then omits the key
// and the storefront falls through to the request host.
function resolveCanonicalDomain(
  map: Record<string, string>,
  mainHost?: string | null,
): string {
  // The tenant's chosen main host is the canonical host. It wins over a
  // stale saved canonical_domain (e.g. the old redirect alias or faah
  // host), so sitemap/robots/metadata follow Make-main automatically.
  if (mainHost) {
    const main = parseCanonicalDomain(`https://${mainHost}`);
    if (main.ok && main.origin) return main.origin;
  }
  const saved = parseCanonicalDomain(map['canonical_domain'] || '');
  if (saved.ok && saved.origin) return saved.origin;
  const clientDomain = (process.env.CLIENT_DOMAIN || '').trim();
  if (!clientDomain) return '';
  const derived = parseCanonicalDomain(`https://${clientDomain}`);
  return derived.ok ? derived.origin : '';
}

/**
 * SECURITY (2026-12-09 audit): SystemSetting rows hold live credentials
 * (storage_r2_secret_key, courier_hoorin_api_key, marketing_app_secret,
 * marketing_webhook_app_secret, …), but GET /system-settings redacted
 * only smtp_pass + the tracking tokens — every other secret was returned
 * in plaintext to any staff role on the endpoint (employee included).
 * Redaction is now pattern-based so a future secret-bearing key is
 * covered by default, not by remembering to extend a list. Presence is
 * reported as `<key>_set`; the write path treats an empty (or mask)
 * submission for such a key as "keep the stored one", so editors that
 * round-trip the redacted map cannot wipe a credential.
 */
const SECRET_SETTING_KEY_RE =
  /(secret|password|passwd|_pass$|access_token|api_key|private_key|credential)/i;

export function isSecretSettingKey(key: string): boolean {
  return SECRET_SETTING_KEY_RE.test(key);
}

export function redactSecretSettings(
  map: Record<string, string>,
): Record<string, string> {
  for (const key of Object.keys(map)) {
    // smtp_pass keeps its historical '********' mask (set by the caller).
    if (key.endsWith('_set') || key === 'smtp_pass') continue;
    if (isSecretSettingKey(key) && map[key]) {
      map[`${key}_set`] = 'true';
      map[key] = '';
    }
  }
  return map;
}

@Controller('system-settings')
export class SystemSettingsController {
  private readonly logger = new Logger(SystemSettingsController.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly media: MediaService,
    private readonly mediaResolver: MediaResolverService,
    private readonly cache: CacheService,
    private readonly featureFlags: FeatureFlagsService,
    private readonly cachePurge: CachePurgeService,
    @Optional()
    private readonly entitlements?: TenantEntitlementsService,
    // SMS gateway phase: 8th param, @Optional so existing direct
    // constructions (specs) keep working — undefined means "unknown",
    // which fails closed to phone OTP off.
    @Optional()
    private readonly smsAvailability?: SmsAvailabilityService,
    // Platform OAuth phase: 10th param, @Optional so existing direct
    // constructions (specs) keep working — undefined means "unknown",
    // which fails closed to the env-only list below.
    @Optional()
    private readonly platformOAuthProviders?: PlatformOAuthProvidersService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional()
    private readonly moduleRef?: ModuleRef,
    // Packet13-B: appended last + @Optional so existing direct
    // constructions (specs) keep working on the Prisma path
    // (fail-to-Prisma). SystemSettingsModule imports both;
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new SystemSettingsDrizzleRepository(database)
      : undefined;
    this.drizzleSecretPresenceRepo = database
      ? new SystemSettingsSecretPresenceDrizzleRepository(database)
      : undefined;
    this.drizzleSecretWriteRepo = database
      ? new SystemSettingsSecretWriteDrizzleRepository(database)
      : undefined;
    this.drizzleTrackingDestinationSecretRepo = database
      ? new SystemSettingsTrackingDestinationSecretDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: SystemSettingsDrizzleRepository;
  private readonly drizzleSecretPresenceRepo?: SystemSettingsSecretPresenceDrizzleRepository;
  private readonly drizzleSecretWriteRepo?: SystemSettingsSecretWriteDrizzleRepository;
  private readonly drizzleTrackingDestinationSecretRepo?: SystemSettingsTrackingDestinationSecretDrizzleRepository;

  /**
   * Packet43-C 'system-settings.secret-presence' selector (flag
   * OFF): getAll + getSmtpSettings presence-only reads; secret
   * values never leave PostgreSQL on this path (see repository
   * header). Context-less / flag-off = Prisma redaction path.
   */
  private drizzleSecretPresence() {
    return systemSettingsDrizzleSecretPresence(
      this.flags,
      this.drizzleSecretPresenceRepo,
    );
  }

  /**
   * Packet44-C 'system-settings.secret-write' selector (flag
   * OFF): set() secret-key leg + updateSmtpSettings write-only
   * upserts; stored secrets never leave PostgreSQL on this
   * path (see repository header). Context-less / flag-off =
   * Prisma legs. Resolved only for secret/SMTP writes so
   * other writes never gain a tenant-context requirement.
   */
  private drizzleSecretWrite() {
    return systemSettingsDrizzleSecretWrite(
      this.flags,
      this.drizzleSecretWriteRepo,
    );
  }

  /**
   * Packet45-C 'system-settings.tracking-destination-secret'
   * selector (flag OFF): tracking_meta_destinations set()
   * leg — presence-only stored-token read, keep-stored merge
   * in SQL, stored tokens never leave PostgreSQL on this
   * path (see repository header). Context-less / flag-off =
   * Prisma merge leg. Resolved only for that key so other
   * writes never gain a tenant-context requirement.
   */
  private drizzleTrackingDestinationSecret() {
    return systemSettingsDrizzleTrackingDestinationSecret(
      this.flags,
      this.drizzleTrackingDestinationSecretRepo,
    );
  }

  /**
   * Dual-path SAFE-read selection (packet13-B, tags pattern):
   * the closure-flag system is the only enable path —
   * 'system-settings.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SYSTEM_SETTINGS_READS (+ optional tenant
   * cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else is the Prisma path. Rollback is
   * flipping the closure flag off.
   *
   * Only non-secret reads convert (allowlisted branding/PWA
   * keys, menu_config, inventory_enabled, footer refs,
   * shipping/payment options). Reads that return secret
   * values — getAll, the storefront settings dump,
   * getSmtpSettings/testSmtp, getStorageConfig — stay on
   * Prisma with redaction untouched, as do all writes and
   * write-closure reads; see
   * system-settings-drizzle.repository.ts. The repository
   * additionally refuses secret-bearing keys outright.
   *
   * requireTenantId() runs only once Drizzle is selected, so
   * the Prisma path never gains a tenant-context requirement
   * it did not have. Enabled but no DatabaseService wired
   * throws instead of silently serving Prisma. Callers
   * resolve selection OUTSIDE their error-swallowing
   * wrappers so misconfiguration is never masked as an
   * empty result. 'system-settings.reads' registry entry +
   * env companions land in the coordinator integration
   * packet; defaults off.
   */
  private drizzleRead(): {
    repository: SystemSettingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('system-settings.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "system-settings.reads" is enabled but ' +
          'DatabaseService is not wired into ' +
          'SystemSettingsModule; refusing to silently fall ' +
          'back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Allowlisted non-secret settings as a key->value map.
   * Packet53-G shadow (OFF): on the Prisma path the assembled
   * map dual-read compares vs settingsByKeys; secret-bearing
   * keys are refused by the repository and never wired here,
   * and secret reads/writes are never dual-executed.
   */
  private async settingsMapRead(
    keys: string[],
  ): Promise<Record<string, string>> {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const settings = await drizzle.repository.settingsByKeys(
        drizzle.tenantId,
        keys,
      );
      const map: Record<string, string> = {};
      for (const s of settings) map[s.key] = s.value;
      return map;
    }
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const settings = await this.prisma.systemSetting.findMany({
        where: { key: { in: keys } },
      });
      const map: Record<string, string> = {};
      for (const s of settings) map[s.key] = s.value;
      return map;
    };
    return (
      (await shadowReadOrNull(
        this.shadow,
        'system-settings.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const settings = await repo.settingsByKeys(tenantId, keys);
              const map: Record<string, string> = {};
              for (const s of settings) map[s.key] = s.value;
              return map;
            }
          : null,
      )) ?? prismaRead()
    );
  }

  /**
   * Dual-path write selection (packet20i):
   * 'system-settings.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SYSTEM_SETTINGS_WRITES (+ cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Covers ONLY set()'s
   * final upsert leg for non-secret config keys; secret
   * keys + updateSmtpSettings convert separately under
   * 'system-settings.secret-write' (packet44-C),
   * tracking_meta_destinations (embedded tokens) and the
   * footer-migration upsert stay Prisma. Enabled but
   * unwired throws.
   * ClosureKey cast pending registry entry (parent packet
   * integrates registry + env; do not enable before then).
   */
  private drizzleWrite(): {
    repository: SystemSettingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled(
        'system-settings.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "system-settings.writes" is enabled but ' +
          'DatabaseService is not wired into ' +
          'SystemSettingsModule; refusing to silently fall ' +
          'back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * The storefront config is tenant-specific. A global key let the first
   * tenant to warm the cache serve its settings (and plan features) to every
   * other tenant on the same process. Kept un-suffixed only for code paths
   * with no tenant context (unit tests / pre-middleware boot).
   */
  private storefrontConfigCacheKey(): string {
    const tenantId = getTenantContext()?.tenantId;
    return tenantId ? `storefront:config:${tenantId}` : 'storefront:config';
  }

  /**
   * Entitlement check for gated setting families. The service is a
   * required global provider in the app; the typeof guard only keeps
   * direct unit constructions (mocked `{}`) from crashing — matching
   * the absent-service convention in tracking/storage.
   */
  private canUseFeature(feature: string): boolean {
    return typeof this.featureFlags?.canUse === 'function'
      ? this.featureFlags.canUse(feature)
      : true;
  }

  /** Prisma form of getAll: loads secret values, redacts in JS. */
  private async getAllPrismaRedacted(): Promise<Record<string, string>> {
    const settings = await this.prisma.systemSetting.findMany();
    const map: Record<string, string> = {};
    for (const s of settings) map[s.key] = s.value;
    if (map['smtp_pass']) map['smtp_pass'] = '********';
    // Pattern-based sweep for every other secret-bearing key
    // (storage/courier/marketing credentials — see redactSecretSettings).
    redactSecretSettings(map);

    // SECRET REDACTION (Step 3). Provider access tokens must not be returned in a
    // list/read response — a settings dump, a support screenshot, or a browser
    // devtools capture would otherwise leak a credential that can write events
    // into a live ad dataset. Presence is reported instead (`*_set`), which is all
    // the editor needs. The write path treats an EMPTY submitted token as "keep the
    // stored one", so redacting here cannot wipe a working credential.
    for (const key of [
      'tracking_meta_access_token',
      'tracking_tiktok_access_token',
      'tracking_ga4_api_secret',
    ]) {
      if (map[key]) {
        map[`${key}_set`] = 'true';
        map[key] = '';
      }
    }

    // The destination array carries one token per destination; redact each in
    // place and expose `hasAccessToken` instead.
    if (map['tracking_meta_destinations']) {
      try {
        const parsed = JSON.parse(map['tracking_meta_destinations']);
        if (Array.isArray(parsed)) {
          map['tracking_meta_destinations'] = JSON.stringify(
            parsed.map((raw) => {
              if (!raw || typeof raw !== 'object') return raw;
              const entry = { ...(raw as Record<string, unknown>) };
              const token =
                typeof entry.accessToken === 'string' ? entry.accessToken : '';
              entry.hasAccessToken = !!token;
              entry.accessToken = '';
              return entry;
            }),
          );
        }
      } catch {
        // Malformed stored blob — leave it untouched; the resolver already falls
        // back to the legacy single-pixel settings at delivery time.
      }
    }

    return map;
  }

  @Get()
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_settings')
  async getAll() {
    const drizzle = this.drizzleSecretPresence();
    const map: Record<string, string> = drizzle
      ? await drizzle.repository.allSettingsPresence(drizzle.tenantId)
      : await this.getAllPrismaRedacted();

    // Feature-gated setting families: without the add-on entitlement
    // the generic dump must not expose SMTP / own-storage config (the
    // dedicated routes are gated the same way) — otherwise admin_settings
    // alone bypasses smtp_server / s3_storage.
    if (!this.canUseFeature('smtp_server')) {
      for (const key of Object.keys(map)) {
        if (key.startsWith('smtp_')) delete map[key];
      }
    }
    if (!this.canUseFeature('s3_storage')) {
      for (const key of Object.keys(map)) {
        if (key.startsWith('storage_')) delete map[key];
      }
    }
    if (!this.canUseFeature('admin_price_tags')) {
      delete map['price_label'];
    }

    return map;
  }

  /**
   * Login redesign (Step 1, tenant admin): a stored brand colour must be
   * a valid hex colour, otherwise the login widget falls back to the
   * storefront default — an invalid stored value must never break the
   * page or inject an arbitrary CSS value.
   */
  private brandColor(
    map: Record<string, string>,
    key: string,
    fallback: string,
  ): string {
    const value = (map[key] || '').trim();
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value)
      ? value
      : fallback;
  }

  /**
   * Login polish: the storefront header's brand display mode is the
   * FIRST entry of the `store_systems` JSON setting — the same value
   * `GET /storefront` serves as `systems[0].display` and the
   * storefront header renders. Only the three known modes pass
   * through; anything else is the storefront's own default ('name').
   */
  private brandDisplay(raw: string | undefined): 'name' | 'logo' | 'name+logo' {
    try {
      const systems = JSON.parse(raw || '[]') as unknown;
      const first = Array.isArray(systems) ? systems[0] : undefined;
      const display = (first as Record<string, unknown> | undefined)?.display;
      if (display === 'name' || display === 'logo' || display === 'name+logo') {
        return display;
      }
    } catch {
      // Malformed stored blob — fall through to the default.
    }
    return 'name';
  }

  /**
   * Login round 2: which sign-in methods the tenant admin login
   * offers, and which one opens by default. Stored as ONE JSON
   * `SystemSetting` row (`login_methods`, same precedent as the
   * `store_systems` JSON blob above — no second settings system):
   * `{ "password": true, "emailOtp": true, "phoneOtp": false,
   * "default": "password" }`.
   *
   * Rules, mirrored by `normalizeLoginMethods` in the admin
   * (`apps/admin/src/features/auth/branding.ts`) — keep the two in
   * sync:
   * - Missing / malformed / non-object value → all defaults
   *   (password + email OTP on, phone off, default password).
   * - `phoneOtp` is ALWAYS false in what this endpoint returns:
   *   phone OTP has no SMS provider yet, so offering it would be a
   *   dead button. The stored value is kept for the day a provider
   *   is wired; the settings UI shows the row disabled until then.
   * - The default must name an enabled method, else the first
   *   enabled method in order password → emailOtp → phoneOtp wins.
   * - All three off is impossible to sign in with, so it falls
   *   back to the defaults instead of locking every staff member
   *   out of the admin.
   */
  private async loginMethods(
    raw: string | undefined,
    smsAvailable: boolean,
  ): Promise<{
    password: boolean;
    emailOtp: boolean;
    phoneOtp: boolean;
    default: 'password' | 'emailOtp' | 'phoneOtp';
  }> {
    const fallback = {
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password' as const,
    };
    try {
      const parsed: unknown = JSON.parse(raw || '');
      if (!parsed || typeof parsed !== 'object') return fallback;
      const rec = parsed as Record<string, unknown>;
      const bool = (key: string, def: boolean): boolean =>
        typeof rec[key] === 'boolean' ? (rec[key] as boolean) : def;
      const password = bool('password', true);
      const emailOtp = bool('emailOtp', true);
      // SMS gateway phase: phone OTP is offered only when the tenant
      // stored it ON *and* a usable gateway exists right now
      // (platform gateway configured + SMS balance > 0 — `smsAvailable`
      // is resolved once in getPublicBranding below). No service / no
      // tenant context / any error => false — the force-off stays the
      // safe default and the stored preference is never lost, only gated.
      const phoneOtp = bool('phoneOtp', false) && smsAvailable;
      if (!password && !emailOtp && !phoneOtp) return fallback;
      const requested = rec['default'];
      const enabled: ('password' | 'emailOtp' | 'phoneOtp')[] = [];
      if (password) enabled.push('password');
      if (emailOtp) enabled.push('emailOtp');
      if (phoneOtp) enabled.push('phoneOtp');
      const def =
        requested === 'password' ||
        requested === 'emailOtp' ||
        requested === 'phoneOtp'
          ? requested
          : 'password';
      return {
        password,
        emailOtp,
        phoneOtp,
        default: enabled.includes(def) ? def : enabled[0],
      };
    } catch {
      // Malformed stored blob — fall through to the defaults.
      return fallback;
    }
  }

  /**
   * Login round 3 (+ platform OAuth): which social providers the login
   * may actually offer. Two sources, unioned — a provider shows when
   * EITHER configures it, so the row is never skipped for a missing
   * half:
   *  - platform OAuth (DEFAULT for all tenants): the console-saved
   *    settings, read by PlatformOAuthProvidersService from
   *    platform-api `GET /public/oauth-providers` (provider ids only,
   *    never secrets). This is the list the central auth service
   *    itself resolves for sign-in, so the button the login offers is
   *    exactly the one the auth service will accept.
   *  - this backend's own env (`AUTH_*_ID/SECRET`, empty = disabled,
   *    same shape as the auth service's `config.social` and the
   *    backend's own legacy `auth.config.ts`): the single-tenant
   *    behaviour, still working — a stack that wires OAuth via env
   *    keeps its buttons with no console setting.
   * A provider counts only when BOTH its id and its secret are set on
   * the env side (an id without a secret cannot complete OAuth
   * either); the platform side already applies the same rule before
   * advertising a provider. Fail-closed: any missing var, any
   * platform fetch failure (or an old stack file that does not pass
   * PLATFORM_API_URL through) means the env-only list, never a
   * guessed provider. Order is fixed (google, github, facebook) so
   * the login's count-based button layout is stable.
   */
  private async socialProviders(): Promise<
    ('google' | 'github' | 'facebook')[]
  > {
    const configured = (idVar: string, secretVar: string): boolean =>
      Boolean(
        (process.env[idVar] || '').trim() &&
        (process.env[secretVar] || '').trim(),
      );
    const envProviders: ('google' | 'github' | 'facebook')[] = [];
    if (configured('AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET'))
      envProviders.push('google');
    if (configured('AUTH_GITHUB_ID', 'AUTH_GITHUB_SECRET'))
      envProviders.push('github');
    if (configured('AUTH_FACEBOOK_ID', 'AUTH_FACEBOOK_SECRET'))
      envProviders.push('facebook');
    const platformProviders =
      (await this.platformOAuthProviders?.getPlatformProviders()) ?? [];
    const out: ('google' | 'github' | 'facebook')[] = [];
    for (const provider of ['google', 'github', 'facebook'] as const) {
      if (
        envProviders.includes(provider) ||
        platformProviders.includes(provider)
      ) {
        out.push(provider);
      }
    }
    return out;
  }

  @Public()
  @Get('branding')
  async getPublicBranding() {
    const brandingKeys = [
      'store_name',
      'admin_title',
      'admin_favicon',
      'admin_tagline',
      'storefront_favicon',
      'storefront_og_image',
      'store_logo',
      'seo_title',
      'seo_description',
      'brand_primary',
      'brand_primary_dark',
      'brand_accent',
      'brand_text',
      'brand_bg',
      'brand_success',
      'brand_danger',
      'brand_border',
      // Login polish: the storefront's own brand display mode
      // (systems[0].display) — the login header mirrors the
      // storefront header exactly, from this same setting. No
      // second display setting exists anywhere.
      'store_systems',
      // Login round 2: the sign-in methods setting (one JSON
      // row, see loginMethods above).
      'login_methods',
    ];
    const map = await this.settingsMapRead(brandingKeys);
    // SMS gateway phase: one availability check for this branding
    // response (the service caches 60 s, but a single call keeps the
    // loginMethods gate and the smsAvailable flag trivially in sync).
    const smsAvailable =
      (await this.smsAvailability?.isSmsAvailable()) === true;
    return {
      storeName: map['store_name'] || '',
      adminTitle: map['admin_title'] || '',
      adminFavicon: map['admin_favicon'] || '',
      adminTagline: map['admin_tagline'] || 'Admin Dashboard',
      storefrontFavicon: map['storefront_favicon'] || '',
      storefrontOgImage: map['storefront_og_image'] || '',
      storeLogo: map['store_logo'] || '',
      seoTitle: map['seo_title'] || '',
      seoDescription: map['seo_description'] || '',
      // Login polish: the storefront header's display mode — the
      // FIRST brand system's `display` ('name' | 'logo' |
      // 'name+logo'), exactly as `GET /storefront` serves it in
      // `systems`. Anything else (missing, malformed, unknown value)
      // is the storefront's own default: name only.
      display: this.brandDisplay(map['store_systems']),
      // Login redesign (Step 1): the tenant's own brand colours, served
      // unauthenticated so the admin login can theme itself before
      // sign-in. Same keys + defaults as GET /storefront — one default
      // family everywhere, never a per-endpoint guess.
      colors: {
        primary: this.brandColor(map, 'brand_primary', '#1446CB'),
        primaryDark: this.brandColor(map, 'brand_primary_dark', '#0F3497'),
        accent: this.brandColor(map, 'brand_accent', '#E77250'),
        text: this.brandColor(map, 'brand_text', '#0a0a0a'),
        background: this.brandColor(map, 'brand_bg', '#FFFFFF'),
        success: this.brandColor(map, 'brand_success', '#22C55E'),
        danger: this.brandColor(map, 'brand_danger', '#EF4444'),
        border: this.brandColor(map, 'brand_border', '#E5E7EB'),
      },
      // Login round 2: sign-in methods + default, validated above.
      // Served unauthenticated like the colours so the login can
      // render only the enabled methods before sign-in.
      loginMethods: await this.loginMethods(map['login_methods'], smsAvailable),
      // SMS gateway phase: whether a usable gateway exists for this
      // tenant right now — the Settings "Sign-in methods" card reads
      // this (not loginMethods.phoneOtp) to decide whether the Phone
      // row can be enabled at all. Served unauthenticated like the
      // rest of the branding: it is a capability flag, not a secret.
      smsAvailable,
      // Login round 3 (+ platform OAuth): social providers actually
      // configured — platform settings unioned with this backend's
      // env (see socialProviders above). Served unauthenticated for
      // the same reason — the login renders only configured
      // providers, never a dead button.
      socialProviders: await this.socialProviders(),
      // Central-redirect OAuth (plan §4.2): the central auth host the
      // login's social buttons navigate to (the start page lives
      // there). From AUTH_PUBLIC_URL — the same var the auth service
      // itself uses as its public URL — defaulting to the production
      // central host. Served unauthenticated like the rest of the
      // branding: it is a public hostname, not a secret. Invalid or
      // non-HTTPS values fall back to the default, never a guessed
      // host. Staging sets AUTH_PUBLIC_URL to
      // https://auth.staging.em.commercians.com in the stack env.
      centralAuthHost: this.centralAuthHost(),
    };
  }

  private async adminPwaBranding(): Promise<AdminPwaBranding> {
    const pwaKeys = [
      'store_name',
      'admin_title',
      'admin_favicon',
      'storefront_favicon',
      'store_logo',
      'brand_primary',
      'brand_bg',
    ];
    const map = await this.settingsMapRead(pwaKeys);
    return {
      storeName: map['store_name'] || '',
      adminTitle: map['admin_title'] || '',
      adminFavicon: map['admin_favicon'] || '',
      storefrontFavicon: map['storefront_favicon'] || '',
      storeLogo: map['store_logo'] || '',
      primary: this.brandColor(map, 'brand_primary', '#1446CB'),
      background: this.brandColor(map, 'brand_bg', '#FFFFFF'),
    };
  }

  /**
   * Tenant-admin PWA manifest. Caddy exposes this at
   * /admin/manifest.webmanifest after canonical-host redirect handling,
   * so the installed identity belongs to the tenant's main host. The
   * purpose is only standalone app feel; no private data is included.
   */
  @Public()
  @Get('admin-pwa-manifest')
  async getAdminPwaManifest(@Res() reply: FastifyReply) {
    const manifest = buildAdminPwaManifest(await this.adminPwaBranding());
    return reply
      .header('Content-Type', 'application/manifest+json; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(manifest);
  }

  @Public()
  @Get('admin-pwa-icon/:kind')
  async getAdminPwaIcon(
    @Param('kind') kind: string,
    @Res() reply: FastifyReply,
  ) {
    const allowed: AdminPwaIconKind[] = [
      '192',
      '512',
      'maskable-512',
      'apple-180',
    ];
    if (!allowed.includes(kind as AdminPwaIconKind)) {
      return reply.status(404).send({ message: 'Icon not found' });
    }
    const branding = await this.adminPwaBranding();
    const source = await this.adminPwaIconSource(branding);
    const icon = await renderAdminPwaIcon(
      branding,
      kind as AdminPwaIconKind,
      source,
      'admin',
    );
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'public, max-age=86400, immutable')
      .send(icon);
  }

  @Public()
  @Get('storefront-pwa-manifest')
  async getStorefrontPwaManifest(@Res() reply: FastifyReply) {
    const manifest = buildStorefrontPwaManifest(await this.adminPwaBranding());
    return reply
      .header('Content-Type', 'application/manifest+json; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(manifest);
  }

  @Public()
  @Get('storefront-pwa-icon/:kind')
  async getStorefrontPwaIcon(
    @Param('kind') kind: string,
    @Res() reply: FastifyReply,
  ) {
    const allowed: AdminPwaIconKind[] = [
      '192',
      '512',
      'maskable-512',
      'apple-180',
    ];
    if (!allowed.includes(kind as AdminPwaIconKind)) {
      return reply.status(404).send({ message: 'Icon not found' });
    }
    const branding = await this.adminPwaBranding();
    const source = await this.adminPwaIconSource(branding, true);
    const icon = await renderAdminPwaIcon(
      branding,
      kind as AdminPwaIconKind,
      source,
      'storefront',
    );
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'public, max-age=86400, immutable')
      .send(icon);
  }

  /**
   * Unified Inbox PWA manifest (separate installable app from the admin
   * PWA). Caddy exposes this at /admin/inbox-manifest.webmanifest; the
   * admin shell points its manifest link there on inbox routes only.
   */
  @Public()
  @Get('inbox-pwa-manifest')
  async getInboxPwaManifest(@Res() reply: FastifyReply) {
    const manifest = buildInboxPwaManifest(await this.adminPwaBranding());
    return reply
      .header('Content-Type', 'application/manifest+json; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(manifest);
  }

  @Public()
  @Get('pos-pwa-manifest')
  async getPosPwaManifest(@Res() reply: FastifyReply) {
    const manifest = buildPosPwaManifest(await this.adminPwaBranding());
    return reply
      .header('Content-Type', 'application/manifest+json; charset=utf-8')
      .header('Cache-Control', 'no-cache')
      .send(manifest);
  }

  @Public()
  @Get('pos-pwa-icon/:kind')
  async getPosPwaIcon(@Param('kind') kind: string, @Res() reply: FastifyReply) {
    const allowed: AdminPwaIconKind[] = [
      '192',
      '512',
      'maskable-512',
      'apple-180',
    ];
    if (!allowed.includes(kind as AdminPwaIconKind)) {
      return reply.status(404).send({ message: 'Icon not found' });
    }
    const branding = await this.adminPwaBranding();
    const source = await this.adminPwaIconSource(branding);
    const icon = await renderAdminPwaIcon(
      branding,
      kind as AdminPwaIconKind,
      source,
      'pos',
    );
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'public, max-age=86400, immutable')
      .send(icon);
  }

  private async adminPwaIconSource(
    branding: AdminPwaBranding,
    storefront = false,
  ): Promise<Buffer | null> {
    const candidates = (
      storefront
        ? [
            branding.storefrontFavicon,
            branding.storeLogo,
            branding.adminFavicon,
          ]
        : [
            branding.adminFavicon,
            branding.storefrontFavicon,
            branding.storeLogo,
          ]
    ).filter(Boolean) as string[];
    for (const candidate of candidates) {
      // Only tenant media already in EcoMate storage may be read. An
      // arbitrary external branding URL is never fetched server-side;
      // it simply falls back to the branded initials icon. Accepts the
      // legacy /uploads/ form and the new /api/files?key=… form.
      let filename = '';
      try {
        const parsed = new URL(candidate, 'http://localhost');
        if (
          parsed.pathname === '/api/files' ||
          parsed.pathname.endsWith('/api/files')
        ) {
          const key = parsed.searchParams.get('key') ?? '';
          filename = decodeURIComponent(key.split('/').pop() || '');
        } else if (parsed.pathname.startsWith('/uploads/')) {
          filename = decodeURIComponent(parsed.pathname.split('/').pop() || '');
        } else {
          continue;
        }
      } catch {
        continue;
      }
      if (!filename) continue;
      if (!filename) continue;
      try {
        return await this.storage.readMediaOriginal(filename, candidate);
      } catch {
        continue;
      }
    }
    return null;
  }

  /**
   * Central-redirect OAuth: the public central auth host, from
   * AUTH_PUBLIC_URL (default https://auth.em.commercians.com).
   * Trailing slashes are stripped; anything missing, malformed, or
   * non-HTTPS falls back to the default.
   */
  private centralAuthHost(): string {
    const fallback = 'https://auth.em.commercians.com';
    const raw = (process.env['AUTH_PUBLIC_URL'] || '').trim();
    if (!raw) return fallback;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:') return fallback;
      return url.toString().replace(/\/+$/, '');
    } catch {
      return fallback;
    }
  }

  /**
   * Footer single source of truth. Resolution order:
   * 1. versioned typed config in menu_config.footer (configured or not)
   * 2. one-time migration of legacy columns + CMS showInFooter (persisted)
   * 3. content-aware starter defaults (never persisted until tenant saves)
   * Entity refs are batch-loaded — no N+1.
   */
  private async loadFooterState(
    menuConfigRaw: string | undefined,
    // Resolved by the caller OUTSIDE error-swallowing wrappers
    // (see drizzleRead); undefined = Prisma path. The footer-
    // migration upsert below stays Prisma either way.
    drizzle?: ReturnType<SystemSettingsController['drizzleRead']>,
  ): Promise<{
    config: FooterConfig;
    groups: ReturnType<typeof resolveFooterGroups>;
    brokenItemIds: string[];
  }> {
    let menuConfig: Record<string, any> = {};
    try {
      const parsed = JSON.parse(menuConfigRaw || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        menuConfig = parsed;
      }
    } catch {
      menuConfig = {};
    }

    const pageSelect = {
      id: true,
      slug: true,
      title: true,
      type: true,
      isActive: true,
      showInFooter: true,
      sortOrder: true,
      content: true,
      config: true,
    } as const;

    let config: FooterConfig | null = null;
    const storedFooter = menuConfig.footer;
    if (storedFooter && storedFooter.version === 1) {
      const validated = validateFooterConfig(storedFooter);
      if (validated.ok && validated.value) config = validated.value;
    }

    let allPages: FooterPageRef[] | null = null;
    if (!config) {
      try {
        allPages = (
          drizzle
            ? await drizzle.repository.footerPages(drizzle.tenantId)
            : await this.prisma.cmsPage.findMany({
                select: pageSelect,
              })
        ) as FooterPageRef[];
      } catch {
        // Footer must never take the whole storefront config down.
        allPages = [];
      }
      const migrated = migrateLegacyFooter(storedFooter?.columns, allPages);
      if (migrated) {
        config = migrated;
        // Persist the migration once so the builder becomes the source
        // of truth and CMS showInFooter stops competing. Best-effort:
        // a failed write still serves the migrated footer this request.
        try {
          const nextMenu = { ...menuConfig, footer: migrated };
          await this.prisma.systemSetting.upsert({
            where: { tenantId_key: tenantCompound({ key: 'menu_config' }) },
            create: { key: 'menu_config', value: JSON.stringify(nextMenu) },
            update: { value: JSON.stringify(nextMenu) },
          });
        } catch {
          /* serve migrated config without persisting */
        }
      } else {
        config = buildStarterFooter(allPages);
      }
    }

    const { pageIds, categoryIds, brandIds } = footerRefIds(config);
    const safe = async <T>(load: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await load();
      } catch {
        return [];
      }
    };
    const [pages, categories, brands] = await Promise.all([
      allPages
        ? Promise.resolve(allPages.filter((pg) => pageIds.includes(pg.id)))
        : pageIds.length
          ? safe(
              () =>
                (drizzle
                  ? drizzle.repository.footerPagesByIds(
                      drizzle.tenantId,
                      pageIds,
                    )
                  : this.prisma.cmsPage.findMany({
                      where: { id: { in: pageIds } },
                      select: pageSelect,
                    })) as Promise<FooterPageRef[]>,
            )
          : Promise.resolve([] as FooterPageRef[]),
      categoryIds.length
        ? safe(() =>
            drizzle
              ? drizzle.repository.footerCategoriesByIds(
                  drizzle.tenantId,
                  categoryIds,
                )
              : this.prisma.category.findMany({
                  where: { id: { in: categoryIds } },
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    isActive: true,
                  },
                }),
          )
        : Promise.resolve([] as FooterEntityRef[]),
      brandIds.length
        ? safe(() =>
            drizzle
              ? drizzle.repository.footerBrandsByIds(drizzle.tenantId, brandIds)
              : this.prisma.brand.findMany({
                  where: { id: { in: brandIds } },
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    isActive: true,
                  },
                }),
          )
        : Promise.resolve([] as FooterEntityRef[]),
    ]);

    const groups = resolveFooterGroups(config, {
      pages: new Map(pages.map((pg) => [pg.id, pg])),
      categories: new Map(categories.map((c) => [c.id, c])),
      brands: new Map(brands.map((b) => [b.id, b])),
    });
    const brokenItemIds = findBrokenFooterItems(config, {
      pageIds: new Set(pages.map((pg) => pg.id)),
      categoryIds: new Set(categories.map((c) => c.id)),
      brandIds: new Set(brands.map((b) => b.id)),
    });
    return { config, groups, brokenItemIds };
  }

  /** Admin footer builder state: editable config + broken-ref warnings. */
  @Get('footer-config')
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_settings')
  async getFooterConfig(@Query('defaults') defaults?: string) {
    const drizzle = this.drizzleRead();
    if (defaults === '1') {
      const pages = (
        drizzle
          ? await drizzle.repository.footerPages(drizzle.tenantId)
          : await this.prisma.cmsPage.findMany({
              select: {
                id: true,
                slug: true,
                title: true,
                type: true,
                isActive: true,
                showInFooter: true,
                sortOrder: true,
                content: true,
                config: true,
              },
            })
      ) as FooterPageRef[];
      return {
        config: buildStarterFooter(pages),
        brokenItemIds: [] as string[],
      };
    }
    const row = drizzle
      ? await drizzle.repository.settingValue(drizzle.tenantId, 'menu_config')
      : await this.prisma.systemSetting.findFirst({
          where: { key: 'menu_config' },
        });
    const state = await this.loadFooterState(row?.value, drizzle);
    return { config: state.config, brokenItemIds: state.brokenItemIds };
  }

  @Public()
  @Get('storefront')
  async getStorefrontConfig() {
    const cacheKey = this.storefrontConfigCacheKey();
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    let result: any;
    try {
      // Packet13-B: selection resolved here, outside the
      // error-swallowing sub-read wrappers below, so a
      // misconfiguration surfaces (outer catch -> stale/500)
      // instead of masquerading as empty shipping/payment
      // data. The settings dump itself stays Prisma: it reads
      // secret values (tracking access token) internally.
      const drizzle = this.drizzleRead();
      const settings = await this.prisma.systemSetting.findMany();
      const map: Record<string, string> = {};
      for (const s of settings) map[s.key] = s.value;

      const parseJson = <T>(val: string, fallback: T): T => {
        try {
          return JSON.parse(val);
        } catch {
          return fallback;
        }
      };

      let heroSlides: HeroSlide[] = [];
      try {
        heroSlides = JSON.parse(map['hero_slides'] || '[]');
      } catch {
        heroSlides = [];
      }

      const systems = parseJson<StoreSystem[]>(
        map['store_systems'] || '[]',
        [],
      );

      // Shipping mode
      const shippingMode = map['shipping_mode'] || 'auto_district';

      // Get active shipping options
      let shippingOptions: {
        id: string;
        name: string;
        amount: number;
        sortOrder: number;
      }[] = [];
      try {
        const opts = drizzle
          ? await drizzle.repository.activeShippingOptions(drizzle.tenantId)
          : await this.prisma.shippingOption.findMany({
              where: { isActive: true },
              orderBy: { sortOrder: 'asc' },
              select: {
                id: true,
                name: true,
                amount: true,
                sortOrder: true,
              },
            });
        shippingOptions = opts.map((o) => ({ ...o, amount: Number(o.amount) }));
      } catch (err) {
        // Fallback stays (unmigrated tenant tables), but never silent:
        // checkout losing shipping options must leave a trace.
        this.logger.error(`Failed to load shipping options for storefront config: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Get active zone groups
      let shippingZones: {
        id: string;
        type: string;
        amount: number | null;
        districts: string[];
        label: string | null;
      }[] = [];
      try {
        const zones = drizzle
          ? await drizzle.repository.activeShippingZones(drizzle.tenantId)
          : await this.prisma.shippingZoneGroup.findMany({
              where: { isActive: true },
              select: {
                id: true,
                type: true,
                amount: true,
                districts: true,
                label: true,
              },
            });
        shippingZones = zones.map((z) => ({
          ...z,
          amount: z.amount ? Number(z.amount) : null,
          districts: z.districts as string[],
        }));
      } catch (err) {
        this.logger.error(`Failed to load shipping zones for storefront config: ${err instanceof Error ? err.message : String(err)}`);
      }

      let homepageSections: any[] = [];
      try {
        homepageSections = JSON.parse(map['homepage_sections'] || '[]');
      } catch {
        homepageSections = [];
      }
      // Explicit [] (new tenant) means empty; defaults only when unset.
      if (
        !Array.isArray(homepageSections) ||
        (homepageSections.length === 0 &&
          map['homepage_sections'] === undefined)
      ) {
        homepageSections = [
          {
            id: '1',
            title: 'Featured Gadgets',
            type: 'featured',
            limit: 4,
            enabled: true,
          },
          {
            id: '2',
            title: 'New Arrivals',
            type: 'new_arrivals',
            limit: 4,
            enabled: true,
          },
          {
            id: '3',
            title: 'Popular Items',
            type: 'popular',
            limit: 4,
            enabled: true,
          },
        ];
      }

      const tenantId = getTenantContext()?.tenantId;
      const mainHost = tenantId
        ? this.tenantRegistry?.resolveById(tenantId)?.mainHost
        : undefined;
      const canonicalDomain = resolveCanonicalDomain(map, mainHost);
      const footerState = await this.loadFooterState(
        map['menu_config'],
        drizzle,
      );

      const result = {
        storefrontUrl:
          map['storefront_url'] ||
          process.env.STOREFRONT_URL ||
          (process.env.CLIENT_DOMAIN
            ? `https://${process.env.CLIENT_DOMAIN}`
            : 'http://localhost:3000'),
        // Canonical domain — THE centralized source for the storefront's
        // public origin (sitemap, robots, canonical URLs, metadataBase).
        // A saved value wins. When unset, DERIVE from CLIENT_DOMAIN so
        // live tenants keep a correct canonical with ZERO action
        // (auto-seed on read — deliberately never persisted, so a wrong
        // deploy-time value can never pin a bad canonical; the
        // storefront re-validates before use and falls through to the
        // request host when nothing here parses). Omitted entirely when
        // neither a saved nor a derivable value exists.
        ...(canonicalDomain ? { canonicalDomain } : {}),
        // Search-engine indexing (D7): one flag drives robots + sitemap +
        // layout meta in lockstep. The key is present only when the tenant
        // has it stored — a missing key (pre-toggle backend) means the
        // storefront keeps its historic ON behaviour; only an explicit
        // 'false' turns indexing off. Fresh tenants are seeded 'false',
        // existing tenants were backfilled 'true' (migration
        // 20261113160000).
        ...(map['search_engine_indexing'] !== undefined
          ? { searchIndexingEnabled: map['search_engine_indexing'] === 'true' }
          : {}),
        homepageSections,
        store: {
          name: map['store_name'] || 'EcoMate',
          tagline: map['store_tagline'] || '',
          email: map['store_email'] || '',
          phone: map['store_phone'] || '',
          address: map['store_address'] || '',
        },
        systems,
        currency: {
          code: map['currency'] || 'BDT',
          symbol: map['currency_symbol'] || '৳',
        },
        delivery: {
          charge: parseFloat(map['delivery_charge'] || '0'),
          freeDeliveryMin: parseFloat(map['free_delivery_min'] || '0'),
        },
        hero: {
          slides: heroSlides,
          secondaryBanner: map['hero_secondary_banner'] || '',
          secondaryBannerAlt: map['hero_secondary_banner_alt'] || '',
        },
        social: {
          facebook: map['social_facebook'] || '',
          instagram: map['social_instagram'] || '',
          youtube: map['social_youtube'] || '',
          whatsapp: map['social_whatsapp'] || '',
          messengerUsername: map['social_messenger_username'] || '',
        },
        order: {
          whatsapp: map['order_whatsapp'] || '',
          callNumber: map['order_call_number'] || '',
          blockedPhoneMessage:
            map['blocked_phone_message'] ||
            'This phone number has been blocked. Please contact support.',
        },
        branding: {
          storefrontFavicon: map['storefront_favicon'] || '',
          storefrontOgImage: map['storefront_og_image'] || '',
          storeLogo: map['store_logo'] || '',
          adminTitle: map['admin_title'] || '',
          adminFavicon: map['admin_favicon'] || '',
          adminTagline: map['admin_tagline'] || '',
          colors: {
            primary: map['brand_primary'] || '#1446CB',
            primaryDark: map['brand_primary_dark'] || '#0F3497',
            accent: map['brand_accent'] || '#E77250',
            text: map['brand_text'] || '#0a0a0a',
            background: map['brand_bg'] || '#FFFFFF',
            success: map['brand_success'] || '#22C55E',
            danger: map['brand_danger'] || '#EF4444',
            border: map['brand_border'] || '#E5E7EB',
            shadowSoft:
              map['brand_shadow_soft'] || '0 8px 25px rgba(20,70,203,0.15)',
            shadowStrong:
              map['brand_shadow_strong'] ||
              '0 15px 45px -5px rgba(20,70,203,0.6)',
          },
        },
        seo: {
          title: map['seo_title'] || '',
          description: map['seo_description'] || '',
          keywords: map['seo_keywords'] || '',
        },
        footer: {
          description: map['footer_description'] || '',
          copyright: map['footer_copyright'] || '',
        },
        about: {
          text: map['about_us_text'] || '',
        },
        shipping: {
          info: map['shipping_info'] || '',
        },
        payment: {
          info: map['payment_info'] || '',
        },
        meta: {
          // integration_meta entitlement: unentitled tenants never load
          // the pixel, even with stored pixel settings.
          pixelEnabled:
            this.canUseFeature('integration_meta') &&
            (map['tracking_meta_enabled'] || map['meta_pixel_enabled']) ===
              'true',
          // Legacy single-pixel field, retained for backward compatibility with
          // existing consumers. New code reads `pixelIds`.
          pixelId: this.canUseFeature('integration_meta')
            ? map['tracking_meta_pixel_id'] || process.env.META_PIXEL_ID || ''
            : '',
          // Step 3 — multi-pixel browser fan-out. PUBLIC DATA ONLY: this is the
          // browser-safe projection (id/label/pixelId) of the same destination
          // list the server dispatcher uses, resolved by the SAME shared function
          // so the browser can never initialize a pixel the server does not
          // deliver to. Access tokens are structurally excluded from this shape
          // and must never be added to it.
          pixelIds: this.canUseFeature('integration_meta')
            ? publicMetaDestinations(
                resolveMetaDestinations(
                  map['tracking_meta_destinations'],
                  map['tracking_meta_pixel_id'] || process.env.META_PIXEL_ID,
                  map['tracking_meta_access_token'] ||
                    process.env.META_ACCESS_TOKEN,
                ),
              ).map((d) => d.pixelId)
            : [],
          purchaseMode: map['tracking_meta_purchase_mode'] || 'validated',
          validatedStatus: map['tracking_meta_validated_status'] || 'Confirmed',
        },
        tiktok: {
          pixelEnabled:
            this.canUseFeature('integration_tiktok') &&
            (map['tracking_tiktok_enabled'] || map['tiktok_pixel_enabled']) ===
              'true',
          pixelCode: this.canUseFeature('integration_tiktok')
            ? map['tracking_tiktok_pixel_code'] ||
              process.env.TIKTOK_PIXEL_CODE ||
              ''
            : '',
          purchaseMode: map['tracking_tiktok_purchase_mode'] || 'validated',
          validatedStatus:
            map['tracking_tiktok_validated_status'] || 'Confirmed',
        },
        menu: (() => {
          const menuConfig = parseJson<{
            header?: {
              mode?: string;
              showAllCategories?: boolean;
              excludedCategories?: string[];
              items?: any[];
            };
            mobile?: {
              mode?: string;
              showAllCategories?: boolean;
              excludedCategories?: string[];
              items?: any[];
            };
            footer?: { columns?: any[] };
          }>(map['menu_config'], {});
          return {
            header: menuConfig.header || {
              mode: 'include',
              showAllCategories: false,
              excludedCategories: [],
              items: [],
            },
            mobile: menuConfig.mobile || {
              mode: 'include',
              showAllCategories: false,
              excludedCategories: [],
              items: [],
            },
            footer: {
              version: 1,
              configured: footerState.config.configured,
              groups: footerState.groups,
              // Back-compat alias for older storefront builds during deploy.
              columns: footerState.groups,
            },
          };
        })(),
        faq: {
          items: parseJson<{ question: string; answer: string }[]>(
            map['faq_items'] || '[]',
            [],
          ),
        },
        hours: {
          label: map['hours_label'] || 'Sat-Thu 10AM-10PM, Fri 3PM-10PM',
          details: parseJson<{ day: string; time: string }[]>(
            map['hours_details'] || '[]',
            [],
          ),
        },
        company: {
          name: map['company_name'] || '',
          registration: map['company_registration'] || '',
          certifications: map['company_certifications'] || '',
          teamSize: map['company_team_size'] || '',
          ceoName: map['company_ceo_name'] || '',
        },
        checkout: {
          districtEnabled: map['checkout_district_enabled'] !== 'false',
          thanaEnabled: map['checkout_thana_enabled'] !== 'false',
          districtRequired: map['checkout_district_required'] === 'true',
          thanaRequired: map['checkout_thana_required'] === 'true',
          // Email collection (approved requirement): enabled default true
          // (field shown), required default false (optional).
          emailEnabled: map['checkout_email_enabled'] !== 'false',
          emailRequired: map['checkout_email_required'] === 'true',
          paymentOptions: await (async () => {
            const paymentOptions: Record<string, boolean> = {
              FULL_PAYMENT: true,
              PARTIAL_PAYMENT: true,
              CASH_ON_DELIVERY: true,
            };
            try {
              const opts = drizzle
                ? await drizzle.repository.paymentOptions(drizzle.tenantId)
                : await this.prisma.paymentOption.findMany({
                    select: { type: true, enabled: true },
                  });
              for (const o of opts) {
                paymentOptions[o.type] = o.enabled;
              }
            } catch (err) {
              // Defaults re-enable every payment method, so a silent
              // failure here can resurrect a disabled COD/full-payment
              // option at checkout — log loudly.
              this.logger.error(`Failed to load payment options for storefront config: ${err instanceof Error ? err.message : String(err)}`);
            }
            return paymentOptions;
          })(),
        },
        shippingMode,
        shippingOptions,
        shippingZones,
        districtCharges: parseJson<Record<string, number>>(
          map['district_charges'] || '{}',
          {},
        ),
        catalogImageRatio: parseCatalogImageRatio(map['catalogImageRatio']),
        features: {
          sizeChart: map['size_chart_enabled'] === 'true',
          hideOosFromArchive: map['hide_oos_products'] === 'true',
          maintenanceMode: map['maintenance_mode'] === 'true',
          defaultVariantSelected: map['default_variant_selected'] !== 'false',
          showReviews:
            this.canUseFeature('storefront_reviews') &&
            map['show_reviews'] !== 'false',
        },
        // Plan entitlements for storefront feature gates (combos, wishlist,
        // careers, mobile distribution, …). Replaces the per-tenant feature
        // lookup the storefront used to make.
        planFeatures: this.entitlements?.getActiveFeatures() ?? [],
        thankYou: {
          title: map['thanks_page_title'] || '',
          subtitle: map['thanks_page_subtitle'] || '',
          description: map['thanks_page_description'] || '',
        },
        deliveryInfo: (() => {
          const fallback = [
            { label: 'Inside Dhaka', value: '1–2 business days' },
            { label: 'Outside Dhaka', value: '3–5 business days' },
            { label: 'Payment', value: 'Cash on Delivery' },
          ];
          // Key never configured → out-of-box defaults. Key present but
          // empty/invalid → honor it (empty hides the card, invalid falls
          // back) so "খালি/off → hidden" holds once an admin touches settings.
          const rowsRaw = map['delivery_info_rows'];
          const parsed =
            rowsRaw === undefined
              ? fallback
              : parseJson<{ label: string; value: string }[]>(
                  rowsRaw,
                  fallback,
                );
          const rows = parsed
            .filter(
              (r) =>
                r &&
                typeof r.label === 'string' &&
                r.label.trim() &&
                typeof r.value === 'string' &&
                r.value.trim(),
            )
            .map((r) => ({ label: r.label.trim(), value: r.value.trim() }));
          const enabledRaw = map['delivery_info_enabled'];
          return {
            enabled: enabledRaw === undefined ? true : enabledRaw === 'true',
            title: map['delivery_info_title'] || '',
            rows,
          };
        })(),
        playStoreUrl: map['play_store_url'] || '',
        appStoreUrl: map['app_store_url'] || '',
        storefrontPlayStoreUrl: map['storefront_play_store_url'] || '',
        storefrontAppStoreUrl: map['storefront_app_store_url'] || '',
        adminPlayStoreUrl: map['admin_play_store_url'] || '',
        adminAppStoreUrl: map['admin_app_store_url'] || '',
        posPlayStoreUrl: map['pos_play_store_url'] || '',
        posAppStoreUrl: map['pos_app_store_url'] || '',
      };
      const heroImageUrls = [
        ...heroSlides.map((s) => s.image).filter(Boolean),
        map['hero_secondary_banner'] || '',
        map['storefront_favicon'] || '',
        map['storefront_og_image'] || '',
        map['store_logo'] || '',
      ].filter(Boolean);

      if (heroImageUrls.length > 0) {
        (result as any)._mediaMeta =
          await this.mediaResolver.resolve(heroImageUrls);
      }

      await this.cache.set(cacheKey, result);
      return result;
    } catch {
      const stale = await this.cache.getStale<any>(cacheKey);
      if (stale) return stale;
      throw new InternalServerErrorException(
        'Failed to load storefront configuration',
      );
    }
  }

  @Public()
  @Get('inventory-enabled')
  async getInventoryEnabled() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const setting = await drizzle.repository.settingValue(
        drizzle.tenantId,
        'inventory_enabled',
      );
      return { enabled: setting?.value === 'true' };
    }
    // Packet53-G shadow (OFF): assembled flag only.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = async () => {
      const setting = await this.prisma.systemSetting.findFirst({
        where: { key: 'inventory_enabled' },
      });
      return { enabled: setting?.value === 'true' };
    };
    return (
      (await shadowReadOrNull(
        this.shadow,
        'system-settings.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? async () => {
              const setting = await repo.settingValue(
                tenantId,
                'inventory_enabled',
              );
              return { enabled: setting?.value === 'true' };
            }
          : null,
      )) ?? prismaRead()
    );
  }

  @Get('storage')
  @Permissions('view_system_settings')
  @RequiresFeature('s3_storage', 'admin_settings')
  async getStorageConfig() {
    // SECURITY (2026-12-09 audit): getConfig() carries the live R2/S3
    // secret key for internal callers; this HTTP response must only
    // report whether one is set. Packet47-C
    // 'storage.config-presence' (flag OFF): flag ON reads
    // presence-only SQL so the secret is never selected;
    // flag OFF is the exact getConfig()-masked leg.
    return this.storage.getConfigPresence();
  }

  @Post(':key')
  @Roles('superadmin', 'admin', 'employee')
  @RequiresFeature('admin_settings')
  async set(
    @Param('key') key: string,
    @Body() body: { value: string },
    @CurrentUser() user?: { role?: string },
  ) {
    if (!key || typeof key !== 'string' || !key.trim()) {
      throw new BadRequestException('key must be a non-empty string');
    }
    // payments.* keys arm payment-edit / auto-verify behavior (PUT /orders/:id,
    // staff verification queue). Employees with admin_settings must not flip
    // them — admin-only, mirroring the SMTP precedent below. Other keys keep
    // the existing employee-inclusive authz.
    // default_variant_selected is a tenant-wide storefront behaviour
    // (every visitor incl. guests) — admin-only, not employee.
    if (key === 'default_variant_selected') {
      const role = user?.role;
      if (role !== 'superadmin' && role !== 'admin') {
        throw new ForbiddenException(
          'Only admins may change the default variant selection setting',
        );
      }
    }
    if (key.startsWith('payments.')) {
      const role = user?.role;
      if (role !== 'superadmin' && role !== 'admin') {
        throw new ForbiddenException('Only admins may change payment settings');
      }
    }
    // Feature-gated setting families: the generic key write must not
    // bypass the dedicated gated routes. smtp_* needs smtp_server,
    // storage_* (own R2/S3) needs s3_storage, per-platform tracking
    // keys need that platform's integration feature, and the exact
    // price_label key (sticker dimensions) needs admin_price_tags.
    const gatedKeyFeature = key.startsWith('smtp_')
      ? 'smtp_server'
      : key.startsWith('storage_')
        ? 's3_storage'
        : key.startsWith('tracking_meta') || key.startsWith('meta_pixel')
          ? 'integration_meta'
          : key.startsWith('tracking_tiktok') || key.startsWith('tiktok_pixel')
            ? 'integration_tiktok'
            : key.startsWith('tracking_ga4')
              ? 'integration_ga4'
              : key.startsWith('tracking_clarity')
                ? 'integration_clarity'
                : key.startsWith('tracking_google_ads') ||
                    key.startsWith('google_ads')
                  ? 'integration_google_ads'
                  : key === 'price_label'
                    ? 'admin_price_tags'
                    : null;
    if (gatedKeyFeature && !this.canUseFeature(gatedKeyFeature)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'FEATURE_NOT_INCLUDED',
        feature: gatedKeyFeature,
        message: `Feature "${gatedKeyFeature}" is not included in your plan`,
      });
    }
    // Canonical domain is superadmin-only: it decides what every
    // crawler sees as this store's origin — a wrong value poisons the
    // sitemap, robots and every canonical at once.
    if (key === 'canonical_domain' && user?.role !== 'superadmin') {
      throw new ForbiddenException(
        'Only superadmins may change the canonical domain',
      );
    }
    let value = body.value ?? '';

    // R-NULL-SETTINGS: a null stringified on an earlier write path landed in
    // some tenants as the literal string "null" (or "undefined"), which the
    // settings editors then rendered verbatim. No genuine setting value is
    // exactly the word "null", so treat it as empty and stop the poison
    // from being re-written. (The display layer also sanitizes on read, so
    // already-poisoned rows render empty without a data migration.)
    if (value === 'null' || value === 'undefined') {
      value = '';
    }
    // Masked-secret convention: an EMPTY submitted value for a redacted secret
    // means "keep the stored one" (the GET handler never returns the token). This
    // is what makes redaction non-destructive. Packet44-C: on the
    // 'system-settings.secret-write' path the keep-merge happens in
    // SQL at upsert time and the stored secret is never loaded here;
    // the Prisma leg keeps its findFirst merge verbatim.
    const secretWrite = isSecretSettingKey(key)
      ? this.drizzleSecretWrite()
      : null;
    const keepStoredSecret =
      (value === '' || value === '********') && isSecretSettingKey(key);
    if (keepStoredSecret && !secretWrite) {
      const stored = await this.prisma.systemSetting.findFirst({
        where: { key },
      });
      if (stored?.value) value = stored.value;
    }

    // Step 3 — Meta destination validation + secret-preserving merge.
    //
    // The destination array is a JSON settings blob with no DB-level constraint,
    // so THIS is the only place its invariants can be enforced: immutable unique
    // ids, a pixel id per live destination, a token per enabled destination, and a
    // cap of 10. Rejecting here also prevents a malformed array from silently
    // zeroing Meta delivery.
    //
    // SECRET HANDLING: list/read responses mask `accessToken` (see the GET
    // handler), so the editor submits an EMPTY token for a destination it did not
    // change. An empty submitted token therefore means "keep the stored one" — it
    // must never wipe a working credential. A destination id that does not yet
    // exist with an empty token is a real validation error (reported below).
    // Packet45-C: on the tracking-destination-secret path the
    // stored-token merge + validation run inside the
    // repository tx at the final upsert leg (presence-only
    // read, merge in SQL); only the JSON parse happens here.
    // Flag OFF / context-less = Prisma merge below, verbatim.
    const trackingDestinationSecret =
      key === 'tracking_meta_destinations'
        ? this.drizzleTrackingDestinationSecret()
        : null;
    let trackingDestinationParsed: unknown;
    if (key === 'tracking_meta_destinations') {
      // An empty value is a legitimate "no destinations configured" state — the
      // resolver falls back to the legacy single-pixel settings. Only a non-empty
      // value is parsed and validated.
      if (value.trim() === '') {
        value = '';
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          throw new BadRequestException(
            'tracking_meta_destinations must be valid JSON',
          );
        }
        if (trackingDestinationSecret) {
          trackingDestinationParsed = parsed;
        } else {
          const stored = await this.prisma.systemSetting.findFirst({
            where: { key },
          });
          const storedDestinations = stored?.value
            ? resolveMetaDestinations(stored.value, null, null)
            : [];
          const storedTokenById = new Map(
            storedDestinations.map((d) => [d.id, d.accessToken]),
          );

          if (Array.isArray(parsed)) {
            parsed = parsed.map((raw) => {
              if (!raw || typeof raw !== 'object') return raw;
              const entry = { ...(raw as Record<string, unknown>) };
              const id = typeof entry.id === 'string' ? entry.id : '';
              const submittedToken =
                typeof entry.accessToken === 'string' ? entry.accessToken : '';
              if (!submittedToken && storedTokenById.get(id)) {
                entry.accessToken = storedTokenById.get(id);
              }
              return entry;
            });
          }

          const result = validateMetaDestinations(parsed);
          if (!result.ok) {
            throw new BadRequestException(result.errors.join('; '));
          }
          value = JSON.stringify(result.value);
        }
      }
    }

    // Library-sync any media URLs embedded in the setting being written.
    if (key === 'hero_slides') {
      let slides: HeroSlide[] = [];
      try {
        slides = JSON.parse(value);
        if (!Array.isArray(slides)) slides = [];
      } catch {
        slides = [];
      }
      const urls = slides.map((s) => s?.image).filter((u): u is string => !!u);
      if (urls.length) {
        const synced = await this.media.syncEntityImages(
          'storefront',
          'hero_slides',
          urls,
        );
        let idx = 0;
        slides = slides.map((s) =>
          s?.image ? { ...s, image: synced[idx++] || s.image } : s,
        );
      } else {
        await this.media.detachAll('storefront', 'hero_slides');
      }
      value = JSON.stringify(slides);
    } else if (key === 'hero_secondary_banner') {
      if (value) {
        const [synced] = await this.media.syncEntityImages(
          'storefront',
          'hero_secondary_banner',
          [value],
        );
        if (synced) value = synced;
      } else {
        await this.media.detachAll('storefront', 'hero_secondary_banner');
      }
    } else if (key === 'store_systems') {
      let systems: StoreSystem[] = [];
      try {
        systems = JSON.parse(value);
        if (!Array.isArray(systems)) systems = [];
      } catch {
        systems = [];
      }
      const urls = systems.map((s) => s?.logo).filter((u): u is string => !!u);
      if (urls.length) {
        const synced = await this.media.syncEntityImages(
          'storefront',
          'store_systems',
          urls,
        );
        let idx = 0;
        systems = systems.map((s) =>
          s?.logo ? { ...s, logo: synced[idx++] || s.logo } : s,
        );
      } else {
        await this.media.detachAll('storefront', 'store_systems');
      }
      value = JSON.stringify(systems);
    } else if (key === 'catalogImageRatio') {
      value = JSON.stringify(validateCatalogImageRatio(value));
    } else if (key === 'canonical_domain') {
      // Strict validation + normalisation (trailing slash stripped,
      // host lowercased, default :443 dropped). '' clears the setting —
      // the storefront then falls back to the deployment-derived domain.
      value = validateCanonicalDomain(value);
    }

    // Indexing-ON guard (owner decision): search indexing may only be
    // turned ON once a canonical domain has been EXPLICITLY saved in
    // Settings → General → Canonical Domain. The guard fires only on an
    // OFF→ON transition (stored value explicitly 'false'): a re-save of
    // 'true', a missing stored row (historic ON behaviour), and turning
    // OFF are all allowed. resolveCanonicalDomain()'s CLIENT_DOMAIN
    // derive does NOT satisfy the guard — only a saved row does, parsed
    // with the same parseCanonicalDomain() that validates saves (so an
    // invalid/legacy stored value counts as not saved).
    if (key === 'search_engine_indexing' && value === 'true') {
      const stored = await this.prisma.systemSetting.findFirst({
        where: { key: 'search_engine_indexing' },
      });
      if (stored?.value === 'false') {
        const savedDomain = await this.prisma.systemSetting.findFirst({
          where: { key: 'canonical_domain' },
        });
        const parsed = parseCanonicalDomain(savedDomain?.value || '');
        const tenantId = getTenantContext()?.tenantId;
        const mainHost = tenantId
          ? this.tenantRegistry?.resolveById(tenantId)?.mainHost
          : undefined;
        const mainParsed = mainHost
          ? parseCanonicalDomain(`https://${mainHost}`)
          : null;
        if (
          (!parsed.ok || !parsed.origin) &&
          !(mainParsed?.ok && mainParsed.origin)
        ) {
          throw new BadRequestException(
            'Search indexing can only be turned on after a canonical domain is saved in Settings → General → Canonical Domain.',
          );
        }
      }
    }

    if (key === 'menu_config') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value || '{}');
      } catch {
        throw new BadRequestException('menu_config must be valid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadRequestException('menu_config must be an object');
      }
      const footer = (parsed as Record<string, unknown>).footer;
      if (footer !== undefined) {
        const validated = validateFooterConfig(footer);
        if (!validated.ok || !validated.value) {
          throw new BadRequestException(validated.errors.join('; '));
        }
        // Tenant-ref existence (batch): a footer may only reference this
        // tenant's own pages/categories/brands. Tenant scoping is applied
        // by the Prisma tenant guard on every query below.
        const { pageIds, categoryIds, brandIds } = footerRefIds(
          validated.value,
        );
        const [pages, categories, brands] = await Promise.all([
          pageIds.length
            ? this.prisma.cmsPage.findMany({
                where: { id: { in: pageIds } },
                select: { id: true },
              })
            : Promise.resolve([]),
          categoryIds.length
            ? this.prisma.category.findMany({
                where: { id: { in: categoryIds } },
                select: { id: true },
              })
            : Promise.resolve([]),
          brandIds.length
            ? this.prisma.brand.findMany({
                where: { id: { in: brandIds } },
                select: { id: true },
              })
            : Promise.resolve([]),
        ]);
        const broken = findBrokenFooterItems(validated.value, {
          pageIds: new Set(pages.map((r) => r.id)),
          categoryIds: new Set(categories.map((r) => r.id)),
          brandIds: new Set(brands.map((r) => r.id)),
        });
        if (broken.length) {
          throw new BadRequestException(
            'Footer references pages, categories or brands that no longer exist. Remove the highlighted items and save again.',
          );
        }
        (parsed as Record<string, unknown>).footer = validated.value;
        value = JSON.stringify(parsed);
      }
    }

    // Packet20i: non-secret config leg may run on Drizzle
    // ('system-settings.writes'); packet44-C secret keys run
    // write-only on 'system-settings.secret-write' (selection
    // resolved above, secret keys only); packet45-C
    // tracking_meta_destinations runs presence/write-only on
    // 'system-settings.tracking-destination-secret'. Both
    // secret response values are redacted (repository
    // headers) — never the submitted/stored secret.
    const drizzleWrite =
      !isSecretSettingKey(key) && key !== 'tracking_meta_destinations'
        ? this.drizzleWrite()
        : null;
    let responseValue = value;
    if (trackingDestinationSecret) {
      await trackingDestinationSecret.repository.upsertTrackingDestinations(
        trackingDestinationSecret.tenantId,
        (presenceIds) => {
          if (value === '') return { value: '', keepTokenIds: [] };
          // Empty submitted token + stored token present =
          // keep-stored: a placeholder satisfies the
          // validator's presence check; the real token is
          // merged in SQL and never reaches JS.
          const keepTokenIds: string[] = [];
          let parsed = trackingDestinationParsed;
          if (Array.isArray(parsed)) {
            parsed = parsed.map((raw) => {
              if (!raw || typeof raw !== 'object') return raw;
              const entry = { ...(raw as Record<string, unknown>) };
              const id = typeof entry.id === 'string' ? entry.id : '';
              const submittedToken =
                typeof entry.accessToken === 'string' ? entry.accessToken : '';
              if (!submittedToken && presenceIds.has(id)) {
                keepTokenIds.push(id);
                entry.accessToken = '__keep_stored__';
              }
              return entry;
            });
          }
          const result = validateMetaDestinations(parsed);
          if (!result.ok) {
            throw new BadRequestException(result.errors.join('; '));
          }
          const keep = new Set(keepTokenIds);
          responseValue = JSON.stringify(
            result.value.map((d) => ({
              ...d,
              accessToken: '',
              hasAccessToken: !!d.accessToken,
            })),
          );
          return {
            value: JSON.stringify(
              result.value.map((d) =>
                keep.has(d.id) ? { ...d, accessToken: '' } : d,
              ),
            ),
            keepTokenIds,
          };
        },
      );
      if (value === '') responseValue = '';
    } else if (secretWrite) {
      const { present } = await secretWrite.repository.upsertSecretSetting(
        secretWrite.tenantId,
        key,
        value,
        keepStoredSecret,
      );
      responseValue = key === 'smtp_pass' && present ? '********' : '';
    } else if (drizzleWrite) {
      await drizzleWrite.repository.upsertSetting(
        drizzleWrite.tenantId,
        key,
        value,
      );
    } else {
      await this.prisma.systemSetting.upsert({
        where: { tenantId_key: tenantCompound({ key }) },
        create: { key, value },
        update: { value },
      });
    }
    await this.cache.delete(this.storefrontConfigCacheKey());
    if (key === 'canonical_domain' || key === 'menu_config') {
      // Best-effort on-demand invalidation of the storefront's
      // sitemap/robots caches — the same call the Purge-all button
      // makes (POST /api/revalidate, tags products,config). Never fails
      // the save: revalidateStorefront reports instead of throwing, and
      // when REVALIDATION_SECRET is unset it is an immediate no-op —
      // the storefront then picks the change up via its 60s config
      // revalidate (pages/metadata) and 1h sitemap revalidate.
      void this.cachePurge.revalidateStorefront();
    }
    // Bridge extension §2: currency/shipping settings sync to custom stores.
    if (
      [
        'currency',
        'currency_symbol',
        'shipping_mode',
        'delivery_charge',
        'free_delivery_min',
        'district_charges',
        'checkout_district_enabled',
        'checkout_district_required',
        'checkout_thana_enabled',
        'checkout_thana_required',
      ].includes(key)
    ) {
      notifyBridgeConfigChanged(this.moduleRef);
    }
    return { key, value: responseValue };
  }

  @Get('smtp')
  @Permissions('view_system_settings')
  @RequiresFeature('smtp_server', 'admin_settings')
  async getSmtpSettings() {
    const keys = [
      'smtp_host',
      'smtp_port',
      'smtp_user',
      'smtp_pass',
      'smtp_from_email',
      'smtp_from_name',
    ];
    const drizzle = this.drizzleSecretPresence();
    if (drizzle) {
      return drizzle.repository.smtpSettingsPresence(drizzle.tenantId, keys);
    }
    // Packet57-G shadow (OFF): masked SMTP map dual-read
    // compare (Prisma leg redacted before compare; stored
    // secret never compared); secret writes never dual-executed.
    const prismaLeg = async () => {
      const settings = await this.prisma.systemSetting.findMany({
        where: { key: { in: keys } },
      });
      const map: Record<string, string> = {};
      for (const s of settings) map[s.key] = s.value;
      if (map['smtp_pass']) map['smtp_pass'] = '********';
      return map;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleSecretPresenceRepo;
    return (
      (await shadowReadOrNull(
        this.shadow,
        'system-settings.secret-presence',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => repo.smtpSettingsPresence(tenantId, keys)
          : null,
      )) ?? prismaLeg()
    );
  }

  @Put('smtp')
  @Permissions('edit_system_settings')
  @RequiresFeature('smtp_server', 'admin_settings')
  async updateSmtpSettings(@Body() body: Record<string, string>) {
    const allowedKeys = [
      'smtp_host',
      'smtp_port',
      'smtp_user',
      'smtp_pass',
      'smtp_from_email',
      'smtp_from_name',
    ];
    const hasKey = allowedKeys.some((k) => body[k] !== undefined);
    if (!hasKey) {
      throw new BadRequestException(
        'At least one valid SMTP field must be provided',
      );
    }
    // Packet44-C 'system-settings.secret-write': write-only
    // allowlisted upserts in one tx (smtp_pass never selected
    // or returned); flag-off / context-less = Prisma loop.
    const secretWrite = this.drizzleSecretWrite();
    if (secretWrite) {
      await secretWrite.repository.upsertSmtpSettings(
        secretWrite.tenantId,
        allowedKeys
          .filter((key) => body[key] !== undefined)
          .map((key) => [key, body[key]] as const),
      );
      return { success: true };
    }
    for (const key of allowedKeys) {
      if (body[key] !== undefined) {
        await this.prisma.systemSetting.upsert({
          where: { tenantId_key: tenantCompound({ key }) },
          create: { key, value: body[key] },
          update: { value: body[key] },
        });
      }
    }
    return { success: true };
  }

  @Post('smtp/test')
  @Permissions('edit_system_settings')
  @RequiresFeature('smtp_server', 'admin_settings')
  async testSmtp() {
    const keys = [
      'smtp_host',
      'smtp_port',
      'smtp_user',
      'smtp_pass',
      'smtp_from_email',
      'smtp_from_name',
    ];
    const settings = await this.prisma.systemSetting.findMany({
      where: { key: { in: keys } },
    });
    const map: Record<string, string> = {};
    for (const s of settings) map[s.key] = s.value;

    if (!map['smtp_host']) {
      throw new BadRequestException('SMTP not configured');
    }

    const transporter = nodemailer.createTransport({
      host: map['smtp_host'],
      port: parseInt(map['smtp_port'] || '587'),
      secure: map['smtp_port'] === '465',
      auth: map['smtp_user']
        ? {
            user: map['smtp_user'],
            pass: map['smtp_pass'] || '',
          }
        : undefined,
    });

    try {
      await transporter.verify();
    } catch (err) {
      throw new BadRequestException(
        `SMTP verification failed: ${(err as Error).message}`,
      );
    }
    return { success: true, message: 'SMTP connection verified' };
  }
}
