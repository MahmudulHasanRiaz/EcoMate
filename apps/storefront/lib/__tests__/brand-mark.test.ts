import { describe, it, expect } from 'vitest';
import {
  resolveBrandMark,
  brandMarkInputFromBranding,
  normalizeBrandDisplay,
} from '../brand-mark';

// Same rules as the tenant admin login's resolveBrandMark
// (apps/admin/src/features/auth/branding.ts): tenant logo when one is
// set up, else the EcoMate mark — never the bare name alone when the
// tenant has no logo at all, never a broken image.
describe('resolveBrandMark', () => {
  it("'logo' mode with a store logo renders the logo", () => {
    expect(
      resolveBrandMark({
        display: 'logo',
        storeLogo: 'https://cdn.example/logo.png',
        name: 'Test Store',
      }),
    ).toEqual({
      kind: 'logo',
      src: 'https://cdn.example/logo.png',
      name: 'Test Store',
    });
  });

  it("'logo' mode with no logo renders the EcoMate mark alone", () => {
    expect(
      resolveBrandMark({ display: 'logo', name: 'Test Store' }),
    ).toEqual({ kind: 'ecomate', src: '', name: '' });
  });

  it("'logo' mode with no logo and no name is generic", () => {
    expect(resolveBrandMark({ display: 'logo' })).toEqual({
      kind: 'generic',
      src: '',
      name: '',
    });
  });

  it("'name+logo' mode with a favicon renders favicon + name", () => {
    expect(
      resolveBrandMark({
        display: 'name+logo',
        storefrontFavicon: 'https://cdn.example/favicon.png',
        name: 'Test Store',
      }),
    ).toEqual({
      kind: 'favicon',
      src: 'https://cdn.example/favicon.png',
      name: 'Test Store',
    });
  });

  it("'name+logo' mode with no favicon renders the EcoMate mark + name", () => {
    expect(
      resolveBrandMark({ display: 'name+logo', name: 'Test Store' }),
    ).toEqual({ kind: 'ecomate', src: '', name: 'Test Store' });
  });

  it("'name' mode with a brand image set keeps the bare name", () => {
    expect(
      resolveBrandMark({
        display: 'name',
        storeLogo: 'https://cdn.example/logo.png',
        name: 'Test Store',
      }),
    ).toEqual({ kind: 'name', src: '', name: 'Test Store' });
  });

  it("'name' mode with NO brand image renders the EcoMate mark + name", () => {
    expect(resolveBrandMark({ display: 'name', name: 'Test Store' })).toEqual(
      { kind: 'ecomate', src: '', name: 'Test Store' },
    );
  });

  it('no name at all is generic', () => {
    expect(resolveBrandMark({})).toEqual({
      kind: 'generic',
      src: '',
      name: '',
    });
  });

  it('unknown display values fall back to name rules', () => {
    expect(
      resolveBrandMark({ display: 'banner', name: 'Test Store' }),
    ).toEqual({ kind: 'ecomate', src: '', name: 'Test Store' });
  });

  it('blank / non-string fields count as unset', () => {
    expect(
      resolveBrandMark({
        display: 'logo',
        storeLogo: '   ',
        storefrontFavicon: 42,
        name: 'Test Store',
      }),
    ).toEqual({ kind: 'ecomate', src: '', name: '' });
  });
});

describe('normalizeBrandDisplay', () => {
  it("keeps 'logo' and 'name+logo', defaults anything else to 'name'", () => {
    expect(normalizeBrandDisplay('logo')).toBe('logo');
    expect(normalizeBrandDisplay('name+logo')).toBe('name+logo');
    expect(normalizeBrandDisplay('name')).toBe('name');
    expect(normalizeBrandDisplay('banner')).toBe('name');
    expect(normalizeBrandDisplay(undefined)).toBe('name');
  });
});

describe('brandMarkInputFromBranding', () => {
  it('picks the brand fields out of a branding response', () => {
    expect(
      brandMarkInputFromBranding({
        storeName: 'Test Store',
        storeLogo: 'https://cdn.example/logo.png',
        storefrontFavicon: '',
        display: 'logo',
        socialProviders: ['google'],
      }),
    ).toEqual({
      display: 'logo',
      storeLogo: 'https://cdn.example/logo.png',
      storefrontFavicon: '',
      name: 'Test Store',
    });
  });

  it('returns null for non-object payloads', () => {
    expect(brandMarkInputFromBranding(null)).toBeNull();
    expect(brandMarkInputFromBranding('nope')).toBeNull();
    expect(brandMarkInputFromBranding(undefined)).toBeNull();
  });
});
