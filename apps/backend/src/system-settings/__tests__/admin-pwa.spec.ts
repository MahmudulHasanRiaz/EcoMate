import {
  buildAdminPwaManifest,
  buildStorefrontPwaManifest,
  renderAdminPwaIcon,
} from '../admin-pwa';

describe('tenant-admin PWA manifest', () => {
  it('uses tenant identity with admin-only standalone scope', () => {
    const manifest = buildAdminPwaManifest({
      storeName: 'Panjabi Club',
      primary: '#123456',
      background: '#ffffff',
      adminFavicon: '/uploads/icon.png',
    });
    expect(manifest).toMatchObject({
      id: '/admin/',
      name: 'Panjabi Club Admin',
      short_name: 'Panjabi Admin',
      start_url: '/admin/?source=pwa',
      scope: '/admin/',
      display: 'standalone',
      theme_color: '#123456',
    });
    expect(manifest.icons.map((icon) => icon.sizes)).toEqual([
      '192x192',
      '512x512',
      '512x512',
    ]);
    expect(manifest.icons[2].purpose).toBe('maskable');
  });

  it('builds a separate root-scope storefront manifest', () => {
    expect(buildStorefrontPwaManifest({ storeName: 'Zammam' })).toMatchObject({
      id: '/',
      name: 'Zammam',
      start_url: '/?source=pwa',
      scope: '/',
      display: 'standalone',
    });
  });

  it('uses whole-word short names instead of mid-word truncation', () => {
    expect(
      buildAdminPwaManifest({ storeName: 'Features Test Store' }).short_name,
    ).toBe('Features Admin');
    expect(
      buildStorefrontPwaManifest({ storeName: 'Features Test Store' })
        .short_name,
    ).toBe('Features Test');
  });

  it('falls back safely without tenant branding', () => {
    const manifest = buildAdminPwaManifest({});
    expect(manifest.name).toBe('EcoMate Admin');
    expect(manifest.theme_color).toBe('#1446CB');
  });

  it('renders exact PNG icon sizes', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sharp = require('sharp');
    for (const [kind, size] of [
      ['192', 192],
      ['512', 512],
      ['maskable-512', 512],
      ['apple-180', 180],
    ] as const) {
      const icon = await renderAdminPwaIcon(
        { storeName: 'Test Store', primary: '#1446CB' },
        kind,
      );
      const meta = await sharp(icon).metadata();
      expect(meta.format).toBe('png');
      expect(meta.width).toBe(size);
      expect(meta.height).toBe(size);
    }
  });

  it('renders visually distinct admin and storefront icons', async () => {
    const branding = { storeName: 'Features Test Store', primary: '#1446CB' };
    const [admin, storefront] = await Promise.all([
      renderAdminPwaIcon(branding, '512', null, 'admin'),
      renderAdminPwaIcon(branding, '512', null, 'storefront'),
    ]);
    expect(admin.equals(storefront)).toBe(false);

    // Same tenant logo source: the admin sliders badge still distinguishes it.
    const [adminLogo, storefrontLogo] = await Promise.all([
      renderAdminPwaIcon(branding, '512', storefront, 'admin'),
      renderAdminPwaIcon(branding, '512', storefront, 'storefront'),
    ]);
    expect(adminLogo.equals(storefrontLogo)).toBe(false);
  });
});
