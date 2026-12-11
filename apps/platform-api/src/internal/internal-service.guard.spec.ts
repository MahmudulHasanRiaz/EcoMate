import { UnauthorizedException } from '@nestjs/common';
import { InternalServiceGuard } from './internal-service.guard';

function contextWithHeaders(
  headers: Record<string, unknown>,
  peer = '10.0.1.7',
): any {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers, socket: { remoteAddress: peer } }),
    }),
  };
}

describe('InternalServiceGuard', () => {
  const guard = new InternalServiceGuard();
  const ORIGINAL = { ...process.env };

  afterAll(() => {
    process.env = ORIGINAL;
  });

  it('fails closed when the shared secret is not configured', () => {
    delete process.env.INTERNAL_SERVICE_SECRET;
    expect(() =>
      guard.canActivate(
        contextWithHeaders({ 'x-platform-service-token': 'anything' }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('accepts the configured service token', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    expect(
      guard.canActivate(
        contextWithHeaders({ 'x-platform-service-token': 'internal-secret' }),
      ),
    ).toBe(true);
  });

  it('rejects missing or wrong tokens', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    expect(() => guard.canActivate(contextWithHeaders({}))).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      guard.canActivate(
        contextWithHeaders({ 'x-platform-service-token': 'wrong' }),
      ),
    ).toThrow(UnauthorizedException);
  });
});

describe('InternalServiceGuard direct-peer requirement', () => {
  const guard = new InternalServiceGuard();
  const ORIGINAL = process.env.INTERNAL_SERVICE_SECRET;
  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = ORIGINAL;
  });

  it('rejects a valid token from a public peer', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    expect(() =>
      guard.canActivate(
        contextWithHeaders(
          { 'x-platform-service-token': 'internal-secret' },
          '203.0.113.9',
        ),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('rejects a valid token relayed by Caddy (private peer + forwarded headers)', () => {
    process.env.INTERNAL_SERVICE_SECRET = 'internal-secret';
    expect(() =>
      guard.canActivate(
        contextWithHeaders(
          {
            'x-platform-service-token': 'internal-secret',
            'x-forwarded-for': '203.0.113.9',
            'x-forwarded-proto': 'https',
          },
          '172.18.0.2',
        ),
      ),
    ).toThrow(UnauthorizedException);
  });
});
