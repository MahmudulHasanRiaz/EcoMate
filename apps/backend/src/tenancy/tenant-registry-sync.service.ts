import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { TenantEventsService } from '../realtime/tenant-events.service';
import { publishTenantTopic } from '../realtime/publish-tenant-topic';
import { parseTenantDomainConfig } from './tenant-host';
import {
  TenantRegistryRecord,
  TenantRegistryService,
} from './tenant-registry.service';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';

export interface PlatformRegistryResponse {
  generatedAt?: string;
  /** Live domain config (platform-api DomainConfig). Absent on older APIs. */
  domains?: unknown;
  tenants?: Array<{
    id: string;
    slug: string;
    name?: string;
    isSystem?: boolean;
    status: string;
    hosts?: string[];
    mainHost?: string | null;
    redirectHosts?: string[];
    trialEndsAt?: string | null;
    graceEndsAt?: string | null;
    subscription?: {
      status?: string;
      trialEndsAt?: string | null;
      currentPeriodEnd?: string | null;
    } | null;
    plan?: {
      name?: string;
      features?: unknown;
      limits?: unknown;
    } | null;
    blockedAreas?: unknown;
    quotaState?: {
      included?: unknown;
      periodStart?: unknown;
      periodEnd?: unknown;
      posGraceOrders?: unknown;
      postpaid?: unknown;
    } | null;
    effectivePricing?: {
      baseFee?: unknown;
      ratePerUnit?: unknown;
      minimumMonthly?: unknown;
      currency?: unknown;
    } | null;
    trustedPostpaid?: {
      enabled?: unknown;
      depositHeld?: unknown;
      peakMonthly?: unknown;
      requiredDeposit?: unknown;
      unpaidDepositDue?: unknown;
      currency?: unknown;
    } | null;
  }>;
}

