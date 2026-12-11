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
    const host = String(domain ?? '').trim().toLowerCase();
    if (!host) {
      throw new NotFoundException('Host is not allowed');
    }
    if (await this.domains.isTlsHostAllowed(String(domain))) {
      return { allow: true, domain: host };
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
      return { allow: true, domain: host };
    }
    throw new NotFoundException('Host is not allowed');
  }

  private async delegateAsk(host: string): Promise<boolean> {
    if (process.env.DEPLOYMENT_ENV !== 'production') return false;
    const url = process.env.EDGE_TLS_ASK_DELEGATE_URL;
    const token = process.env.EDGE_STAGING_TLS_ASK_TOKEN;
    const suffixes = (process.env.EDGE_TLS_ASK_DELEGATE_SUFFIXES ?? '')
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
      return response.ok;
    } catch {
      return false;
    }
  }
}
