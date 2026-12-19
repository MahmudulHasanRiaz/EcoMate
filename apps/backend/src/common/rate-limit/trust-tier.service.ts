import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import type { FastifyRequest } from 'fastify';
import { TrustTier } from './trust-tier.enum';
import { clientIpFromRequest } from '../client-ip';

export interface TrustResult {
  tier: TrustTier;
  identity: string;
}

@Injectable()
export class TrustTierService {
  private readonly logger = new Logger(TrustTierService.name);
  private readonly cookieSecret: string;

  // Pre-fix hardcoded fallback. VERIFY-ONLY so cookies issued before this
  // fix (24h TTL) keep working; never used to sign new cookies.
  private static readonly LEGACY_COOKIE_SECRET =
    'dev-ratelimit-cookie-secret-change-in-production';

  constructor(private readonly config: ConfigService) {
    const configured = this.config.get<string>('RATE_LIMIT_COOKIE_SECRET');
    if (configured?.trim()) {
      this.cookieSecret = configured;
      return;
    }
    // No dedicated secret provisioned: derive one from JWT_SECRET (already
    // required in production, see common/prod-env.ts) with domain
    // separation, instead of the old known hardcoded fallback that let
    // anyone forge a trusted-tier cookie.
    const jwtSecret = this.config.get<string>('JWT_SECRET');
    if (jwtSecret?.trim()) {
      this.cookieSecret = crypto
        .createHmac('sha256', jwtSecret)
        .update('rate-limit-cookie-secret:v1')
        .digest('hex');
      return;
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'RATE_LIMIT_COOKIE_SECRET (or JWT_SECRET to derive it from) is ' +
          'required in production; refusing the known fallback secret.',
      );
    }
    this.logger.warn(
      'No RATE_LIMIT_COOKIE_SECRET/JWT_SECRET set; using an ephemeral ' +
        'dev-only rate-limit cookie secret.',
    );
    this.cookieSecret = crypto.randomBytes(32).toString('hex');
  }

  private hmacMatches(payload: string, hmac: string): boolean {
    for (const secret of [
      this.cookieSecret,
      TrustTierService.LEGACY_COOKIE_SECRET,
    ]) {
      const expected = crypto
        .createHmac('sha256', secret)
        .update(payload)
        .digest('base64url');
      if (
        hmac.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(expected))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * FUTURE ROTATION EXTENSION POINTS
   *
   * 1. Near-expiry silent refresh:
   *    In determine(), after verifyBrowserTrustCookie() succeeds, check
   *    tsB36 age. If remaining TTL < 2h (ageMs > 7200000), generate a new
   *    token and attach it to the response so the next page load picks it up.
   *    Store the old token in a short-lived allow-list so inflight requests
   *    using it don't drop to UNKNOWN mid-page.
   *
   * 2. Login/logout regeneration:
   *    Call invalidateBrowserTrust(sessionId) from the auth controller after
   *    login/logout. Add an in-memory set of invalidated nonces (with a 25h
   *    TTL) and check it in verifyBrowserTrustCookie().
   *
   * 3. Suspicious activity invalidation:
   *    After risk-score threshold or anomaly detection, the RiskScoreService
   *    or BlockedEntriesService calls invalidateBrowserTrust(identity) to
   *    force the offending client back to UNKNOWN, resetting their effective
   *    limit to the lowest tier.
   *
   * Each hook is optional — current 24h rotation is acceptable for launch.
   */

  determine(request: FastifyRequest): TrustResult {
    const userId = this.extractUserId(request);
    if (userId) {
      return { tier: TrustTier.AUTHENTICATED, identity: `user:${userId}` };
    }

    const sessionId = this.verifySessionCookie(request);
    if (sessionId) {
      return { tier: TrustTier.SESSION, identity: `sess:${sessionId}` };
    }

    const btNonce = this.verifyBrowserTrustCookie(request);
    if (btNonce) {
      return { tier: TrustTier.BROWSER_TRUST, identity: `bt:${btNonce}` };
    }

    return { tier: TrustTier.UNKNOWN, identity: `ip:${this.extractIp(request)}` };
  }

  extractIp(request: FastifyRequest): string {
    // Fastify-resolved req.ip under trusted proxy ranges; never the
    // client-forgeable leftmost X-Forwarded-For entry (that let an
    // unknown-tier client rotate rate-limit buckets per request).
    return clientIpFromRequest(request);
  }

  private extractUserId(request: FastifyRequest): string | null {
    try {
      const user = (request as any).user;
      if (user?.id) return user.id;
      if (user?.userId) return user.userId;
      if (user?.sub) return user.sub;
      return null;
    } catch {
      return null;
    }
  }

  private verifySessionCookie(request: FastifyRequest): string | null {
    try {
      const cookie = request.cookies?.['_rm_sess'];
      if (!cookie) return null;

      const parts = cookie.split('.');
      if (parts.length !== 3) return null;

      const [tsB36, sid, hmac] = parts;
      const ageMs = Date.now() - parseInt(tsB36, 36) * 1000;
      if (ageMs > 86400000 || ageMs < 0) return null;

      if (!this.hmacMatches(`${tsB36}.${sid}`, hmac)) {
        return null;
      }

      return sid;
    } catch {
      return null;
    }
  }

  verifyBrowserTrustCookie(request: FastifyRequest): string | null {
    try {
      const cookie = request.cookies?.['_rm_bt'];
      if (!cookie) return null;

      const parts = cookie.split('.');
      if (parts.length !== 3) return null;

      const [tsB36, nonce, hmac] = parts;
      const ageMs = Date.now() - parseInt(tsB36, 36) * 1000;
      if (ageMs > 86400000 || ageMs < 0) return null;

      if (!this.hmacMatches(`${tsB36}.${nonce}`, hmac)) {
        return null;
      }

      return nonce;
    } catch {
      return null;
    }
  }

  createSessionCookieValue(): { value: string; id: string } {
    const timestamp = Math.floor(Date.now() / 1000).toString(36);
    const sessionId = crypto.randomBytes(12).toString('base64url');
    const hmac = crypto
      .createHmac('sha256', this.cookieSecret)
      .update(`${timestamp}.${sessionId}`)
      .digest('base64url');
    return { value: `${timestamp}.${sessionId}.${hmac}`, id: sessionId };
  }

  createBrowserTrustToken(): string {
    const timestamp = Math.floor(Date.now() / 1000).toString(36);
    const nonce = crypto.randomBytes(12).toString('base64url');
    const hmac = crypto
      .createHmac('sha256', this.cookieSecret)
      .update(`${timestamp}.${nonce}`)
      .digest('base64url');
    return `${timestamp}.${nonce}.${hmac}`;
  }
}
