import { Inject, Injectable, Optional } from '@nestjs/common';
import { DEPENDENCY_MAP } from '@ecomate/shared-types';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  FeatureFlagsDrizzleRepository,
  selectFeatureFlagsReads,
} from '../feature-flags/feature-flags-drizzle.repository';
import { getTenantContext } from './tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  TenantRegistryRecord,
  TenantRegistryService,
  type TrustedPostpaidState,
} from './tenant-registry.service';

export type TenantAccessState =
  | 'full'
  | 'grace'
  | 'payment_pending'
  | 'read_only'
  | 'suspended';

/**
 * C2b prepaid quota state (2C): live order count against the platform
 * quota, plus the POS grace remaining. `included: null` = no metering,
 * no quota; `postpaid: true` = a postpaid exception — never paused.
 */
export interface QuotaState {
  included: number | null;
  used: number;
  graceOrders: number;
  graceRemaining: number;
  exhausted: boolean;
  postpaid: boolean;
  periodStart: string | null;
  periodEnd: string | null;
}

/** Quota counts are cached per tenant briefly — the guard runs on every write. */
const QUOTA_CACHE_TTL_MS = 30_000;

/** Tenant statuses that may operate (subject to the subscription state). */
const OPERATING_TENANT_STATUSES = new Set([
  'ACTIVE',
  'TRIAL',
  'PAST_DUE',
  'PAYMENT_PENDING',
]);

/**
 * Internal entitlements of the platform-owned system tenant (console
 * Sales & support inbox). The platform registry already publishes
 * these as the system tenant's synthetic plan features; this central
 * resolver is the single backend backstop so a registry payload that
 * omits a channel key can never re-break console connect/send.
 * Deliberately NOT scattered `isSystem` checks at call sites, and
 * deliberately scoped to inbox features only — a system tenant gets
 * no other plan feature through here. `isSystem` arrives only via
 * the service-token-authenticated platform registry; a customer
 * tenant cannot set it.
 */
export const SYSTEM_TENANT_INBOX_FEATURES: ReadonlySet<string> = new Set([
  'admin_unified_inbox',
  'storefront',
  'inbox_facebook',
  'inbox_instagram',
  'inbox_whatsapp',
  'inbox_tiktok',
  'inbox_website_chat',
]);

/**
 * Legacy/alias feature keys normalised centrally so a caller using
 * the channel's product name can never diverge from the catalogue
 * key. The Messenger channel's catalogue key is `inbox_facebook`
 * (INBOX_CHANNEL_FEATURES); `inbox_messenger` was seen in production
 * error reports and must resolve to the same grant — for every
 * tenant, so a plan holding `inbox_facebook` passes and a plan
 * without it still fails closed.
 */
const FEATURE_KEY_ALIASES: Readonly<Record<string, string>> = {
  inbox_messenger: 'inbox_facebook',
};

export function normaliseFeatureKey(featureKey: string): string {
  return FEATURE_KEY_ALIASES[featureKey] ?? featureKey;
}

/**
 * Tenant entitlement view backed by the platform registry snapshot.
 *
 * The registry refresh already carries the tenant's plan features/limits, so
 * feature checks do not make a per-request control-plane call. Missing
 * entitlements fail closed in production; dev/test keep the wildcard bridge.
 */
@Injectable()
export class TenantEntitlementsService {
  private quotaCache = new Map<string, { at: number; state: QuotaState }>();

