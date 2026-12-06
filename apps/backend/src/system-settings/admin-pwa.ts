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
export type PwaIconVariant = 'admin' | 'storefront';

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
        'pwa-icon-v2',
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

function fallbackSvg(
  branding: AdminPwaBranding,
  size: number,
  variant: PwaIconVariant,
): Buffer {
  const primary = color(branding.primary, '#1446CB');
  // Font-free vector glyphs: the production container has no dependable
  // Arial/sans font, so SVG <text> initials rendered as tofu boxes.
  const glyph =
    variant === 'admin'
      ? `<rect x="104" y="104" width="304" height="304" rx="42" fill="#ffffff"/>` +
        `<g stroke="${primary}" stroke-width="30" stroke-linecap="round">` +
        `<path d="M164 196h184M164 256h184M164 316h184"/></g>` +
        `<g fill="${primary}" stroke="#ffffff" stroke-width="12">` +
        `<circle cx="216" cy="196" r="30"/><circle cx="306" cy="256" r="30"/>` +
        `<circle cx="196" cy="316" r="30"/></g>`
      : `<g fill="#ffffff">` +
        `<path d="M116 196l28-72h224l28 72c0 34-27 58-58 58-24 0-44-13-54-34-10 21-30 34-54 34s-44-13-54-34c-10 21-30 34-54 34-31 0-58-24-58-58z"/>` +
        `<path d="M144 282h224v118H144z" opacity="0.92"/>` +
        `<rect x="226" y="318" width="60" height="82" rx="6" fill="${primary}"/></g>`;
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">` +
      `<rect width="512" height="512" fill="${primary}"/>${glyph}</svg>`,
  );
}

function adminBadgeSvg(
  branding: AdminPwaBranding,
  size: number,
  maskable: boolean,
): Buffer {
  const primary = color(branding.primary, '#1446CB');
  const center = maskable ? 368 : 400;
  const radius = maskable ? 56 : 68;
  const line = Math.round(radius * 0.72);
  const knob = Math.round(radius * 0.24);
  const rows = [-0.34, 0, 0.34]
    .map((offset, index) => {
      const y = center + Math.round(radius * offset);
      const knobX = center + Math.round(radius * [-0.28, 0.3, -0.42][index]);
      return (
        `<path d="M${center - line} ${y}h${line * 2}" stroke="#ffffff" ` +
        `stroke-width="${Math.max(6, Math.round(radius * 0.16))}" stroke-linecap="round"/>` +
        `<circle cx="${knobX}" cy="${y}" r="${knob}" fill="#ffffff"/>`
      );
    })
    .join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">` +
      `<circle cx="${center}" cy="${center}" r="${radius}" fill="${primary}" ` +
      `stroke="#ffffff" stroke-width="${Math.max(8, Math.round(radius * 0.18))}"/>${rows}</svg>`,
  );
}

/**
 * Render a square PNG. Tenant source bytes are supplied by the caller only
 * after storage-ownership checks; arbitrary external URLs are never fetched
 * here. Invalid/oversized sources fall back to a font-free branded glyph.
 * Admin icons carry a sliders badge so they differ from storefront icons
 * even when both use the same tenant logo.
 */
export async function renderAdminPwaIcon(
  branding: AdminPwaBranding,
  kind: AdminPwaIconKind,
  source?: Buffer | null,
  variant: PwaIconVariant = 'admin',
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
        .composite([
          { input: logo, gravity: 'center' },
          ...(variant === 'admin'
            ? [{ input: adminBadgeSvg(branding, size, kind === 'maskable-512') }]
            : []),
        ])
        .png()
        .toBuffer();
    } catch {
      // Fall through to the deterministic branded fallback.
    }
  }

  return sharp(fallbackSvg(branding, size, variant), { density: 300 })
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
