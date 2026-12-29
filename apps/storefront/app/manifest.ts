import type { MetadataRoute } from 'next'
import { getStorefrontConfigServer } from '@/lib/api/storefront-config-server'
import { brandColorVars, resolveLiveTemplate } from '@/lib/design-templates/resolve'

// Per-host manifest: the same path returns a different tenant's branding.
export const dynamic = 'force-dynamic'

// The storefront PWA stays for every tenant (Boss 2026-12-04). The old
// `mobile_distribution` plan gate is gone with the Capacitor
// distribution (migration 20261204030000_drop_mobile_distribution) and
// could never be true again — the installable web app is not gated on
// any mobile-distribution feature.
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  try {
    const config = await getStorefrontConfigServer()

    let faviconUrl = config.branding?.storefrontFavicon || '/favicon.svg'
    // Same per-website colour precedence as the root layout:
    // backend-defaulted Classic blue must not leak into a
    // non-Classic website's PWA theme colour.
    const primaryColor = brandColorVars(
      resolveLiveTemplate(config.themeDocument, null),
      config.themeDocument,
      config.branding,
    )['--color-brand-blue']
    const faviconPngUrl = faviconUrl.replace(/\.svg$/, '.png')
    return {
      name: config.store.name || 'EcoMate',
      short_name: config.store.name || 'EcoMate',
      description: config.seo.description || '',
      start_url: '/',
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: primaryColor,
      icons: [
        { src: faviconUrl, sizes: 'any', type: 'image/svg+xml' },
        { src: faviconPngUrl, sizes: '192x192', type: 'image/png' },
        { src: faviconPngUrl, sizes: '512x512', type: 'image/png' },
        { src: faviconPngUrl, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }
  } catch {
    return {
      name: 'EcoMate',
      short_name: 'EcoMate',
      description: '',
      start_url: '/',
      display: 'browser',
      background_color: '#ffffff',
      theme_color: '#1446CB',
    }
  }
}
