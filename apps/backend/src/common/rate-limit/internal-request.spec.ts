import {
  isInternalRequest,
  isDirectPlatformServiceRequest,
  isPlatformServiceRequest,
  isPrivateIp,
} from './internal-request';

/**
 * F1+F2 (owner decisions, avelto follow-ups): the rate-limit exemption for
 * internal calls requires BOTH the shared-secret header AND a private TCP
 * peer. Either factor alone must never suffice — x-forwarded-for is
 * client-controlled and is deliberately never consulted.
 */
describe('isPrivateIp', () => {
  it.each([
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.10',
    '127.0.0.1',
    '169.254.1.1',
    '::1',
    'fe80::1',
    'fd00::8',
    '::ffff:192.168.0.9',
  ])('treats %s as private', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '172.15.0.1', '1.1.1.1', '203.0.113.7', '', undefined, null])(
    'treats %s as public/not-private',
    (ip) => {
      expect(isPrivateIp(ip as any)).toBe(false);
    },
  );
});

describe('isInternalRequest', () => {
  const SECRET = 'test-internal-secret-value';
  const makeReq = (peer: string, header?: string, xff?: string) =>
    ({
      headers: {
        ...(header !== undefined ? { 'x-internal-secret': header } : {}),
        ...(xff ? { 'x-forwarded-for': xff } : {}),
      },
      socket: { remoteAddress: peer },
      ip: xff || peer,
    }) as any;

  beforeEach(() => {
    process.env.INTERNAL_SHARED_SECRET = SECRET;
  });
  afterEach(() => {
    delete process.env.INTERNAL_SHARED_SECRET;
  });

  it('accepts secret + private peer', () => {
    expect(isInternalRequest(makeReq('172.18.0.3', SECRET))).toBe(true);
  });

  it('rejects secret from a PUBLIC peer (leaked secret cannot be replayed from the internet)', () => {
    expect(isInternalRequest(makeReq('203.0.113.9', SECRET))).toBe(false);
  });

  it('rejects a private peer without the secret', () => {
    expect(isInternalRequest(makeReq('10.0.0.2'))).toBe(false);
  });

  it('rejects a wrong secret', () => {
    expect(isInternalRequest(makeReq('10.0.0.2', 'wrong-secret-value-here'))).toBe(false);
  });

  it('never trusts x-forwarded-for: a public peer claiming a private XFF is rejected', () => {
    expect(isInternalRequest(makeReq('203.0.113.9', SECRET, '10.0.0.1'))).toBe(false);
  });

  it('is OFF entirely when the env secret is not configured', () => {
    delete process.env.INTERNAL_SHARED_SECRET;
    expect(isInternalRequest(makeReq('127.0.0.1', SECRET))).toBe(false);
  });
});

describe('isPlatformServiceRequest', () => {
  const SECRET = 'test-platform-service-secret';
  const SERVICE_KEY = 'INTERNAL_SERVICE_SECRET';
  const makeReq = (peer: string, header?: string, xff?: string) =>
    ({
      headers: {
        ...(header !== undefined ? { 'x-platform-service-token': header } : {}),
        ...(xff ? { 'x-forwarded-for': xff } : {}),
      },
      socket: { remoteAddress: peer },
      ip: xff || peer,
    }) as any;

  beforeEach(() => {
    process.env[SERVICE_KEY] = SECRET;
  });
  afterEach(() => {
    delete process.env.INTERNAL_SERVICE_SECRET;
  });

  it('accepts a valid platform token + private peer', () => {
    expect(isPlatformServiceRequest(makeReq('172.18.0.3', SECRET))).toBe(true);
  });

  it('rejects a valid token from a PUBLIC peer', () => {
    expect(isPlatformServiceRequest(makeReq('203.0.113.9', SECRET))).toBe(false);
  });

  it('rejects a private peer without the token', () => {
    expect(isPlatformServiceRequest(makeReq('10.0.0.2'))).toBe(false);
  });

  it('rejects a wrong token', () => {
    expect(
      isPlatformServiceRequest(makeReq('10.0.0.2', 'wrong-token-value-here')),
    ).toBe(false);
  });

  it('does not accept the x-internal-secret header as a platform token', () => {
    const req = {
      headers: { 'x-internal-secret': SECRET },
      socket: { remoteAddress: '127.0.0.1' },
    } as any;
    expect(isPlatformServiceRequest(req)).toBe(false);
  });

  it('never trusts x-forwarded-for', () => {
    expect(isPlatformServiceRequest(makeReq('203.0.113.9', SECRET, '10.0.0.1'))).toBe(false);
  });

  it('is OFF entirely when the env secret is not configured', () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    expect(isPlatformServiceRequest(makeReq('127.0.0.1', SECRET))).toBe(false);
  });
});

describe('isDirectPlatformServiceRequest (guard-grade)', () => {
  const SECRET = 'test-platform-service-secret';
  const makeReq = (peer: string, headers: Record<string, unknown> = {}) =>
    ({
      headers: { 'x-platform-service-token': SECRET, ...headers },
      socket: { remoteAddress: peer },
    }) as any;

  beforeEach(() => {
    process.env.INTERNAL_SERVICE_SECRET = SECRET;
  });
  afterEach(() => {
    delete process.env.INTERNAL_SERVICE_SECRET;
  });

  it('accepts a direct overlay caller (private peer, no forwarded headers)', () => {
    expect(isDirectPlatformServiceRequest(makeReq('10.0.1.7'))).toBe(true);
    expect(isDirectPlatformServiceRequest(makeReq('127.0.0.1'))).toBe(true);
  });

  it('rejects a Caddy-proxied public request even with a valid token (private Caddy peer + forwarded headers)', () => {
    expect(
      isDirectPlatformServiceRequest(
        makeReq('172.18.0.2', { 'x-forwarded-for': '203.0.113.9' }),
      ),
    ).toBe(false);
    expect(
      isDirectPlatformServiceRequest(
        makeReq('172.18.0.2', { 'x-forwarded-proto': 'https' }),
      ),
    ).toBe(false);
    expect(
      isDirectPlatformServiceRequest(
        makeReq('172.18.0.2', { 'x-forwarded-host': 'tenant.example.com' }),
      ),
    ).toBe(false);
    expect(
      isDirectPlatformServiceRequest(
        makeReq('172.18.0.2', { forwarded: 'for=203.0.113.9;proto=https' }),
      ),
    ).toBe(false);
  });

  it('rejects a valid token from a public peer and a wrong token from a private peer', () => {
    expect(isDirectPlatformServiceRequest(makeReq('203.0.113.9'))).toBe(false);
    const wrong = {
      headers: { 'x-platform-service-token': 'wrong-token-value-here' },
      socket: { remoteAddress: '10.0.0.2' },
    } as any;
    expect(isDirectPlatformServiceRequest(wrong)).toBe(false);
  });
});
