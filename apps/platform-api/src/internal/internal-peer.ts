/**
 * Direct internal-peer check (launch-gap audit 2026-12-10), mirroring
 * the tenant backend's isDirectPlatformServiceRequest
 * (apps/backend/src/common/rate-limit/internal-request.ts).
 *
 * Legitimate internal callers (tenant-api, auth, go-api) address
 * saas-api:4100 directly on the overlay: private TCP peer, no
 * proxy-forwarded headers. A public request relayed by Caddy also
 * arrives from a private peer (Caddy itself) but is stamped with
 * x-forwarded-* headers Caddy adds downstream of the client, so the
 * forwarded-header factor is what makes Caddy-proxied calls fail even
 * with a valid service token. The Caddyfile 404s /api/internal/* at
 * the edge as the first layer; this is the in-app second layer.
 * x-forwarded-for is never trusted as an identity — only its
 * presence is used, as a "this was proxied" signal.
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

const FORWARDED_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
] as const;

export interface InternalPeerRequest {
  headers?: Record<string, unknown>;
  socket?: { remoteAddress?: string };
  raw?: { socket?: { remoteAddress?: string } };
}

export function hasForwardedHeaders(request: InternalPeerRequest): boolean {
  const headers = request.headers ?? {};
  return FORWARDED_HEADERS.some((name) => {
    const value = headers[name];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
}

/** Private TCP peer AND not proxy-forwarded. Never consults req.ip /
 * x-forwarded-for for identity (trustProxy makes both spoofable). */
export function isDirectInternalPeer(request: InternalPeerRequest): boolean {
  if (hasForwardedHeaders(request)) return false;
  const peer =
    request.socket?.remoteAddress || request.raw?.socket?.remoteAddress;
  return isPrivateIp(peer);
}
