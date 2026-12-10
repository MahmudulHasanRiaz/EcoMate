import { Injectable, Logger } from '@nestjs/common';
import { getTenantContext } from '../tenancy/tenant-context';
import { correlationHeaders } from '../common/middleware/correlation-id.middleware';

/**
 * SMS availability for the tenant login (phone OTP switch-on path).
 *
 * The login widget offers phone OTP only when BOTH hold:
 *  - the operator stored `login_methods.phoneOtp: true` for this tenant, AND
 *  - a usable SMS gateway exists for this tenant right now (platform
 *    gateway configured AND SMS balance > 0).
 *
 * The second half lives in platform-api
 * (`GET /internal/sms-availability?tenantId=…` → `{ available }`,
 * backed by SmsBalanceService.getAvailability — gateway config +
 * spendable balance). This service is a thin, fail-closed client for
 * it: any missing config, any error, any non-200, any malformed body
 * answers `false` — phone OTP simply stays off, never a dead option
 * and never a login crash.
 *
 * The result is cached 60 s per process (the branding endpoint is hit
 * on every login render; the platform-side balance changes slowly, and
 * a 60 s stale "off" after a top-up is harmless — the next login
 * minute picks it up). The cache is per-process, not per-tenant: the
 * backend serves one tenant per process in the single-tenant model,
 * and in the multi-tenant model the tenant is resolved from the
 * request context on every call — a cached value from another tenant
 * must never leak across. The cache key therefore includes the
 * tenant id, so a cross-tenant hit cannot serve a stale foreign value.
 */
@Injectable()
export class SmsAvailabilityService {
  private readonly logger = new Logger(SmsAvailabilityService.name);
  private static readonly TTL_MS = 60_000;

  private cached: { tenantId: string; value: boolean; at: number } | null =
    null;

  async isSmsAvailable(): Promise<boolean> {
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) return false;
    const now = Date.now();
    if (
      this.cached &&
      this.cached.tenantId === tenantId &&
      now - this.cached.at < SmsAvailabilityService.TTL_MS
    ) {
      return this.cached.value;
    }
    const value = await this.checkAvailability(tenantId);
    this.cached = { tenantId, value, at: now };
    return value;
  }

  private async checkAvailability(tenantId: string): Promise<boolean> {
    const base = (process.env.PLATFORM_API_URL || '').replace(/\/+$/, '');
    const secret = process.env.INTERNAL_SERVICE_SECRET || '';
    if (!base || !secret) return false;
    try {
      const res = await fetch(
        `${base}/internal/sms-availability?tenantId=${encodeURIComponent(tenantId)}`,
        {
          headers: { 'x-platform-service-token': secret, ...correlationHeaders() },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) return false;
      const body: unknown = await res.json().catch(() => null);
      return (
        !!body &&
        typeof body === 'object' &&
        (body as Record<string, unknown>)['available'] === true
      );
    } catch (error) {
      this.logger.warn(
        `SMS availability check failed, phone OTP stays off: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
