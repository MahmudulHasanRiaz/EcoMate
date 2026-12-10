/**
 * Platform media-retention config for Unified Inbox (Slice 3). Source of
 * truth is the CONSOLE (tenant override > plan > 30-day default), resolved
 * by platform-api and fetched from its service-token-guarded internal
 * endpoint with a 60 s per-tenant cache — same pattern as
 * ChannelAppsClient. No env fallback for the days value: when the
 * platform cannot be reached (or the env is unconfigured) this returns
 * null and the caller SKIPS the tenant (fail-closed), so an extended
 * tenant is never expired early on a guessed default.
 */
import { Injectable, Logger } from '@nestjs/common';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';

export interface TenantMediaRetention {
  tenantId: string;
  days: number;
  source: 'tenant-override' | 'plan' | 'default';
  tenantOverrideDays: number | null;
  planDays: number | null;
}

const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

@Injectable()
export class PlatformRetentionClient {
  private readonly logger = new Logger(PlatformRetentionClient.name);
  private readonly cache = new Map<
    string,
    { at: number; value: TenantMediaRetention }
  >();

  /**
   * No constructor dependencies: this client uses the global `fetch`
   * directly, same as ChannelAppsClient. A constructor-injected fetch
   * used to live here, but Nest cannot resolve a bare `typeof fetch`
   * constructor parameter (no injection token) and the worker crashed
   * at boot with UnknownDependenciesException — so the seam is gone
   * and tests stub the global fetch instead.
   */
  constructor() {}

  async getRetentionDays(
    tenantId: string,
  ): Promise<TenantMediaRetention | null> {
    const cached = this.cache.get(tenantId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
    const value = await this.fetchUncached(tenantId);
    if (value) this.cache.set(tenantId, { at: Date.now(), value });
    return value;
  }

  private async fetchUncached(
    tenantId: string,
  ): Promise<TenantMediaRetention | null> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) {
      this.logger.warn(
        'Media retention resolution skipped: PLATFORM_API_URL / INTERNAL_SERVICE_SECRET is not configured',
      );
      return null;
    }
    try {
      const res = await fetch(
        `${base}/internal/tenants/${tenantId}/media-retention`,
        {
          headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
      );
      if (!res.ok) {
        this.logger.warn(
          `Media retention fetch failed for tenant ${tenantId}: HTTP ${res.status}`,
        );
        return null;
      }
      const body: unknown = await res.json();
      if (!isRecord(body)) return null;
      const days = body.days;
      if (
        typeof days !== 'number' ||
        !Number.isInteger(days) ||
        days < 30 ||
        days > 3650
      ) {
        this.logger.warn(
          `Media retention fetch returned an invalid days value for tenant ${tenantId}`,
        );
        return null;
      }
      return {
        tenantId: typeof body.tenantId === 'string' ? body.tenantId : tenantId,
        days,
        source:
          body.source === 'tenant-override' || body.source === 'plan'
            ? body.source
            : 'default',
        tenantOverrideDays:
          typeof body.tenantOverrideDays === 'number'
            ? body.tenantOverrideDays
            : null,
        planDays:
          typeof body.planDays === 'number' ? body.planDays : null,
      };
    } catch (error) {
      this.logger.warn(
        `Media retention fetch failed for tenant ${tenantId} (fail-closed, tenant skipped): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }
}
