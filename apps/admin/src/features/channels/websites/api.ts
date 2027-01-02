import { apiClient } from '@/lib/api-client'

/**
 * Multiple EcoMate Website — Phase 3 (settings reorganize).
 * Internal API names stay `website`/`storefront` in code; every
 * user-visible label is "EcoMate Website" (Boss, 2026-12-27).
 *
 * Classification mirrors the Rust allowlist registry
 * (rust/crates/ecomate-domain/src/settings/registry.rs, Phase 1):
 * A = General only (32 + orphans), B = website only (85),
 * C = General default + website override (32). Orphan tracking
 * keys are B, webhook/cache/inventory keys are A.
 */

export type WebsiteStatus = 'ACTIVE' | 'DISABLED' | 'DELETED' | 'PENDING_PAYMENT'

export interface EcoMateWebsite {
  id: string
  slug: string
  name: string | null
  status: WebsiteStatus
  isDefault: boolean
  templateId: string
  templateVersion: string | null
  sortOrder: number
  /** Primary custom domain, else configured-primary subdomain fallback. */
  domain: string | null
  domains: {
    host: string
    role: string | null
    status: string
    /** SUBDOMAIN | CUSTOM; absent on older API payloads. */
    type?: string | null
    /** ACTIVE | PENDING | FAILED | null (subdomain: null). */
    tlsStatus?: string | null
  }[]
}

const isSubdomain = (d: EcoMateWebsite['domains'][number]) =>
  d.type === 'SUBDOMAIN' || d.role === 'SUBDOMAIN_FALLBACK'

/** The always-serving platform subdomain host, if any. Legacy
 *  rows may carry role PRIMARY/ALIAS — type decides. */
export function subdomainHost(w: EcoMateWebsite): string | null {
  return w.domains.find(isSubdomain)?.host ?? null
}

/** Custom domain attached but not yet serving (unverified or
 *  TLS still issuing): shown as pending, never a Visit target. */
export function pendingCustomDomain(w: EcoMateWebsite): string | null {
  const d = w.domains.find((x) => !isSubdomain(x) && x.role === 'PRIMARY'
    && !((x.status === 'VERIFIED' || x.status === 'ACTIVE')
      && (x.tlsStatus == null || x.tlsStatus === 'ACTIVE')))
  return d?.host ?? null
}

/**
 * Host the Visit button may open — only a host that actually
 * serves this website over HTTPS:
 * - staging admin (a `staging` hostname label): the staging
 *   subdomain; a custom domain there points at production / has
 *   no staging cert, so Visit must not use it.
 * - otherwise a verified custom PRIMARY with active TLS wins;
 *   unverified or TLS-pending custom falls back to the
 *   subdomain; nothing serving = null (no Visit button).
 */
export function visitHost(
  w: EcoMateWebsite,
  adminHostname: string,
): string | null {
  const sub = subdomainHost(w)
  if (adminHostname.toLowerCase().split('.').includes('staging')) return sub
  const custom = w.domains.find((d) => !isSubdomain(d) && d.role === 'PRIMARY'
    && (d.status === 'VERIFIED' || d.status === 'ACTIVE')
    && (d.tlsStatus == null || d.tlsStatus === 'ACTIVE'))
  return custom?.host ?? sub
}

/** EcoMate Website counts for channel headers/overview: the
 *  native websites are part of the Website channel — counts
 *  that exclude them read 0 for a native-only tenant and
 *  undercount every extra website. */
export function countWebsites(websites: EcoMateWebsite[] | undefined) {
  const live = (websites ?? []).filter((w) => w.status !== 'DELETED')
  return {
    total: live.length,
    active: live.filter((w) => w.status === 'ACTIVE').length,
    pending: live.filter((w) => w.status === 'PENDING_PAYMENT').length,
    other: live.filter(
      (w) => w.status !== 'ACTIVE' && w.status !== 'PENDING_PAYMENT').length,
  }
}

export interface WebsiteSettings {
  websiteId: string
  /** B-class values owned by this website + C-class overrides. */
  website: Record<string, string>
  /** General rows: C-class defaults (+ B dual-read during soak). */
  general: Record<string, string>
}

