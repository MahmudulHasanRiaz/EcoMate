import {
  Controller,
  Get,
  NotFoundException,
  Query,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { DomainsService } from './domains.service';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Caddy on-demand TLS "ask" endpoint.
 *
 * Caddy calls GET <ask-url>?domain=<host> and issues a certificate only for a
 * 2xx response. Caddy cannot send custom headers, so the shared secret rides a
 * query parameter (Caddyfile: ...allow?token={env.TLS_ASK_TOKEN}); the endpoint
 * must stay on the private network. Only known tenant hosts are allowed:
 * SUBDOMAIN domains always, CUSTOM domains only once VERIFIED.
 */
@Controller('internal/tls')
export class TlsAskController {
  constructor(private readonly domains: DomainsService) {}

  @Get('allow')
  async allow(@Query('domain') domain: string, @Query('token') token: string) {
    const expected =
      process.env.TLS_ASK_TOKEN || process.env.INTERNAL_SERVICE_SECRET;
    if (!expected) {
      throw new ServiceUnavailableException(
        'TLS ask endpoint is not configured',
      );
    }
    if (!token || !safeEqual(String(token), expected)) {
      throw new UnauthorizedException('Unauthorized');
    }
    const host = String(domain ?? '')
      .trim()
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '');
    if (!host) {
      throw new NotFoundException('Host is not allowed');
    }
    // Exact platform hosts served by this edge (Boss 2026-12-18):
    // www.staging.ecomate.bd also matches the staging tenant
    // wildcard *.staging.ecomate.bd, and staging.ecomate.bd matches
    // the :443 on-demand catch-all, so Caddy's first-matching
    // automation policy can route both through this ask endpoint
    // even though their site blocks are exact plain-TLS vhosts.
    // Denying them here = no certificate = ERR_SSL_PROTOCOL_ERROR,
    // with no ACME attempt ever logged. Allow ONLY the exact hosts
    // named in EDGE_TLS_ASK_ALLOW_HOSTS (compose wires the staging
    // landing + apex hosts from the same stack env the Caddyfile
    // reads) — never a suffix, or invented tenant slugs could burn
    // the Let's Encrypt quota.
    // Belt and braces (2026-12-18, ask still 404 after allowlist
    // deploy with stack env proven correct): also read the staging
    // landing/apex host vars directly, so a compose interpolation
    // miss on EDGE_TLS_ASK_ALLOW_HOSTS alone can no longer empty
    // the allowlist. Compose passes all three to saas-api.
    const exactAllowHosts = [
      process.env.EDGE_TLS_ASK_ALLOW_HOSTS || '',
      process.env.EDGE_STAGING_LANDING_HOST || '',
      process.env.EDGE_STAGING_APEX_HOST || '',
    ]
      .join(',')
      .split(',')
      .map((entry) =>
        entry
          .trim()
          .toLowerCase()
          .replace(/:\d+$/, '')
          .replace(/\.$/, ''),
      )
      .filter(
        (entry) =>
          Boolean(entry) &&
          !entry.endsWith('.localhost') &&
          !entry.startsWith('*.'),
      );
    if (exactAllowHosts.includes(host)) {
      // eslint-disable-next-line no-console
      console.log(`[tls-ask] allow ${host} reason=exact-allowlist`);
      return { allow: true, domain: host };
    }
    try {
      if (await this.domains.isTlsHostAllowed(host)) {
        // eslint-disable-next-line no-console
        console.log(`[tls-ask] allow ${host} reason=tenant-domain`);
        return { allow: true, domain: host };
      }
    } catch {
      // Local lookup failure must not block delegation for staging
      // tenant hosts; the delegate still fails closed below.
    }
    // Production edge delegation (Boss 2026-12-12): production Caddy
    // is the sole 80/443 edge and also serves staging tenant hosts,
    // but only the staging database knows staging tenants. On
    // production only, a locally-denied host under a delegated
    // suffix is asked to the staging saas-api over the shared
    // ecomate-edge overlay, authenticated with the staging edge
    // token Boss set in the prod stack env. Fail closed on any
    // error/timeout; staging itself never delegates (no loop).
    // Never suffix-allow locally: anyone could burn the faah.net
    // Let's Encrypt quota with invented staging slugs.
    if (await this.delegateAsk(host)) {
      // eslint-disable-next-line no-console
      console.log(`[tls-ask] allow ${host} reason=staging-delegate`);
      return { allow: true, domain: host };
    }
    // Safe diagnostic (host + reason only, never the token): a 404
    // here after the allowlist deploy was undebuggable from logs.
    // allowlist= shows exactly which exact hosts this container
    // sees, so an env/interpolation miss is visible in one line.
    // eslint-disable-next-line no-console
    console.warn(
      `[tls-ask] deny ${host || '(empty)'} reason=no-match allowlist=[${exactAllowHosts.join(',')}] env=${process.env.DEPLOYMENT_ENV || 'unset'}`,
    );
    throw new NotFoundException('Host is not allowed');
  }

  private async delegateAsk(host: string): Promise<boolean> {
    if (process.env.DEPLOYMENT_ENV !== 'production') return false;
    const url =
      process.env.EDGE_TLS_ASK_DELEGATE_URL ||
      'http://staging-saas-api:4100/api/internal/tls/allow';
    const token = process.env.EDGE_STAGING_TLS_ASK_TOKEN;
    const suffixes = (
      process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES || '.staging.faah.net'
    )
      .split(',')
      .map((suffix) => suffix.trim().toLowerCase())
      .filter(Boolean);
    if (!url || !token || !suffixes.some((suffix) => host.endsWith(suffix))) {
      return false;
    }
    try {
      const ask = new URL(url);
      ask.searchParams.set('domain', host);
      ask.searchParams.set('token', token);
      const response = await fetch(ask, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        // eslint-disable-next-line no-console
        console.warn(
          `[tls-ask] staging delegate denied ${host}: HTTP ${response.status} (check EDGE_STAGING_TLS_ASK_TOKEN matches staging effective ask token)`,
        );
      }
      return response.ok;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn(
        `[tls-ask] staging delegate unreachable for ${host}: ${error instanceof Error ? error.name : 'error'}`,
      );
      return false;
    }
  }
}
