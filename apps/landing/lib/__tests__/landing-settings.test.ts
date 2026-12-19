import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LANDING_SETTINGS,
  fetchLandingSettings,
  validatedTenantDomain,
} from '../landing-settings';

describe('fetchLandingSettings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the managed settings on success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          defaultLocale: 'bn',
          seoIndexingEnabled: false,
          landingUrl: 'https://shop.example.net',
          tenantDomain: 'tenants.example',
        }),
      }),
    );
    await expect(fetchLandingSettings()).resolves.toEqual({
      defaultLocale: 'bn',
      seoIndexingEnabled: false,
      landingUrl: 'https://shop.example.net',
      tenantDomain: 'tenants.example',
    });
  });

  it('falls back to env-derived domains when the API predates the fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          defaultLocale: 'en',
          seoIndexingEnabled: true,
        }),
      }),
    );
    await expect(fetchLandingSettings()).resolves.toEqual({
      defaultLocale: 'en',
      seoIndexingEnabled: true,
      landingUrl: 'https://www.ecomate.bd',
      tenantDomain: 'faah.net',
    });
  });

  it('defaults to English + indexing OFF (fail-closed) when the API is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(fetchLandingSettings()).resolves.toEqual(
      DEFAULT_LANDING_SETTINGS,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }),
    );
    await expect(fetchLandingSettings()).resolves.toEqual(
      DEFAULT_LANDING_SETTINGS,
    );
  });

  it('sanitises malformed values instead of crashing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          defaultLocale: 'fr',
          seoIndexingEnabled: 'yes',
          landingUrl: 'ftp://files.example',
          tenantDomain: 'not a domain',
        }),
      }),
    );
    await expect(fetchLandingSettings()).resolves.toEqual(
      DEFAULT_LANDING_SETTINGS,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => 'nope',
      }),
    );
    await expect(fetchLandingSettings()).resolves.toEqual(
      DEFAULT_LANDING_SETTINGS,
    );
  });
});

describe('SEO_INDEXING_ENABLED env override', () => {
  afterEach(() => {
    delete process.env.SEO_INDEXING_ENABLED;
    vi.unstubAllGlobals();
  });

  it('env false wins over an API true, and over an unreachable API', async () => {
    process.env.SEO_INDEXING_ENABLED = 'false';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ defaultLocale: 'en', seoIndexingEnabled: true }),
    }));
    await expect(fetchLandingSettings()).resolves.toMatchObject({
      seoIndexingEnabled: false,
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(fetchLandingSettings()).resolves.toMatchObject({
      seoIndexingEnabled: false,
    });
  });

  it('missing flag in the API payload is OFF, env true is explicit ON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ defaultLocale: 'en' }),
    }));
    await expect(fetchLandingSettings()).resolves.toMatchObject({
      seoIndexingEnabled: false,
    });
    process.env.SEO_INDEXING_ENABLED = 'true';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(fetchLandingSettings()).resolves.toMatchObject({
      seoIndexingEnabled: true,
    });
  });
});

describe('validatedTenantDomain (fallback host validation)', () => {
  it('accepts a bare public hostname, lowercased', () => {
    expect(validatedTenantDomain(' Tenants.Example.COM ')).toBe(
      'tenants.example.com',
    );
  });

  it('rejects schemes, paths, ports, credentials, and local hosts', () => {
    for (const bad of [
      'https://evil.example.com',
      'evil.example.com/path',
      'evil.example.com:8080',
      'user@evil.example.com',
      'localhost',
      'foo.localhost',
      'foo.local',
      'foo.internal',
      'not a domain',
      '',
      null,
      undefined,
    ]) {
      expect(validatedTenantDomain(bad)).toBeNull();
    }
  });
});
