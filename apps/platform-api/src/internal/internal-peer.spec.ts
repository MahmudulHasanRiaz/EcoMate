import { isDirectInternalPeer, isPrivateIp } from './internal-peer';

describe('isPrivateIp (platform)', () => {
  it.each(['10.0.0.5', '172.18.0.3', '192.168.1.10', '127.0.0.1', '::1', 'fd00::8', '::ffff:10.0.0.9'])(
    'treats %s as private',
    (ip) => expect(isPrivateIp(ip)).toBe(true),
  );
  it.each(['8.8.8.8', '172.32.0.1', '203.0.113.7', '', undefined, null])(
    'treats %s as not private',
    (ip) => expect(isPrivateIp(ip as any)).toBe(false),
  );
});

describe('isDirectInternalPeer', () => {
  const req = (peer: string, headers: Record<string, unknown> = {}) => ({
    headers,
    socket: { remoteAddress: peer },
  });

  it('accepts a direct overlay caller', () => {
    expect(isDirectInternalPeer(req('10.0.1.7'))).toBe(true);
    expect(isDirectInternalPeer(req('127.0.0.1'))).toBe(true);
  });

  it('rejects Caddy-proxied public requests (private Caddy peer + forwarded headers)', () => {
    expect(
      isDirectInternalPeer(req('172.18.0.2', { 'x-forwarded-for': '203.0.113.9' })),
    ).toBe(false);
    expect(
      isDirectInternalPeer(req('172.18.0.2', { 'x-forwarded-proto': 'https' })),
    ).toBe(false);
    expect(
      isDirectInternalPeer(req('172.18.0.2', { forwarded: 'for=203.0.113.9' })),
    ).toBe(false);
  });

  it('rejects public peers and missing peers', () => {
    expect(isDirectInternalPeer(req('203.0.113.9'))).toBe(false);
    expect(isDirectInternalPeer({ headers: {} })).toBe(false);
  });
});