/** Phase 5 lifecycle entitlement (platform-reconciled). */
export interface WebsiteEntitlement {
  enabled: boolean
  /** Configured-primary base for the subdomain preview. */
  primaryDomain?: string | null
  /** Tenant slug: secondary websites are {tenantSlug}-{slug}. */
  tenantSlug?: string | null
  hasWebsite?: boolean
  trial?: boolean
  paymentPending?: boolean
  allowedActive?: number
  activeCount?: number
  liveCount?: number
  sanityCap?: number
  choiceRequired?: boolean
  graceEndsAt?: string | null
  billing?: {
    quantity: number
    chargeEnabled: boolean
    priceConfigured: boolean
    synced: boolean
    price: string | null
    currency: string | null
  }
}

/** Owner/Admin only (superadmin = Owner). Staff never see
 *  lifecycle controls; the API enforces the same rule. */
export function canManageWebsites(role: string | null | undefined): boolean {
  // Owner is stored as `superadmin` in role values, but some
  // surfaces surface the `owner` alias (see lib/mfa-policy) —
  // both must see lifecycle controls; API re-checks anyway.
  const r = role?.trim().toLowerCase()
  return r === 'superadmin' || r === 'owner' || r === 'admin'
}

/**
 * Platform subdomain host for a website (mirrors the Rust
 * platform_subdomain_label scheme): the default website keeps
 * its slug label; a secondary website is tenant-prefixed in
 * ONE label under the configured primary base
 * (demo + food -> demo-food.<primary>). A nested host
 * (food.demo.<primary>) is never generated. Null when the
 * combined label cannot be a DNS label.
 */
export function websiteSubdomainHost(
  tenantSlug: string | null | undefined,
  websiteSlug: string,
  primaryDomain: string | null | undefined,
  isDefault = false,
): string | null {
  const tenant = tenantSlug?.trim().toLowerCase() ?? ''
  const slug = websiteSlug.trim().toLowerCase()
  const primary = primaryDomain?.trim().toLowerCase() ?? ''
  if (!slug || !primary) return null
  const label = isDefault || !tenant
    ? slug
    : slug.startsWith(`${tenant}-`) && slug.length > tenant.length + 1
      ? slug
      : `${tenant}-${slug}`
  if (label.length > 63 || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(label)) {
    return null
  }
  return `${label}.${primary}`
}

export type BuilderPanelState = 'loading' | 'error' | 'disabled' | 'ready'

/**
 * Builder visibility from the theme API gate. The Edit with
 * Builder entry must never open a blank panel: a confirmed
 * disabled gate hides the entry entirely (config truth, never
 * locked), while loading/error stay visible with a retry.
 */
export function builderPanelState(state: {
  isLoading: boolean
  isError: boolean
  data?: { enabled: boolean } | undefined
}): BuilderPanelState {
  if (state.isLoading) return 'loading'
  if (state.isError) return 'error'
  return state.data?.enabled ? 'ready' : 'disabled'
}

/** DNS-label slug suggestion from a website name. */
export function slugifyWebsiteName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-').slice(0, 63)
    .replace(/-+$/g, '')
}

export const websitesApi = {
  list: () => apiClient.get<EcoMateWebsite[]>('/websites').then((r) => r.data),
  settings: (websiteId: string) =>
    apiClient.get<WebsiteSettings>(`/websites/${websiteId}/settings`).then((r) => r.data),
  set: (websiteId: string, key: string, value: string) =>
    apiClient.put(`/websites/${websiteId}/settings/${key}`, { value }),
  /** Clearing an override deletes the website row: value falls back to General. */
  clear: (websiteId: string, key: string) =>
    apiClient.delete(`/websites/${websiteId}/settings/${key}`),
  entitlement: () =>
    apiClient.get<WebsiteEntitlement>('/websites/entitlement').then((r) => r.data),
  create: (name: string, slug: string) =>
    apiClient.post('/websites', { name, slug }).then((r) => r.data),
  disable: (websiteId: string) =>
    apiClient.post(`/websites/${websiteId}/disable`).then((r) => r.data),
  enable: (websiteId: string) =>
    apiClient.post(`/websites/${websiteId}/enable`).then((r) => r.data),
  makeDefault: (websiteId: string) =>
    apiClient.post(`/websites/${websiteId}/default`).then((r) => r.data),
  /** Delete request: confirmed soft-delete, order history kept. */
  remove: (websiteId: string, confirmSlug: string) =>
    apiClient.delete(`/websites/${websiteId}`, { data: { confirmSlug } })
      .then((r) => r.data),
  chooseSurvivors: (websiteIds: string[]) =>
    apiClient.post('/websites/choose-survivors', { websiteIds }).then((r) => r.data),
}

