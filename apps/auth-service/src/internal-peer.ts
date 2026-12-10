// Direct internal-peer check (launch-gap audit 2026-12-10), mirroring
// the tenant backend's isDirectPlatformServiceRequest and platform-api's
// isDirectInternalPeer. Legitimate /internal/* callers (platform-api,
// tenant-api) address auth:4200 directly on the overlay: private TCP
// peer, no proxy-forwarded headers. A public request relayed by Caddy
// also arrives from a private peer (Caddy itself) but stamped with
// x-forwarded-* headers, so it fails even with a valid service token.
// The Caddyfile 404s /internal/* on the auth host as the first layer.
export function isPrivateIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  let v = ip.trim().toLowerCase();
  if (v.startsWith('::ffff:')) v = v.slice(7);
  if (v === '::1' || v === 'localhost') return true;
  if (/^fe[89ab][0-9a-f]:/.test(v) || /^f[cd][0-9a-f]{2}:/.test(v)) return true;
  const m = v.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

const FORWARDED_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
] as const;

/**
 * True only for a direct private-network caller. `peerAddress` is the
 * TCP peer (socket.remoteAddress) — never x-forwarded-for, whose mere
 * presence marks the request as proxy-relayed.
 */
export function isDirectInternalPeer(
  headers: Headers,
  peerAddress: string | undefined,
): boolean {
  for (const name of FORWARDED_HEADERS) {
    if (headers.get(name)) return false;
  }
  return isPrivateIp(peerAddress);
}
