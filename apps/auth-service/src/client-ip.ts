import { isIP } from 'node:net';

/**
 * Trusted-proxy client-IP resolution (security fix 2026-12-11).
 *
 * Caddy (the only public edge) APPENDS its peer IP to
 * X-Forwarded-For, so client-supplied entries sit to the LEFT of the
 * appended entry and are spoofable. The old code trusted the first
 * (leftmost) entry and Fastify ran with `trustProxy: true` (trust
 * every hop), so any client could forge its rate-limit / audit /
 * IP-block identity by sending `X-Forwarded-For: <anything>`.
 *
 * Model (proxy-addr semantics, same as Go inbox-intake clientIP):
 * walk [socket peer, ...XFF right-to-left] while the current hop is a
 * trusted proxy; the first untrusted hop is the client IP. A public
 * direct peer is never trusted, so its XFF is ignored entirely.
 * Trusted by default: loopback / link-local / unique-local (Caddy on
 * the docker network). An upstream proxy in front of Caddy (e.g.
 * Cloudflare) must be added explicitly via TRUSTED_PROXIES
 * (comma-separated IPs/CIDRs) or its egress IP becomes the client IP
 * (shared bucket, but never spoofable).
 */

export const DEFAULT_TRUSTED_PROXY_RANGES = [
  'loopback',
  'linklocal',
  'uniquelocal',
] as const;

const NAMED_RANGES: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

function normalizeIp(ip: string): string {
  const trimmed = ip.trim().toLowerCase();
  // IPv4-mapped IPv6 (::ffff:203.0.113.9) is the IPv4 address.
  return trimmed.startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4
    ? trimmed.slice(7)
    : trimmed;
}

function ipToBigInt(ip: string): { value: bigint; bits: number } | null {
  const normalized = normalizeIp(ip);
  const version = isIP(normalized);
  if (version === 4) {
    let value = 0n;
    for (const part of normalized.split('.')) {
      value = (value << 8n) | BigInt(Number(part));
    }
    return { value, bits: 32 };
  }
  if (version === 6) {
    let addr = normalized;
    // Expand an embedded IPv4 tail (e.g. ::ffff:0:203.0.113.9 forms).
    const lastColon = addr.lastIndexOf(':');
    const tail = addr.slice(lastColon + 1);
    if (isIP(tail) === 4) {
      const [a, b, c, d] = tail.split('.').map(Number);
      addr =
        addr.slice(0, lastColon + 1) +
        ((a << 8) | b).toString(16) +
        ':' +
        ((c << 8) | d).toString(16);
    }
    const [left, right] = addr.split('::');
    const leftParts = left ? left.split(':').filter(Boolean) : [];
    const rightParts = right ? right.split(':').filter(Boolean) : [];
    const missing = 8 - leftParts.length - rightParts.length;
    if (missing < 0 || (addr.includes('::') === false && missing !== 0)) {
      return null;
    }
    const parts = [
      ...leftParts,
      ...Array.from({ length: Math.max(missing, 0) }, () => '0'),
      ...rightParts,
    ];
    if (parts.length !== 8) return null;
    let value = 0n;
    for (const part of parts) {
      const n = parseInt(part, 16);
      if (!Number.isFinite(n) || n < 0 || n > 0xffff) return null;
      value = (value << 16n) | BigInt(n);
    }
    return { value, bits: 128 };
  }
  return null;
}

function ipInRange(ip: string, range: string): boolean {
  const [base, prefixText] = range.split('/');
  const ipParsed = ipToBigInt(ip);
  const baseParsed = ipToBigInt(base);
  if (!ipParsed || !baseParsed || ipParsed.bits !== baseParsed.bits) {
    return false;
  }
  const prefix =
    prefixText === undefined ? ipParsed.bits : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > ipParsed.bits) {
    return false;
  }
  if (prefix === 0) return true;
  const shift = BigInt(ipParsed.bits - prefix);
  return ipParsed.value >> shift === baseParsed.value >> shift;
}

function expandRanges(ranges: readonly string[]): string[] {
  const expanded: string[] = [];
  for (const range of ranges) {
    const named = NAMED_RANGES[range.trim().toLowerCase()];
    if (named) expanded.push(...named);
    else expanded.push(range.trim());
  }
  return expanded;
}