export interface ThemeState {
  enabled: boolean
  draft?: any
  published?: any
  revisions?: { revision: number; publishedAt?: string; publishedBy?: string; templateId?: string }[]
}

/** Builder S3/S4: draft/preview/publish/rollback (dark-gated
 *  server-side; enabled=false hides the editor entirely). */
export const themeApi = {
  get: (websiteId: string) =>
    apiClient.get<ThemeState>(`/websites/${websiteId}/theme`).then((r) => r.data),
  saveDraft: (websiteId: string, document: unknown, baseRevision: number) =>
    apiClient.put(`/websites/${websiteId}/theme/draft`, { document, baseRevision })
      .then((r) => r.data as { ok: boolean; revision: number }),
  publish: (websiteId: string, baseRevision: number) =>
    apiClient.post(`/websites/${websiteId}/theme/publish`, { baseRevision }).then((r) => r.data),
  discard: (websiteId: string) =>
    apiClient.post(`/websites/${websiteId}/theme/discard`, {}).then((r) => r.data),
  rollback: (websiteId: string, revision: number) =>
    apiClient.post(`/websites/${websiteId}/theme/rollback`, { revision }).then((r) => r.data),
  previewToken: (websiteId: string) =>
    apiClient.get<{ token: string; expiresAt: number }>(
      `/websites/${websiteId}/theme/preview-token`).then((r) => r.data),
  /** Website theme library (T3/S6): published theme releases
   *  only; enabled=false hides the library entirely. Route
   *  and templateId stay the backend contract names. */
  themes: (websiteId: string) =>
    apiClient.get<import('./theme-library-logic').ThemeLibraryState>(
      `/websites/${websiteId}/templates`).then((r) => r.data),
  /** Signed candidate preview; mandatory before apply. */
  themePreview: (websiteId: string, templateId: string, version: string) =>
    apiClient.post(`/websites/${websiteId}/theme/template-preview`,
      { templateId, version })
      .then((r) => r.data as { token: string; expiresAt: number; baseRevision: number }),
  /** Apply to the DRAFT only — never direct publish. */
  applyTheme: (websiteId: string, body: {
    templateId: string; version: string; previewToken: string; confirm: boolean
  }) =>
    apiClient.post(`/websites/${websiteId}/theme/apply-template`, body)
      .then((r) => r.data as { ok: boolean; appliedTo: 'draft'; revision: number }),
}

export type SettingClass = 'A' | 'B' | 'C'

/** C-class: General default + per-website override (28 kv keys). */
export const OVERRIDE_KEYS = [
  'blocked_phone_message', 'checkout_coupon_default_expanded', 'checkout_district_enabled', 'checkout_district_required',
  'checkout_email_enabled', 'checkout_email_required', 'checkout_notes_default_expanded', 'checkout_thana_enabled',
  'checkout_thana_required', 'default_locale', 'delivery_charge', 'delivery_info_enabled',
  'delivery_info_rows', 'delivery_info_title', 'district_charges', 'free_delivery_min',
  'maintenance_mode', 'order_call_number', 'order_whatsapp', 'shipping_mode',
  'social_facebook', 'social_instagram', 'social_messenger_username', 'social_whatsapp',
  'social_youtube', 'store_address', 'store_email', 'store_phone',
] as const

export interface WebsiteSection {
  id: string
  title: string
  /** Entitlement micro; section hidden entirely when not held. */
  feature?: string
  anyFeatures?: string[]
  keys: string[]
}

/** B-class sections rendered per website. Structured B patterns
 *  (domains, CMS pages) keep their own editors, linked from here. */
