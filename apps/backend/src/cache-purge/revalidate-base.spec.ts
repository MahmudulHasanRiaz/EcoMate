import { isTrustedRevalidateBase } from './cache-purge.service';

describe('isTrustedRevalidateBase (2026-12-09 audit)', () => {
  it('trusts the operator-configured internal URL', () => {
    expect(
      isTrustedRevalidateBase('http://tenant-storefront:3000', {
        internalUrlConfigured: true,
      }),
    ).toBe(true);
  });

  it('rejects an attacker host from the tenant setting', () => {
    expect(
      isTrustedRevalidateBase('https://attacker.example', {
        internalUrlConfigured: false,
        canonicalHost: 'shop.example.com',
      }),
    ).toBe(false);
  });

  it('rejects internal-service SSRF targets', () => {
    for (const base of [
      'http://saas-api:4100',
      'https://169.254.169.254',
      'https://localhost',
    ]) {
      expect(
        isTrustedRevalidateBase(base, {
          internalUrlConfigured: false,
          canonicalHost: 'shop.example.com',
        }),
      ).toBe(false);
    }
  });

  it('accepts https to the tenant canonical host', () => {
    expect(
      isTrustedRevalidateBase('https://shop.example.com', {
        internalUrlConfigured: false,
        canonicalHost: 'shop.example.com',
      }),
    ).toBe(true);
  });

  it('rejects embedded credentials and plaintext public hosts', () => {
    expect(
      isTrustedRevalidateBase('https://user:pass@shop.example.com', {
        internalUrlConfigured: false,
        canonicalHost: 'shop.example.com',
      }),
    ).toBe(false);
    expect(
      isTrustedRevalidateBase('http://shop.example.com', {
        internalUrlConfigured: false,
        canonicalHost: 'shop.example.com',
      }),
    ).toBe(false);
  });
});
