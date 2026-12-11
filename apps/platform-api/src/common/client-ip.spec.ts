import {
  clientIpFromRequest,
  forwardedClientIp,
  resolveClientIp,
  trustedProxyRanges,
} from './client-ip';

/**
 * X-Forwarded-For spoof regression (2026-12-11): Caddy appends its
 * peer IP, so entries left of the appended one are client-supplied.
 * The resolver must never return a forged leftmost entry.
 */
describe('resolveClientIp (trusted-proxy walk)', () => {
  it('Caddy only: spoofed entry left of the appended client IP is ignored', () => {
    expect(resolveClientIp('172.18.0.5', '1.1.1.1, 203.0.113.9')).toBe(
      '203.0.113.9',
    );
  });

  it('Caddy only: single appended entry is the client', () => {
    expect(resolveClientIp('172.18.0.5', '203.0.113.9')).toBe('203.0.113.9');
  });

  it('public direct peer: XFF ignored entirely', () => {
    expect(resolveClientIp('203.0.113.9', '1.1.1.1')).toBe('203.0.113.9');
    expect(resolveClientIp('203.0.113.9', '1.1.1.1, 2.2.2.2')).toBe(
      '203.0.113.9',
    );
  });

  it('upstream proxy not configured: its egress IP wins, never the spoof', () => {
    // Client -> Cloudflare (appended client) -> Caddy (appended CF egress)
    expect(
      resolveClientIp('172.18.0.5', '1.1.1.1, 198.51.100.7, 203.0.113.9'),
    ).toBe('203.0.113.9');
  });

  it('upstream proxy configured via TRUSTED_PROXIES: real client resolved', () => {
    const ranges = trustedProxyRanges({
      TRUSTED_PROXIES: '203.0.113.0/24',
    } as NodeJS.ProcessEnv);
    expect(
      resolveClientIp('172.18.0.5', '1.1.1.1, 198.51.100.7, 203.0.113.9', ranges),
    ).toBe('198.51.100.7');
  });

  it('loopback peer (dev) honours the appended entry', () => {
    expect(resolveClientIp('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
  });

  it('malformed / missing XFF falls back to the peer', () => {
    expect(resolveClientIp('172.18.0.5', 'not-an-ip')).toBe('172.18.0.5');
    expect(resolveClientIp('172.18.0.5', undefined)).toBe('172.18.0.5');
    expect(resolveClientIp('172.18.0.5', '')).toBe('172.18.0.5');
  });

  it('IPv6 client and IPv4-mapped peer normalize', () => {
    expect(resolveClientIp('172.18.0.5', '2001:db8::1')).toBe('2001:db8::1');
    expect(resolveClientIp('::ffff:172.18.0.5', '203.0.113.9')).toBe(
      '203.0.113.9',
    );
  });
});

describe('trustedProxyRanges', () => {
  it('defaults to loopback/linklocal/uniquelocal only', () => {
    expect(trustedProxyRanges({} as NodeJS.ProcessEnv)).toEqual([
      'loopback',
      'linklocal',
      'uniquelocal',
    ]);
  });

  it('rejects trust-everything and invalid ranges at boot', () => {
    expect(() =>
      trustedProxyRanges({ TRUSTED_PROXIES: '0.0.0.0/0' } as NodeJS.ProcessEnv),
    ).toThrow(/not a valid/);
    expect(() =>
      trustedProxyRanges({ TRUSTED_PROXIES: '::/0' } as NodeJS.ProcessEnv),
    ).toThrow(/not a valid/);
    expect(() =>
      trustedProxyRanges({ TRUSTED_PROXIES: 'bogus' } as NodeJS.ProcessEnv),
    ).toThrow(/not a valid/);
  });
});

describe('clientIpFromRequest / forwardedClientIp', () => {
  it('prefers Fastify-resolved req.ip over the raw header', () => {
    expect(
      clientIpFromRequest({
        ip: '203.0.113.9',
        headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' },
        socket: { remoteAddress: '172.18.0.5' },
      }),
    ).toBe('203.0.113.9');
  });

  it('audit walk: rightmost untrusted hop, spoof ignored', () => {
    expect(forwardedClientIp('1.1.1.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(forwardedClientIp(null)).toBeNull();
    expect(forwardedClientIp('garbage')).toBeNull();
  });
});