export const WEBSITE_SECTIONS: WebsiteSection[] = [
  {
    id: 'branding', title: 'Branding',
    keys: ['store_name', 'store_tagline', 'store_logo', 'storefront_favicon',
      'storefront_og_image', 'brand_primary', 'brand_primary_dark', 'brand_accent',
      'brand_text', 'brand_bg', 'brand_success', 'brand_danger', 'brand_border'],
  },
  {
    id: 'homepage', title: 'Homepage & Menu',
    keys: ['homepage_sections', 'hero_slides', 'hero_secondary_banner',
      'hero_secondary_banner_alt', 'menu_config', 'footer_description', 'footer_copyright'],
  },
  {
    id: 'seo', title: 'SEO & Domain',
    keys: ['seo_title', 'seo_description', 'seo_keywords', 'canonical_domain',
      'search_engine_indexing', 'storefront_url'],
  },
  {
    id: 'catalog', title: 'Catalog',
    keys: ['catalogImageRatio', 'hide_oos_products', 'default_variant_selected',
      'show_reviews', 'size_chart_enabled', 'store_systems'],
  },
  {
    id: 'pages', title: 'Pages & Policies',
    keys: ['thanks_page_title', 'thanks_page_subtitle', 'thanks_page_description',
      'about_us_text', 'payment_info', 'shipping_info', 'faq_items', 'hours_label',
      'hours_details', 'company_name', 'company_registration', 'company_certifications',
      'company_team_size', 'company_ceo_name', 'play_store_url', 'app_store_url'],
  },
  {
    id: 'tracking', title: 'Tracking',
    anyFeatures: ['integration_meta', 'integration_tiktok', 'integration_ga4',
      'integration_google_ads', 'integration_clarity', 'admin_tracking'],
    keys: ['tracking_meta_enabled', 'tracking_meta_pixel_id', 'tracking_meta_destinations',
      'tracking_tiktok_enabled', 'tracking_tiktok_pixel_code', 'tracking_ga4_enabled',
      'tracking_ga4_measurement_id', 'tracking_clarity_enabled', 'tracking_clarity_project_id',
      'tracking_google_tag_manager_id', 'tracking_consent_required'],
  },
]

export const OVERRIDE_SECTION: WebsiteSection = {
  id: 'override', title: 'Contact, Checkout & Delivery', keys: [...OVERRIDE_KEYS],
}

/** Legacy website theme name list; the theme library reads
 *  published theme releases from the API (theme-library.tsx).
 *  Website themes only — landing templates (Gur) never here. */
export const THEMES = [
  { id: 'classic', name: 'Classic' },
  { id: 'essential', name: 'Essential' },
  { id: 'food', name: 'Food Lover' },
] as const

/** Effective value + where it came from. B: website, else General
 *  (dual-read soak). C: website override, else General default. */
export function resolveWebsiteSetting(
  key: string,
  data: WebsiteSettings,
): { value: string; source: 'website' | 'general' | 'none' } {
  if (key in data.website) return { value: data.website[key], source: 'website' }
  if (key in data.general) return { value: data.general[key], source: 'general' }
  return { value: '', source: 'none' }
}

export function isOverridden(key: string, data: WebsiteSettings): boolean {
  return key in data.website
}

/** Enabling an override copies the General default into a website
 *  row — but an EMPTY default must never be written: delivery keys
 *  (delivery_charge / district_charges / shipping_mode /
 *  free_delivery_min) reject empty values server-side, so clicking
 *  Override on an unset default dead-ended with a validation toast
 *  and the field stayed read-only. Empty default = arm local
 *  editing instead; the row is written only when the merchant
 *  types a real value and saves. */
export function shouldArmOverride(resolvedValue: string): boolean {
  return resolvedValue.trim() === ''
}

