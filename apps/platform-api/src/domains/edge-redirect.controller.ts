import {
  Controller,
  Get,
  Headers,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { FastifyReply } from 'fastify';
import { DomainsService } from './domains.service';

/**
 * Caddy forward_auth target for tenant page paths. Returns 200 to serve
 * normally, or 308 to the tenant's main host for a verified REDIRECT
 * alias (path + query preserved, /admin included). The target host
 * always comes from the stored main-domain row; request input only
 * supplies the alias host and the path, and the path is sanitized so
 * this can never become an open redirect.
 *
 * Guarded by the same edge token Caddy already carries for TLS ask
 * (TLS_ASK_TOKEN, fallback INTERNAL_SERVICE_SECRET), sent as a header.
 */
@Controller('internal/domain-redirect')
export class EdgeRedirectController {
  constructor(private readonly domains: DomainsService) {}

  @Get()
  async check(
    @Headers('x-edge-token') token: string | undefined,
    @Headers('x-forwarded-host') forwardedHost: string | undefined,
    @Headers('host') host: string | undefined,
    @Headers('x-forwarded-uri') forwardedUri: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    const expected =
      process.env.TLS_ASK_TOKEN || process.env.INTERNAL_SERVICE_SECRET;
    if (!expected || !token || !safeEqual(token, expected)) {
      throw new UnauthorizedException('Invalid edge token');
    }
    const target = await this.domains.resolveRedirectTarget(
      forwardedHost ?? host ?? '',
    );
    if (!target) {
      return reply.code(200).send({ redirect: false });
    }
    const path = sanitisePath(forwardedUri);
    return reply
      .code(308)
      .header('location', `https://${target}${path}`)
      .send({ redirect: true });
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Origin-form path+query only; anything else collapses to '/'. */
export function sanitisePath(raw: string | undefined): string {
  const uri = (raw ?? '/').trim();
  if (
    !uri.startsWith('/') ||
    uri.startsWith('//') ||
    uri.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(uri)
  ) {
    return '/';
  }
  return uri;
}
