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
export type PwaIconVariant = 'admin' | 'storefront' | 'pos';

const HEX = /^#[0-9a-f]{6}$/i;

function color(value: string | undefined, fallback: string): string {
  return value && HEX.test(value.trim()) ? value.trim() : fallback;
}

function cleanName(value: string | undefined): string {
  return (value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function wholeWords(value: string, maxLength: number): string {
  const words = value.split(/\s+/).filter(Boolean);
  let result = '';
  for (const word of words) {
    const candidate = result ? `${result} ${word}` : word;
    if (candidate.length > maxLength) break;
    result = candidate;
  }
  return result;
}

function initials(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((word) => word[0]?.toUpperCase())
    .join('');
}

function shortStoreName(store: string): string {
  if (!store) return 'EcoMate';
  return wholeWords(store, 16) || initials(store) || 'EcoMate';
}

export function adminPwaNames(branding: AdminPwaBranding): {
  name: string;
  shortName: string;
} {
  const store = cleanName(branding.storeName);
  const title = cleanName(branding.adminTitle);
  const name = title || (store ? `${store} Admin` : 'EcoMate Admin');
  const base = store || name.replace(/\s+Admin$/i, '');
  // Whole words only: "Features Test Store" becomes "Features Admin",
  // never the mid-word truncation "Features Tes".
  const adminBase = wholeWords(base, 10) || initials(base);
  const shortName = adminBase ? `${adminBase} Admin` : 'EcoMate Admin';
  return { name, shortName };
}

export function adminPwaVersion(branding: AdminPwaBranding): string {
  return createHash('sha256')
    .update(
      [
        'pwa-icon-v3-ecomate-fallback',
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

// EcoMate V2 three-leaf mark (brand/04_App-Tile-and-Favicon): white leaves
// on brand blue. Boss rule: when a tenant has no favicon/logo set, every
// surface uses EcoMate's own icon — never a generic sliders/awning glyph.
const ECOMATE_LEAF_PATHS =
  '<path d="M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z"/>' +
  '<path d="M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z"/>' +
  '<path d="M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z"/>';

function fallbackSvg(size: number, maskable: boolean): Buffer {
  // Brand tile geometry is authored on a 192 grid; scale to 512 and, for
  // maskable icons, inset the mark into the safe zone.
  const inset = maskable
    ? 'translate(51.2 51.2) scale(0.8) '
    : '';
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">` +
      `<rect width="512" height="512" fill="#1446CB"/>` +
      `<g transform="${inset}scale(2.6667)"><g transform="translate(-8.45 -10.16) scale(1.0993)" fill="#FFFFFF">${ECOMATE_LEAF_PATHS}</g></g></svg>`,
  );
}

/**
 * Render a square PNG. Tenant source bytes are supplied by the caller only
 * after storage-ownership checks; arbitrary external URLs are never fetched
 * here. Invalid/oversized sources fall back to the EcoMate V2 mark.
 * Tenant logo is used clean, with no badge; admin vs storefront is
 * distinguished by manifest name/short_name/scope, not the icon.
 */
export async function renderAdminPwaIcon(
  branding: AdminPwaBranding,
  kind: AdminPwaIconKind,
  source?: Buffer | null,
  variant: PwaIconVariant = 'admin',
): Promise<Buffer> {
  void variant;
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

  return sharp(fallbackSvg(size, kind === 'maskable-512'), { density: 300 })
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
    short_name: shortStoreName(store),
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

/**
 * Unified Inbox as its own installable app, separate from the tenant
 * admin PWA. Identity is the distinct `id` + the narrower
 * `/admin/inbox` scope/start_url (the inbox workspace route under the
 * admin base); icons reuse the tenant-branded admin PWA icons, and the
 * existing `/admin/` service worker already covers this scope, so no
 * second worker is needed. Sign-in lives outside this scope
 * (`/admin/sign-in…`), so an unauthenticated launch shows the browser
 * chrome for that step and returns to standalone once inside the inbox.
 */
export function buildInboxPwaManifest(branding: AdminPwaBranding) {
  const store = cleanName(branding.storeName);
  const version = adminPwaVersion(branding);
  const base = store ? wholeWords(store, 10) || initials(store) : '';
  return {
    id: '/admin/inbox',
    name: store ? `${store} Inbox` : 'EcoMate Inbox',
    short_name: base ? `${base} Inbox` : 'EcoMate Inbox',
    description: `Unified inbox for ${store || 'your store'}`,
    lang: 'en',
    dir: 'ltr',
    start_url: '/admin/inbox?source=pwa',
    scope: '/admin/inbox',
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

export function buildPosPwaManifest(branding: AdminPwaBranding) {
  const store = cleanName(branding.storeName);
  const version = adminPwaVersion(branding);
  const base = store ? wholeWords(store, 10) || initials(store) : '';
  return {
    id: '/pos/',
    name: store ? `${store} POS` : 'EcoMate POS',
    short_name: base ? `${base} POS` : 'EcoMate POS',
    description: `Point of sale for ${store || 'your store'}`,
    lang: 'en',
    dir: 'ltr',
    start_url: '/pos/?source=pwa',
    scope: '/pos/',
    display: 'standalone',
    orientation: 'any',
    background_color: color(branding.background, '#FFFFFF'),
    theme_color: color(branding.primary, '#1446CB'),
    categories: ['business', 'productivity'],
    icons: [
      {
        src: `/pos/pwa-icon-192.png?v=${version}`,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/pos/pwa-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: `/pos/pwa-maskable-icon-512.png?v=${version}`,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