const LABELS: Record<string, string> = {
  store_name: 'Website name', store_tagline: 'Tagline', store_logo: 'Logo',
  storefront_favicon: 'Favicon', storefront_og_image: 'Share image',
  brand_primary: 'Primary colour', brand_primary_dark: 'Primary dark',
  brand_accent: 'Accent colour', brand_text: 'Text colour', brand_bg: 'Background',
  brand_success: 'Success colour', brand_danger: 'Danger colour', brand_border: 'Border colour',
  homepage_sections: 'Homepage sections', hero_slides: 'Hero slides',
  hero_secondary_banner: 'Secondary banner', hero_secondary_banner_alt: 'Secondary banner text',
  menu_config: 'Menu & footer', footer_description: 'Footer text', footer_copyright: 'Copyright',
  seo_title: 'SEO title', seo_description: 'SEO description', seo_keywords: 'SEO keywords',
  canonical_domain: 'Main domain', search_engine_indexing: 'Search engine indexing',
  storefront_url: 'Website URL', catalogImageRatio: 'Product image ratio',
  hide_oos_products: 'Hide out-of-stock', default_variant_selected: 'Pre-select variant',
  show_reviews: 'Show reviews', size_chart_enabled: 'Size chart', store_systems: 'Store systems',
  default_locale: 'Language', maintenance_mode: 'Maintenance mode',
  store_email: 'Email', store_phone: 'Phone', store_address: 'Address',
  delivery_charge: 'Delivery charge', free_delivery_min: 'Free delivery from',
  shipping_mode: 'Shipping mode', maintenance: 'Maintenance',
}

export function settingLabel(key: string): string {
  if (LABELS[key]) return LABELS[key]
  const words = key.replace(/^(tracking|social|checkout|thanks_page|company)_/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').split('_').filter(Boolean)
  const label = words.join(' ')
  return label.charAt(0).toUpperCase() + label.slice(1)
}

export const MEDIA_KEYS = new Set(['store_logo', 'storefront_favicon', 'storefront_og_image',
  'hero_secondary_banner'])
export const COLOR_KEYS = new Set(WEBSITE_SECTIONS[0].keys.filter((k) => k.startsWith('brand_')))
/** Effective colour when a brand_* key is unset — mirrors the General
 *  branding defaults (settings/branding/branding-settings.tsx). The
 *  swatch shows this; the stored value stays empty until the user
 *  actually picks a colour (never one fake blue for every box). */
export const COLOR_DEFAULTS: Record<string, string> = {
  brand_primary: '#1446cb', brand_primary_dark: '#0f3497',
  brand_accent: '#e77250', brand_text: '#0a0a0a', brand_bg: '#ffffff',
  brand_success: '#22c55e', brand_danger: '#ef4444', brand_border: '#e5e7eb',
}
export function effectiveColor(key: string, value: string): string {
  return /^#[0-9a-f]{6}$/i.test(value) ? value : (COLOR_DEFAULTS[key] ?? '#1446cb')
}
/** Human summary of a structured (JSON) setting — raw `[]`/`{}` is
 *  never shown to operators. Returns null for unparseable text. */
export function jsonSettingSummary(value: string): string | null {
  const text = value.trim()
  if (!text) return 'Not set'
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed))
      return parsed.length === 0 ? 'Not set' : `${parsed.length} item${parsed.length === 1 ? '' : 's'}`
    if (parsed && typeof parsed === 'object') {
      const n = Object.keys(parsed).length
      return n === 0 ? 'Not set' : `${n} setting${n === 1 ? '' : 's'}`
    }
    return 'Set'
  } catch {
    return null
  }
}
export function isValidJsonSetting(value: string): boolean {
  const text = value.trim()
  if (!text) return true
  try { JSON.parse(text); return true } catch { return false }
}
export const JSON_KEYS = new Set(['homepage_sections', 'hero_slides', 'menu_config',
  'faq_items', 'hours_details', 'store_systems', 'delivery_info_rows', 'district_charges',
  'tracking_meta_destinations', 'catalogImageRatio'])
export const LONG_KEYS = new Set(['seo_description', 'footer_description', 'about_us_text',
  'payment_info', 'shipping_info', 'thanks_page_description', 'blocked_phone_message',
  'store_address', 'company_certifications'])
export function isBooleanKey(key: string): boolean {
  return key.endsWith('_enabled') || key.endsWith('_required') ||
    ['hide_oos_products', 'default_variant_selected', 'show_reviews', 'size_chart_enabled',
     'search_engine_indexing', 'maintenance_mode', 'tracking_consent_required'].includes(key)
}