@Injectable()
export class TenantRegistrySyncService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(TenantRegistrySyncService.name);
  private readonly refreshMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastRefreshAt: Date | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly registry: TenantRegistryService,
    // WS-first entitlements publisher (ADR-010). Optional so unit
    // constructions without RealtimeModule keep working.
    @Optional() private readonly tenantEvents?: TenantEventsService,
  ) {
    this.refreshMs = Math.max(
      10_000,
      Number(process.env.TENANT_REGISTRY_REFRESH_MS ?? 60_000),
    );
  }

  onModuleInit(): void {
    if (!process.env.PLATFORM_API_URL || !process.env.INTERNAL_SERVICE_SECRET) {
      this.logger.log(
        'Tenant registry sync disabled (PLATFORM_API_URL / INTERNAL_SERVICE_SECRET not set)',
      );
      return;
    }

    void this.refreshNow();
    this.timer = setInterval(() => void this.refreshNow(), this.refreshMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async refreshNow(): Promise<boolean> {
    const baseUrl = process.env.PLATFORM_API_URL?.replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!baseUrl || !secret) {
      this.lastError = 'PLATFORM_API_URL / INTERNAL_SERVICE_SECRET not set';
      return false;
    }

    try {
      const response = await fetch(`${baseUrl}/internal/tenants/registry`, {
        headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        throw new Error(`platform registry HTTP ${response.status}`);
      }

      const payload = (await response.json()) as PlatformRegistryResponse;
      const records: TenantRegistryRecord[] = (payload.tenants ?? []).map(
        (tenant) => {
          const features = Array.isArray(tenant.plan?.features)
            ? tenant.plan.features.filter(
                (feature): feature is string => typeof feature === 'string',
              )
            : undefined;
          const limits =
            tenant.plan?.limits &&
            typeof tenant.plan.limits === 'object' &&
            !Array.isArray(tenant.plan.limits)
              ? (tenant.plan.limits as Record<string, unknown>)
              : undefined;
          const blockedAreas = Array.isArray(tenant.blockedAreas)
            ? tenant.blockedAreas.filter(
                (area): area is string => typeof area === 'string',
              )
            : undefined;
          const pricing = tenant.effectivePricing;
          const effectivePricing =
            pricing && typeof pricing === 'object'
              ? {
                  baseFee:
                    typeof pricing.baseFee === 'number'
                      ? pricing.baseFee
                      : null,
                  ratePerUnit:
                    typeof pricing.ratePerUnit === 'number'
                      ? pricing.ratePerUnit
                      : null,
                  minimumMonthly:
                    typeof pricing.minimumMonthly === 'number'
                      ? pricing.minimumMonthly
                      : null,
                  currency:
                    typeof pricing.currency === 'string'
                      ? pricing.currency
                      : 'BDT',
                }
              : undefined;

          const quota = tenant.quotaState;
          const quotaState =
            quota && typeof quota === 'object'
              ? {
                  included:
                    typeof quota.included === 'number' ? quota.included : null,
                  periodStart:
                    typeof quota.periodStart === 'string'
                      ? quota.periodStart
                      : null,
                  periodEnd:
                    typeof quota.periodEnd === 'string' ? quota.periodEnd : null,
                  posGraceOrders:
                    typeof quota.posGraceOrders === 'number'
                      ? quota.posGraceOrders
                      : 0,
                  postpaid: quota.postpaid === true,
                }
              : undefined;

          const trusted = tenant.trustedPostpaid;
          const amount = (value: unknown): number =>
            typeof value === 'number' && Number.isFinite(value) ? value : 0;
          const trustedPostpaid =
            trusted && typeof trusted === 'object'
              ? {
                  enabled: trusted.enabled === true,
                  depositHeld: amount(trusted.depositHeld),
                  peakMonthly: amount(trusted.peakMonthly),
                  requiredDeposit: amount(trusted.requiredDeposit),
                  unpaidDepositDue: amount(trusted.unpaidDepositDue),
                  currency:
                    typeof trusted.currency === 'string'
                      ? trusted.currency
                      : 'BDT',
                }
              : undefined;

          return {
            id: tenant.id,
            slug: tenant.slug,
            isSystem: tenant.isSystem === true,
            name: typeof tenant.name === 'string' ? tenant.name : undefined,
            status: tenant.status,
            hosts: Array.isArray(tenant.hosts) ? tenant.hosts : [],
            mainHost:
              typeof tenant.mainHost === 'string' ? tenant.mainHost : null,
            redirectHosts: Array.isArray(tenant.redirectHosts)
              ? tenant.redirectHosts.filter(
                  (host): host is string => typeof host === 'string',
                )
              : [],
            features,
            limits,
            blockedAreas,
            quotaState,
            effectivePricing,
            trustedPostpaid,
            planName: tenant.plan?.name,
            subscriptionStatus: tenant.subscription?.status ?? null,
            trialEndsAt:
              tenant.subscription?.trialEndsAt ?? tenant.trialEndsAt ?? null,
            currentPeriodEnd:
              tenant.subscription?.currentPeriodEnd ?? null,
            graceEndsAt: tenant.graceEndsAt ?? null,
            validUntil:
              tenant.subscription?.currentPeriodEnd ??
              tenant.trialEndsAt ??
              tenant.graceEndsAt ??
              null,
          };
        },
      );

      // WS-first (ADR-010): platform-side plan/subscription changes
      // (payment approval, plan change, area block) reach staff
      // clients as an entitlements invalidation for the CHANGED
      // tenant only, instead of waiting for the admin poll. Diff
      // before replace; first load (empty registry) publishes
      // nothing. Payload is reason-only, never amounts.
      const previous = this.registry.list();
      this.registry.replace(records);
      if (previous.length > 0) {
        const before = new Map(previous.map((r) => [r.id, r]));
        const after = new Map(records.map((r) => [r.id, r]));
        for (const record of records) {
          const old = before.get(record.id);
          if (!old || entitlementFingerprint(old) !== entitlementFingerprint(record)) {
            publishTenantTopic(
              this.tenantEvents,
              'entitlements',
              { action: 'registry_changed', reason: 'registry_changed' },
              record.id,
            );
          }
        }
        for (const old of previous) {
          if (!after.has(old.id)) {
            publishTenantTopic(
              this.tenantEvents,
              'entitlements',
              { action: 'registry_changed', reason: 'registry_changed' },
              old.id,
            );
          }
        }
      }
      if (!records.some((record) => record.isSystem)) {
        // Console inbox entitlements no longer depend on this (the
        // internal controller carries isSystem in tenant context),
        // but a missing system tenant means platform/registry drift
        // an operator should see in logs, not discover via connect.
        this.logger.warn(
          'Tenant registry payload has no system tenant (ecomate-support)',
        );
      }
      // Domain config rides the same payload: a console domain change
      // reaches backend host resolution on the next sync (≤60s) without
      // a backend restart. An absent/malformed `domains` payload keeps
      // the previous config (or the env fallback) — resolution never
      // breaks on a bad payload.
      if (payload.domains !== undefined) {
        const parsed = parseTenantDomainConfig(payload.domains);
        if (parsed) {
          const previous = this.registry.getDomainConfig();
          this.registry.setDomainConfig(parsed);
          if (previous.primaryDomain !== parsed.primaryDomain) {
            this.logger.log(
              `Tenant domain config synced: primary=${parsed.primaryDomain} base=[${parsed.baseDomains.join(',')}]`,
            );
          }
        } else {
          this.logger.warn(
            'Ignoring malformed domains payload from the platform registry; keeping previous domain config',
          );
        }
      }
      this.lastRefreshAt = new Date();
      this.lastError = null;
      this.logger.log(`Tenant registry refreshed (${records.length} tenants)`);
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Tenant registry refresh failed; keeping last-known-good: ${this.lastError}`,
      );
      return false;
    }
  }

  getStatus(): {
    lastRefreshAt: string | null;
    lastError: string | null;
    tenants: number;
  } {
    return {
      lastRefreshAt: this.lastRefreshAt?.toISOString() ?? null,
      lastError: this.lastError,
      tenants: this.registry.size(),
    };
  }
}

/** Entitlement-relevant registry fields. A false positive (key order,
 * feature order) costs one extra invalidation, never wrong data:
 * clients refetch /entitlements/me over HTTP. */
function entitlementFingerprint(record: TenantRegistryRecord): string {
  return JSON.stringify([
    record.status,
    record.planName ?? null,
    record.subscriptionStatus ?? null,
    record.trialEndsAt ?? null,
    record.currentPeriodEnd ?? null,
    record.graceEndsAt ?? null,
    record.validUntil ?? null,
    record.features ?? null,
    record.limits ?? null,
    record.blockedAreas ?? null,
    record.quotaState ?? null,
    record.effectivePricing ?? null,
    record.trustedPostpaid ?? null,
    record.isSystem ?? false,
  ]);
}