  constructor(
    private readonly registry: TenantRegistryService,
    private readonly prisma: PrismaService,
    // Dual-path Drizzle quota count ('feature-flags.reads',
    // packet15-H). Optional: unwired boot/tests stay Prisma.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly closureFlags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new FeatureFlagsDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzleReads?: FeatureFlagsDrizzleRepository;

  /**
   * Single system-tenant test for every entitlement decision: the
   * registry record OR the trusted tenant context (internal
   * console-inbox controller / middleware from the registry). The
   * context arm matters when the registry has not synced the system
   * tenant into this process yet (fresh deploy, sync failure) —
   * connect must not depend on that timing.
   */
  private isSystemTenant(): boolean {
    return (
      this.currentRecord()?.isSystem === true ||
      getTenantContext()?.isSystem === true
    );
  }

  canUse(rawFeatureKey: string): boolean {
    return this.canUseWithAncestors(
      normaliseFeatureKey(rawFeatureKey),
      new Set(),
    );
  }

  /**
   * A child feature is usable only when the feature itself AND every
   * catalogue prerequisite (DEPENDENCY_MAP, transitively) are held.
   * The flat check this replaces let a child present in the registry
   * snapshot without its parent (e.g. inbox_facebook without
   * admin_unified_inbox, admin_inventory_valuation without
   * admin_inventory) pass every gate naming only the child. The
   * platform prunes registry payloads to dependency closure, so this
   * is the runtime backstop for a stale/hand-edited/future payload —
   * fail closed, tenant-scoped exactly as before (the snapshot read
   * is still the current tenant's record only). '*' satisfies all;
   * the system tenant's inbox grant includes its own prerequisites
   * (admin_unified_inbox + storefront), so it is unaffected. Unknown
   * keys declare no prerequisites and stay flat.
   */
  private canUseWithAncestors(
    featureKey: string,
    path: Set<string>,
  ): boolean {
    if (path.has(featureKey)) return false; // dependency cycle: fail closed
    const nextPath = new Set(path).add(featureKey);
    for (const dep of DEPENDENCY_MAP[featureKey] ?? []) {
      if (!this.canUseWithAncestors(dep, nextPath)) return false;
    }
    if (this.isSystemTenant() && SYSTEM_TENANT_INBOX_FEATURES.has(featureKey)) {
      return true;
    }
    const features = this.currentRecord()?.features;
    if (features) {
      return features.includes('*') || features.includes(featureKey);
    }
    return this.devWildcard();
  }

  getActiveFeatures(): string[] {
    const record = this.currentRecord();
    const features = record?.features;
    if (features) {
      const active = this.isSystemTenant()
        ? [...new Set([...features, ...SYSTEM_TENANT_INBOX_FEATURES])]
        : [...features];
      // Report only usable features: an orphaned child (parent
      // missing) must not show as active while canUse denies it.
      return active.filter((feature) => this.canUse(feature));
    }
    if (this.isSystemTenant()) return [...SYSTEM_TENANT_INBOX_FEATURES];
    return this.devWildcard() ? ['*'] : [];
  }

  getLimits(): Record<string, unknown> {
    return this.currentRecord()?.limits ?? {};
  }

  getPlanName(): string | null {
    return this.currentRecord()?.planName ?? null;
  }

  getSubscriptionStatus(): string | null {
    return this.currentRecord()?.subscriptionStatus ?? null;
  }

  /** Areas blocked for this tenant right now (platform-computed, §9). */
  getBlockedAreas(): string[] {
    // System tenant is never area-blocked (platform also publishes []).
    if (this.isSystemTenant()) return [];
    return [...(this.currentRecord()?.blockedAreas ?? [])];
  }

  /** Effective pricing for display (the backend never computes money). */
  getEffectivePricing(): TenantRegistryRecord['effectivePricing'] {
    return this.currentRecord()?.effectivePricing;
  }

  /**
   * Trusted postpaid deposit state for display (platform-computed;
   * the backend never computes money). Null when the platform
   * payload carries none — older payloads, or not on postpaid.
   */
  getTrustedPostpaid(): TrustedPostpaidState | null {
    return this.currentRecord()?.trustedPostpaid ?? null;
  }

  /** Drops the quota cache — called on registry refresh (e.g. right after a payment lands) so an unblock takes effect at once. */
  clearQuotaCache(): void {
    this.quotaCache.clear();
  }

  /**
   * Terminally closed tenants (CANCELLED/DELETED) are the ONLY ones
   * whose revenue writes may be blocked (R-14): a closed workspace
   * takes no more orders, full stop. Every other state keeps revenue
   * writes open for usage/overage/unpaid.
   */
  isTerminallyClosed(): boolean {
    const status = this.currentRecord()?.status?.toUpperCase();
    return status === 'CANCELLED' || status === 'DELETED';
  }

  /**
   * C2b quota state (2C): the platform registry carries the quota
   * (included, period, POS grace, postpaid); the backend counts live
   * orders against it — the same definition as
   * TenantLimitsService.getUsage('orders_per_month', window):
   * non-trashed orders created inside the current billing period.
   * `exhausted` = used >= included (quota end); `graceRemaining` =
   * the configurable POS grace orders left after the limit. Returns
   * null when there is no registry record (dev wildcard / no quota
   * data) — callers treat that as "no quota, no pause".
   */
  async getQuotaState(): Promise<QuotaState | null> {
    const record = this.currentRecord();
    const platform = record?.quotaState;
    if (!record || !platform) return null;
    if (platform.included === null || platform.postpaid) {
      return {
        included: platform.included,
        used: 0,
        graceOrders: platform.posGraceOrders,
        graceRemaining: platform.posGraceOrders,
        exhausted: false,
        postpaid: platform.postpaid,
        periodStart: platform.periodStart,
        periodEnd: platform.periodEnd,
      };
    }
    const cached = this.quotaCache.get(record.id);
    if (cached && Date.now() - cached.at < QUOTA_CACHE_TTL_MS) {
      return cached.state;
    }
    const from = platform.periodStart ? new Date(platform.periodStart) : null;
    const to = platform.periodEnd ? new Date(platform.periodEnd) : null;
    const drizzle = selectFeatureFlagsReads(
      this.closureFlags,
      this.drizzleReads,
      record.id,
    );
    // Packet52-G shadow (OFF): quota count on cache miss only;
    // quota cache write below stays live-only, never dual-run.
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.order.count({
        where: {
          trashedAt: null,
          ...(from || to
            ? {
                createdAt: {
                  ...(from ? { gte: from } : {}),
                  ...(to ? { lt: to } : {}),
                },
              }
            : {}),
        },
      });
    const used = drizzle
      ? await drizzle.repository.countQuotaOrders(
          drizzle.tenantId,
          from,
          to,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'feature-flags.reads',
          record.id,
          prismaRead,
          repo ? () => repo.countQuotaOrders(record.id, from, to) : null,
        )) ?? (await prismaRead()));
    const over = Math.max(0, used - platform.included);
    const state: QuotaState = {
      included: platform.included,
      used,
      graceOrders: platform.posGraceOrders,
      graceRemaining: Math.max(0, platform.posGraceOrders - over),
      exhausted: used >= platform.included,
      postpaid: false,
      periodStart: platform.periodStart,
      periodEnd: platform.periodEnd,
    };
    this.quotaCache.set(record.id, { at: Date.now(), state });
    return state;
  }

  getAccessState(now = new Date()): TenantAccessState {
    const record = this.currentRecord();
    if (!record) {
      return this.isSystemTenant() || this.devWildcard()
        ? 'full'
        : 'read_only';
    }
    // System tenant has no subscription to lapse; never read-only.
    if (this.isSystemTenant()) return 'full';
    // TRIAL tenants operate fully, and PAST_DUE tenants get their grace
    // window from the subscription logic below. Anything else (SUSPENDED,
    // CANCELLED, DELETED, PENDING_VERIFICATION, PROVISIONING) is suspended.
    // (Before Phase 7 this checked status !== 'ACTIVE', which suspended
    // every trial tenant and skipped the grace window entirely.)
    if (
      record.status &&
      !OPERATING_TENANT_STATUSES.has(record.status.toUpperCase())
    ) {
      return 'suspended';
    }

    const status = (record.subscriptionStatus || '').toUpperCase();
    if (
      status === 'SUSPENDED' ||
      status === 'CANCELED' ||
      status === 'CANCELLED'
    ) {
      return 'suspended';
    }
    // Initial manual/cash purchase not yet approved (Boss
    // 2026-12-14): distinct from renewal PAST_DUE/grace.
    if (
      status === 'PAYMENT_PENDING' ||
      record.status?.toUpperCase() === 'PAYMENT_PENDING'
    ) {
      return 'payment_pending';
    }
    if (status === 'READ_ONLY' || status === 'EXPIRED') return 'read_only';
    if (status === 'PAST_DUE') {
      const until = this.parseDate(record.graceEndsAt ?? record.validUntil);
      return until && now <= until ? 'grace' : 'read_only';
    }
    return 'full';
  }

  isReadOnly(now = new Date()): boolean {
    const state = this.getAccessState(now);
    return state === 'read_only' || state === 'suspended';
  }

  isPaymentPending(now = new Date()): boolean {
    return this.getAccessState(now) === 'payment_pending';
  }

  getSnapshot() {
    const context = getTenantContext();
    const record = this.currentRecord();
    return {
      tenantId: context?.tenantId ?? null,
      planName: record?.planName ?? null,
      subscriptionStatus: record?.subscriptionStatus ?? null,
      accessState: this.getAccessState(),
      features: this.getActiveFeatures(),
      limits: this.getLimits(),
      validUntil: record?.validUntil ?? null,
      // The trial-ended banner in the tenant hub shows the grace
      // deadline (trial-end design 2026-11-22); null when the tenant
      // is not in grace.
      graceEndsAt: record?.graceEndsAt ?? null,
      trustedPostpaid: this.getTrustedPostpaid(),
    };
  }

  private currentRecord(): TenantRegistryRecord | undefined {
    const context = getTenantContext();
    if (!context) return undefined;
    return (
      this.registry.resolveById(context.tenantId) ??
      this.registry.resolveBySlug(context.slug)
    );
  }

  private devWildcard(): boolean {
    return process.env.NODE_ENV !== 'production';
  }

  private parseDate(value?: string | null): Date | null {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
}