export function isTrustedProxyAddress(
  ip: string | undefined | null,
  ranges: readonly string[] = DEFAULT_TRUSTED_PROXY_RANGES,
): boolean {
  if (!ip || isIP(normalizeIp(ip)) === 0) return false;
  return expandRanges(ranges).some((range) => ipInRange(ip, range));
}

/**
 * Fastify `trustProxy` value + raw-request walk ranges. Env entries
 * are validated eagerly: a typo or a trust-everything range
 * (0.0.0.0/0, ::/0) fails boot instead of silently reopening the
 * spoof. `envVar` lets auth-service reuse AUTH_TRUSTED_PROXIES.
 */
export function trustedProxyRanges(
  env: NodeJS.ProcessEnv = process.env,
  envVar = 'TRUSTED_PROXIES',
): string[] {
  const extra = (env[envVar] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of extra) {
    if (NAMED_RANGES[entry.toLowerCase()]) continue;
    const [base, prefixText, ...rest] = entry.split('/');
    const version = isIP(normalizeIp(base));
    const maxPrefix = version === 4 ? 32 : version === 6 ? 128 : 0;
    const prefix =
      prefixText === undefined ? maxPrefix : Number(prefixText);
    if (
      rest.length > 0 ||
      version === 0 ||
      !Number.isInteger(prefix) ||
      prefix <= 0 ||
      prefix > maxPrefix
    ) {
      throw new Error(
        `${envVar} entry "${entry}" is not a valid IP/CIDR proxy range ` +
          '(trust-everything ranges are refused)',
      );
    }
  }
  return [...DEFAULT_TRUSTED_PROXY_RANGES, ...extra];
}

export interface ClientIpRequestLike {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string } | null;
  raw?: { socket?: { remoteAddress?: string } | null };
}

/**
 * Resolve the client IP for a raw (non-Fastify) request, or a Fastify
 * request whose `ip` is unavailable. Never returns a client-supplied
 * XFF entry that a trusted proxy did not append after it.
 */
export function resolveClientIp(
  socketAddress: string | undefined | null,
  forwardedFor: string | string[] | undefined,
  ranges: readonly string[] = trustedProxyRanges(),
): string {
  const peer = socketAddress ? normalizeIp(socketAddress) : '';
  if (!peer || isIP(peer) === 0) return peer || '0.0.0.0';
  const header = Array.isArray(forwardedFor)
    ? forwardedFor.join(',')
    : forwardedFor;
  const entries = (header ?? '')
    .split(',')
    .map((entry) => normalizeIp(entry))
    .filter(Boolean);
  // [peer, rightmost XFF, ..., leftmost XFF]
  const chain = [peer, ...entries.reverse()];
  for (let i = 0; i < chain.length - 1; i++) {
    if (!isTrustedProxyAddress(chain[i], ranges)) return chain[i];
    if (isIP(chain[i + 1]) === 0) return chain[i];
  }
  return chain[chain.length - 1];
}

/**
 * Client IP from a Fastify request: `request.ip` is already resolved
 * by Fastify under the trusted-proxy ranges wired in main.ts. The raw
 * walk is only a fallback for unit-test / middleware shapes without
 * Fastify's getter — it applies the same trust model, never the
 * leftmost XFF entry.
 */
export function clientIpFromRequest(
  request: ClientIpRequestLike,
  ranges?: readonly string[],
): string {
  if (typeof request.ip === 'string' && request.ip) return request.ip;
  return resolveClientIp(
    request.socket?.remoteAddress ?? request.raw?.socket?.remoteAddress,
    request.headers?.['x-forwarded-for'],
    ranges ?? trustedProxyRanges(),
  );
}

/**
 * Audit IP when only the forwarded header survives (Better Auth
 * handoff contexts carry no socket): walk right-to-left past trusted
 * hops. The rightmost entry was appended by Caddy and cannot be
 * forged by the client; entries left of the first untrusted hop are
 * client-supplied and ignored.
 */
export function forwardedClientIp(
  forwardedFor: string | null | undefined,
  ranges: readonly string[] = trustedProxyRanges(),
): string | null {
  const entries = (forwardedFor ?? '')
    .split(',')
    .map((entry) => normalizeIp(entry))
    .filter((entry) => isIP(entry) !== 0);
  if (entries.length === 0) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!isTrustedProxyAddress(entries[i], ranges)) return entries[i];
  }
  return entries[entries.length - 1];
}
