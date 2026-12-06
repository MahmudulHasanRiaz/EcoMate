import {
  buildAdminPwaManifest,
  buildPosPwaManifest,
  buildStorefrontPwaManifest,
} from './admin-pwa';

describe('PWA manifests coexist with separate identities', () => {
  const branding = { storeName: 'Features Test Store' };

  it('POS has its own id/scope/start_url and tenant name', () => {
    const pos = buildPosPwaManifest(branding);
    expect(pos.id).toBe('/pos/');
    expect(pos.scope).toBe('/pos/');
    expect(pos.start_url).toBe('/pos/?source=pwa');
    expect(pos.display).toBe('standalone');
    expect(pos.name).toBe('Features Test Store POS');
    expect(pos.short_name).toBe('Features POS');
    expect(pos.icons[0].src).toContain('/pos/pwa-icon-192.png');
  });

  it('POS falls back to EcoMate identity without branding', () => {
    const pos = buildPosPwaManifest({});
    expect(pos.name).toBe('EcoMate POS');
    expect(pos.theme_color).toBe('#1446CB');
  });

  it('admin/storefront scopes stay distinct from POS', () => {
    expect(buildAdminPwaManifest(branding).scope).toBe('/admin/');
    expect(buildStorefrontPwaManifest(branding).scope).toBe('/');
  });
});
