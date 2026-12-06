import { createHash } from 'node:crypto';

export interface AdminPwaBranding {
  storeName?: string;
  adminTitle?: string;
  adminFavicon?: string;
  storefrontFavicon?: string;
  storeLogo?: string;
  primary?: string;
  background?: string;
}

export type AdminPwaIconKind = '192' | '512' | 'maskable-512' | 'apple-180';

const HEX = /^#[0-9a-f]{6}$/i;

function color(value: string | undefined, fallback: string): string {
  return value && HEX.test(value.trim()) ? value.trim() : fallback;
}

function cleanName(value: string | undefined): string {
  return (value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function adminPwaNames(branding: AdminPwaBranding): {
  name: string;
  shortName: string;
} {
  const store = cleanName(branding.storeName);
  const title = cleanName(branding.adminTitle);
  const name = title || (store ? `${store} Admin` : 'EcoMate Admin');
  const shortSource = store || name.replace(/\s+Admin$/i, '');
  const shortName =
    shortSource.length <= 12
      ? shortSource
      : shortSource.slice(0, 12).trimEnd() || 'EcoMate';
  return { name, shortName };
}

export function adminPwaVersion(branding: AdminPwaBranding): string {
  return createHash('sha256')
    .update(
      [
        branding.storeName,
        branding.adminTitle,
        branding.adminFavicon,
        branding.storefrontFavicon,
        branding.storeLogo,
        branding.primary,
        branding.background,
      ]
        .map((v) => v || '')
        .join('\0'),
    )
    .digest('hex')
    .slice(0, 12);
}

export function buildAdminPwaManifest(branding: AdminPwaBranding) {
  const { name, shortName } = adminPwaNames(branding);
  const version = adminPwaVersion(branding);
  return {
    id: '/admin/',
    name,
    short_name: shortName,
    description: `Manage ${cleanName(branding.storeName) || 'your store'}`,
    lang: 'en',
    dir: 'ltr',
    start_url: '/admin/?source=pwa',
    scope: '/admin/',
    display: 'standalone',
    orientation: 'any',
    background_color: color(branding.background, '#FFFFFF'),
    theme_color: color(branding.primary, '#1446CB'),
    categories: ['business', 'productivity'],
    icons: [
      {
        src: `/admin/pwa-icon-192.png?v=${version}`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/admin/pwa-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/admin/pwa-maskable-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}

export function adminPwaIconSize(kind: AdminPwaIconKind): number {
  return kind === '192' ? 192 : kind === 'apple-180' ? 180 : 512;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fallbackSvg(branding: AdminPwaBranding, size: number): Buffer {
  const { shortName } = adminPwaNames(branding);
  const initials = shortName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('') || 'E';
  const primary = color(branding.primary, '#1446CB');
  const fontSize = Math.round(size * (initials.length > 1 ? 0.34 : 0.46));
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
      `<rect width="${size}" height="${size}" fill="${primary}"/>` +
      `<text x="50%" y="54%" text-anchor="middle" dominant-baseline="middle" ` +
      `font-family="Arial, sans-serif" font-size="${fontSize}" font-weight="700" fill="#ffffff">` +
      `${escapeXml(initials)}</text></svg>`,
  );
}

/**
 * Render a square PNG. Tenant source bytes are supplied by the caller only
 * after storage-ownership checks; arbitrary external URLs are never fetched
 * here. Invalid/oversized sources fall back to a branded initials icon.
 */
export async function renderAdminPwaIcon(
  branding: AdminPwaBranding,
  kind: AdminPwaIconKind,
  source?: Buffer | null,
): Promise<Buffer> {
  const size = adminPwaIconSize(kind);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sharp = require('sharp');
  const background = color(branding.background, '#FFFFFF');
  const padding = kind === 'maskable-512' ? 0.2 : 0.1;
  const inner = Math.max(1, Math.round(size * (1 - padding * 2)));

  if (source?.length) {
    try {
      const logo = await sharp(source, {
        limitInputPixels: 16_777_216,
        density: 300,
      })
        .resize(inner, inner, {
          fit: 'contain',
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();
      return sharp({
        create: {
          width: size,
          height: size,
          channels: 4,
          background,
        },
      })
        .composite([{ input: logo, gravity: 'center' }])
        .png()
        .toBuffer();
    } catch {
      // Fall through to the deterministic branded fallback.
    }
  }

  return sharp(fallbackSvg(branding, size), { density: 300 })
    .resize(size, size)
    .png()
    .toBuffer();
}

export function buildStorefrontPwaManifest(branding: AdminPwaBranding) {
  const store = cleanName(branding.storeName) || 'EcoMate';
  const version = adminPwaVersion(branding);
  return {
    id: '/',
    name: store,
    short_name: store.length <= 12 ? store : store.slice(0, 12).trimEnd(),
    lang: 'en',
    dir: 'ltr',
    start_url: '/?source=pwa',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: color(branding.background, '#FFFFFF'),
    theme_color: color(branding.primary, '#1446CB'),
    icons: [
      {
        src: `/pwa-icon-192.png?v=${version}`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/pwa-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/pwa-maskable-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
