import { Controller, Get, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { DomainConfigService } from '../config/domain-config.service';
import {
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';

const DB_CHECK_TIMEOUT_MS = 2_000;

@Controller('health')
export class HealthController {
  constructor(
    private readonly domainConfig: DomainConfigService,
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
  ) {}

  @Get()
  async check(@Res() reply?: FastifyReply) {
    // Round 8: bound the DB ping. A hung database previously hung
    // the probe itself (no timeout) or threw a raw 500; now it
    // answers degraded/503 within the budget, same contract as
    // tenant-api readiness. Concurrent probes share one ping
    // (coalescing only, no result caching).
    const dbOk = await this.pingDb();
    const domains = this.domainConfig.getConfig();
    // The API stays usable during a primary-domain outage as long as a
    // fallback is configured; without one the domain layer is degraded.
    // Degraded answers 503 (same body) so load balancers / uptime
    // monitors that only look at the status code actually notice —
    // a 200 with status:"degraded" in the body is invisible to them.
    const degraded =
      !dbOk ||
      (!this.domainConfig.isPrimaryHealthy() && !domains.fallbackDomain);
    const body = {
      status: degraded ? 'degraded' : 'ok',
      service: 'platform-api',
      timestamp: new Date().toISOString(),
      database: dbOk ? 'ok' : 'failed',
      domains: {
        primaryDomain: domains.primaryDomain,
        baseDomains: domains.baseDomains,
        fallbackDomain: domains.fallbackDomain ?? null,
        allowExternalFallback: domains.allowExternalFallback,
        primaryHealthy: this.domainConfig.isPrimaryHealthy(),
        primaryProbe: this.domainConfig.getPrimaryProbeResult(),
        effectiveBaseDomain: this.domainConfig.effectiveBaseDomain(),
        customDomainCname: domains.customDomainCname,
        platformHosts: domains.platformHosts,
      },
    };
    if (reply) {
      return reply.code(degraded ? 503 : 200).send(body);
    }
    return body;
  }

  private inFlightPing: Promise<boolean> | null = null;

  private pingDb(): Promise<boolean> {
    if (!this.inFlightPing) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.inFlightPing = Promise.race([
        this.platformDb!.ping().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), DB_CHECK_TIMEOUT_MS);
          timer.unref?.();
        }),
      ])
        .catch(() => false)
        .finally(() => {
          clearTimeout(timer);
          this.inFlightPing = null;
        });
    }
    return this.inFlightPing;
  }
}
