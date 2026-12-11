import * as crypto from 'crypto';
import type { FastifyRequest } from 'fastify';

export const INTERNAL_SECRET_HEADER = 'x-internal-secret';

/**
 * F1 + F2 (owner decisions, avelto incident follow-ups — implemented
 * together because each half is unsafe alone):
 *
 * F2 — internal service-to-service calls carry a shared-secret header
 * (`x-internal-secret`, env INTERNAL_SHARED_SECRET on both sides).
 * F1 — requests from private-range IPs are exempt from rate limiting.
 *
 * The exemption requires BOTH factors:
 *  - the header matches the configured secret (timing-safe compare), AND
 *  - the TCP peer (socket.remoteAddress — NEVER x-forwarded-for, which is
 *    client-controlled under trustProxy and would let anyone on the
 *    internet spoof "internal" with one header) is a private / loopback /
 *    link-local address.
 *
 * With INTERNAL_SHARED_SECRET unset the feature is OFF: no request is
 * internal, nothing changes. The secret alone is the credential; the
 * private-peer requirement is defense in depth so a leaked secret cannot
 * be replayed from the open internet.
 */
export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  let v = ip.trim().toLowerCase();
  if (v.startsWith('::ffff:')) v = v.slice(7);
  if (v === '::1' || v === 'localhost') return true;
  // IPv6 link-local fe80::/10 and unique-local fc00::/7.
  if (/^fe[89ab][0-9a-f]:/.test(v) || /^f[cd][0-9a-f]{2}:/.test(v)) return true;
  const m = v.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

/**
 * Shared two-factor check: the named header must match the secret
 * (timing-safe compare) AND the TCP peer must be private/loopback.
 * Returns false when the secret is not configured (feature OFF).
 */
function matchesSecretFromPrivatePeer(
  request: FastifyRequest,
  headerName: string,
  secret: string | undefined,
): boolean {
  if (!secret) return false;
  const header = request.headers[headerName];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const peer =
    request.socket?.remoteAddress ||
    (request as any).raw?.socket?.remoteAddress;
  return isPrivateIp(peer);
}

export function isInternalRequest(request: FastifyRequest): boolean {
  return matchesSecretFromPrivatePeer(
    request,
    INTERNAL_SECRET_HEADER,
    process.env.INTERNAL_SHARED_SECRET,
  );
}

export const PLATFORM_SERVICE_TOKEN_HEADER = 'x-platform-service-token';

/**
 * Platform control-plane calls (provisioning, chunked export, purge, usage,
 * entitlement refresh) authenticate with `x-platform-service-token` +
 * INTERNAL_SERVICE_SECRET — the platform never sends `x-internal-secret`,
 * so without this the backend's own rate limiter 429s the platform's
 * bursty internal calls (a chunked export is many rapid requests from one
 * peer; a purge that 429s on its export-first step never deletes anything).
 * Same two-factor model as isInternalRequest: valid token AND a
 * private/loopback TCP peer. Used ONLY by the rate-limit guard; the
 * landing-page preview gate keeps using isInternalRequest.
 */
export function isPlatformServiceRequest(request: FastifyRequest): boolean {
  return matchesSecretFromPrivatePeer(
    request,
    PLATFORM_SERVICE_TOKEN_HEADER,
    process.env.INTERNAL_SERVICE_SECRET,
  );
}

/**
 * Headers a reverse proxy (Caddy) stamps on every proxied request.
 * Direct overlay callers (fetch/http.request to a service name) never
 * send them; a public request relayed by Caddy always carries at
 * least x-forwarded-for/-proto/-host (Caddy appends/sets them and a
 * client cannot strip what Caddy adds downstream of itself).
 */
const FORWARDED_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
] as const;

export function hasForwardedHeaders(request: {
  headers?: Record<string, unknown>;
}): boolean {
  const headers = request.headers ?? {};
  return FORWARDED_HEADERS.some((name) => {
    const value = headers[name];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
}

/**
 * Guard-grade platform-service check (launch-gap audit 2026-12-10):
 * valid token AND private TCP peer AND NOT proxy-forwarded.
 *
 * The private-peer factor alone cannot distinguish a direct overlay
 * caller from Caddy relaying a public request — Caddy itself is a
 * private peer. The forwarded-header factor closes that hole: even a
 * leaked token replayed through a public host (where Caddy stamps
 * x-forwarded-*) is refused, while legitimate platform/auth/Go
 * callers address tenant-api:4000 directly and send no forwarded
 * headers. The Caddyfile also 404s /api/internal/* at the edge; this
 * is the in-app second layer (and covers non-/internal guarded paths
 * such as POST /api/entitlements/refresh).
 *
 * Deliberately NOT folded into isInternalRequest/isPlatformServiceRequest:
 * the storefront proxy legitimately forwards browser requests with
 * x-internal-secret (rate-limit exemption), and those carry forwarded
 * headers by design.
 */
export function isDirectPlatformServiceRequest(
  request: FastifyRequest,
): boolean {
  return (
    !hasForwardedHeaders(request as { headers?: Record<string, unknown> }) &&
    isPlatformServiceRequest(request)
  );
}
