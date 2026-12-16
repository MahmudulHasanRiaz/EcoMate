import {
  buildAdminPwaManifest,
  buildInboxPwaManifest,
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

  it('Inbox is a separate app inside the admin base, reusing admin icons', () => {
    const inbox = buildInboxPwaManifest(branding);
    expect(inbox.id).toBe('/admin/inbox');
    expect(inbox.id).not.toBe(buildAdminPwaManifest(branding).id);
    expect(inbox.scope).toBe('/admin/inbox');
    expect(inbox.start_url).toBe('/admin/inbox?source=pwa');
    expect(inbox.display).toBe('standalone');
    expect(inbox.name).toBe('Features Test Store Inbox');
    expect(inbox.short_name).toBe('Features Inbox');
    expect(inbox.icons[0].src).toContain('/admin/pwa-icon-192.png');
    expect(inbox.icons[2].purpose).toBe('maskable');
  });

  it('Inbox falls back to EcoMate identity without branding', () => {
    const inbox = buildInboxPwaManifest({});
    expect(inbox.name).toBe('EcoMate Inbox');
    expect(inbox.short_name).toBe('EcoMate Inbox');
    expect(inbox.theme_color).toBe('#1446CB');
  });
});
