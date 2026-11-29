/**
 * Tenant branding for the public auth pages (sign-in, sign-up,
 * forgot-password, reset-password).
 *
 * The brand lives in the TENANT backend, not the platform DB: the
 * `SystemSetting` rows `store_name` / `admin_title` / `admin_favicon` /
 * `admin_tagline` / `store_logo` (Settings → Branding & Identity) are
 * served unauthenticated by `GET /system-settings/branding`
 * (`getPublicBranding`, @Public in the backend). The platform `Tenant`
 * model has no logo/favicon field, so this is the only tenant brand
 * source — nothing is invented here.
 *
 * Live fact (2026-11-27, staging): Features Test Store has
 * `storeName: "Features Test Store"` and EVERY image field empty, so
 * the EcoMate logo above the name is the real path for that tenant
 * today (login round 3 fallback — never the bare name alone). A store
 * whose brand system says `display: 'logo'` gets its store logo; one
 * that says `'name+logo'` gets its storefront favicon beside the name.
 * The display mode is the storefront's own setting (`store_systems`),
 * never a second login setting.
 */

/**
 * The tenant's brand colours (login redesign Step 1). Same keys +
 * defaults as `GET /system-settings/storefront` — one default family
 * everywhere. The admin login reads them from
 * `GET /system-settings/branding` (unauthenticated, pre-login) and
 * applies them as SCOPED CSS vars on the auth wrapper only; the global
 * `--primary` (#4f6bf2) is never touched, so the logged-in admin keeps
 * its fixed brand.
 */
export interface BrandColors {
  primary: string
  primaryDark: string
  accent: string
  text: string
  background: string
  success: string
  danger: string
  border: string
}

export const DEFAULT_BRAND_COLORS: BrandColors = {
  primary: '#0078B5',
  primaryDark: '#005A87',
  accent: '#E77250',
  text: '#0a0a0a',
  background: '#FFFFFF',
  success: '#22C55E',
  danger: '#EF4444',
  border: '#E5E7EB',
}

/** A stored colour must be a valid hex value — anything else is a fallback. */
export function isValidHexColor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value.trim())
  )
}

/** Fail-soft: a partial/invalid payload degrades per-key to the defaults. */
export function normalizeBrandColors(data: unknown): BrandColors {
  const record = (data ?? {}) as Record<string, unknown>
  const pick = (key: keyof BrandColors): string =>
    isValidHexColor(record[key]) ? (record[key] as string).trim() : DEFAULT_BRAND_COLORS[key]
  return {
    primary: pick('primary'),
    primaryDark: pick('primaryDark'),
    accent: pick('accent'),
    text: pick('text'),
    background: pick('background'),
    success: pick('success'),
    danger: pick('danger'),
    border: pick('border'),
  }
}

/**
 * Sign-in methods for the tenant admin login (login round 2). ONE
 * JSON `SystemSetting` row (`login_methods`) is the single source of
 * truth, served by `GET /system-settings/branding` as `loginMethods`
 * — the same precedent as the `store_systems` display blob. There is
 * no second settings system anywhere.
 *
 * - `password`: Email + Password sign-in.
 * - `emailOtp`: Email OTP sign-in (6-digit code, in-widget).
 * - `phoneOtp`: Phone-number OTP — NOT offered anywhere until an SMS
 *   provider exists (see normalizeLoginMethods: forced off).
 * - `default`: the method open by default on first view.
 */
export type LoginMethod = 'password' | 'emailOtp' | 'phoneOtp'

export interface LoginMethods {
  password: boolean
  emailOtp: boolean
  phoneOtp: boolean
  default: LoginMethod
}

/** Unset tenant: password + email OTP on, phone off, password default. */
export const DEFAULT_LOGIN_METHODS: LoginMethods = {
  password: true,
  emailOtp: true,
  phoneOtp: false,
  default: 'password',
}

/**
 * Fail-soft normalizer for the `loginMethods` payload — same rules
 * as the backend's `loginMethods()` in
 * `apps/backend/src/system-settings/system-settings.controller.ts`
 * (keep the two in sync):
 * - Missing / malformed / non-object → DEFAULT_LOGIN_METHODS.
 * - `phoneOtp` is on only when the tenant stored it on AND a usable
 *   SMS gateway exists (`smsAvailable`, from the branding payload's
 *   `smsAvailable` flag — the backend resolves it once per branding
 *   response). Old backends send no flag → false, the safe default.
 * - The default must name an enabled method, else the first enabled
 *   method in order password → emailOtp → phoneOtp wins.
 * - All three off → DEFAULT_LOGIN_METHODS (a tenant must never be
 *   able to lock every staff member out of the admin).
 */
export function normalizeLoginMethods(
  data: unknown,
  smsAvailable = false,
): LoginMethods {
  if (!data || typeof data !== 'object') return { ...DEFAULT_LOGIN_METHODS }
  const record = data as Record<string, unknown>
  const bool = (key: string, def: boolean): boolean =>
    typeof record[key] === 'boolean' ? (record[key] as boolean) : def
  const password = bool('password', true)
  const emailOtp = bool('emailOtp', true)
  // SMS gateway phase: stored on + a usable gateway, else never
  // offered — a stored `true` must never render a dead phone option.
  const phoneOtp = bool('phoneOtp', false) && smsAvailable
  if (!password && !emailOtp && !phoneOtp) return { ...DEFAULT_LOGIN_METHODS }
  const enabled: LoginMethod[] = []
  if (password) enabled.push('password')
  if (emailOtp) enabled.push('emailOtp')
  if (phoneOtp) enabled.push('phoneOtp')
  const requested = record['default']
  const def: LoginMethod =
    requested === 'password' ||
    requested === 'emailOtp' ||
    requested === 'phoneOtp'
      ? requested
      : 'password'
  return {
    password,
    emailOtp,
    phoneOtp,
    default: enabled.includes(def) ? def : enabled[0],
  }
}

/**
 * Social sign-in providers (login round 3). The ONLY providers the
 * central service can ever offer — Google / GitHub / Facebook, from
 * `AUTH_*_ID/SECRET` env on the auth service (empty = disabled).
 * Apple / X are not configured and are never rendered.
 *
 * Which of the three are actually configured is NOT a client guess:
 * the tenant backend reports it in `GET /system-settings/branding`
 * as `socialProviders` (see `normalizeSocialProviders` + the
 * backend's `socialProviders()` — it reads the same env vars the
 * auth service reads). A provider that is not configured never
 * renders — on staging today NONE are configured (no
 * `AUTH_*_ID/SECRET` in the stack env; the auth service logs the
 * missing-credentials warning at boot), so the widget shows no
 * social row at all until Boss wires a provider.
 */
export type SocialProviderId = 'google' | 'github' | 'facebook'

export const SOCIAL_PROVIDER_IDS: SocialProviderId[] = [
  'google',
  'github',
  'facebook',
]

/**
 * Fail-soft: only the three known ids pass through, in canonical
 * order (google → github → facebook), deduplicated. Anything else
 * (missing / malformed / unknown ids) is no social row at all — an
 * unconfigured provider must never render.
 */
export function normalizeSocialProviders(data: unknown): SocialProviderId[] {
  if (!Array.isArray(data)) return []
  const seen = new Set<string>()
  const out: SocialProviderId[] = []
  for (const id of SOCIAL_PROVIDER_IDS) {
    if (data.includes(id) && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/** Production central auth host — the fallback when the backend sends none. */
export const DEFAULT_CENTRAL_AUTH_HOST = 'https://auth.em.commercians.com'

/**
 * Fail-soft: the central auth host must be an https URL; anything
 * else (missing / malformed / http / non-URL) falls back to the
 * production default — a bad host must never send the user to a
 * guessed or insecure origin. Trailing slashes are stripped.
 */
export function normalizeCentralAuthHost(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return DEFAULT_CENTRAL_AUTH_HOST
  }
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:') return DEFAULT_CENTRAL_AUTH_HOST
    return url.toString().replace(/\/+$/, '')
  } catch {
    return DEFAULT_CENTRAL_AUTH_HOST
  }
}

export interface PublicBranding {
  storeName: string
  adminTitle: string
  adminFavicon: string
  adminTagline: string
  storefrontFavicon: string
  storefrontOgImage: string
  storeLogo: string
  seoTitle: string
  seoDescription: string
  colors: BrandColors
  /** Sign-in methods + default (login round 2) — see LoginMethods. */
  loginMethods: LoginMethods
  /**
   * Whether a usable SMS gateway exists for this tenant right now
   * (SMS gateway phase) — platform gateway configured + SMS balance
   * > 0, resolved by the backend once per branding response. The
   * Settings "Sign-in methods" card reads this to decide whether the
   * Phone row can be enabled; the login normalizer reads it to decide
   * whether a stored phoneOtp:true may render. An old backend sends
   * none — false.
   */
  smsAvailable: boolean
  /**
   * Social providers actually configured on the central service
   * (login round 3) — see SocialProviderId. Served by
   * `GET /system-settings/branding` as `socialProviders`; an old
   * backend sends none — no social row.
   */
  socialProviders: SocialProviderId[]
  /**
   * Central-redirect OAuth: the public central auth host the social
   * buttons navigate to (`GET /auth/social/start` lives there),
   * served by `GET /system-settings/branding` as `centralAuthHost`
   * (from the backend's AUTH_PUBLIC_URL env). The buttons never call
   * `authClient.signIn.social` on the tenant host — the provider
   * callback is the central host, and the central host hands the
   * session back to this tenant via the one-time handoff. An old
   * backend sends none — the production default applies.
   */
  centralAuthHost: string
  /**
   * Login polish: the storefront header's brand display mode — the
   * FIRST brand system's `display` from the `store_systems` setting,
   * served by `GET /system-settings/branding` as `display`. This is
   * the ONLY display setting: the login header renders exactly what
   * the storefront header renders for the same tenant ('logo' =
   * logo only, 'name+logo' = favicon + name side by side,
   * 'name' = name only). An old backend sends none — 'name'.
   */
  display: BrandDisplay
}

/** The storefront header's display modes (StoreBrand / Footer). */
export type BrandDisplay = 'name' | 'logo' | 'name+logo'

/** Fail-soft: only the three known modes pass through, else 'name'. */
export function normalizeBrandDisplay(value: unknown): BrandDisplay {
  return value === 'logo' || value === 'name+logo' || value === 'name'
    ? value
    : 'name'
}

export type BrandMarkKind = 'logo' | 'favicon' | 'name' | 'generic' | 'ecomate'

export interface BrandMark {
  kind: BrandMarkKind
  /** Image URL for the logo/favicon kinds, '' otherwise. */
  src: string
  /** Display name: admin title, else store name, else ''. */
  name: string
  /** Tagline shown under the name (default 'Admin Dashboard'). */
  tagline: string
  /** Initials derived from the name ('' when there is no name). */
  initials: string
}

/**
 * First letters of the first two words, upper-cased.
 * "Features Test Store" → "FT", "Acme" → "AC", "" → "".
 */
export function brandingInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return ''
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0]}${words[1][0]}`.toUpperCase()
}

/**
 * Resolve what the auth header shows — driven ONLY by the storefront's
 * own display mode (`branding.display`, systems[0].display), exactly
 * like the storefront header (StoreBrand): 'logo' shows the store
 * logo on its own (wide/short logos render as-is; no name, no tile),
 * 'name+logo' shows the storefront favicon beside the name, 'name'
 * shows the name alone. The initials tile is gone: the storefront
 * never renders one, so the login must not either.
 *
 * EcoMate-logo fallback (login round 3, Boss): a tenant with NO logo
 * set up must not show the bare name alone — the EcoMate logo goes
 * ABOVE the name, in the logo's place. So a missing image never
 * degrades to the bare name text anymore:
 * - 'logo' mode, no store logo → EcoMate logo ALONE (the mode is
 *   logo-only, so no name either).
 * - 'name+logo' mode, no favicon → EcoMate logo above the name.
 * - 'name' mode (or any mode) with a name but no image → EcoMate
 *   logo above the name.
 * With no brand at all the generic EcoMate mark shows (also the
 * while-loading state, so the header never flashes a wrong brand).
 */
export function resolveBrandMark(
  branding: PublicBranding | null | undefined,
): BrandMark {
  const name = (branding?.adminTitle || branding?.storeName || '').trim()
  const tagline = (branding?.adminTagline || '').trim() || 'Admin Dashboard'
  const initials = brandingInitials(name)
  const display = normalizeBrandDisplay(branding?.display)
  // "Has a logo set up" = any brand image at all. A tenant that set
  // one up but chose name-only display keeps the bare name (the mode
  // hides their logo by choice); only a tenant with NO brand image
  // gets the EcoMate logo above the name.
  const hasAnyBrandImage = Boolean(
    (branding?.storeLogo || '').trim() ||
      (branding?.storefrontFavicon || '').trim(),
  )
  if (display === 'logo') {
    const storeLogo = (branding?.storeLogo || '').trim()
    if (storeLogo) {
      return { kind: 'logo', src: storeLogo, name, tagline, initials }
    }
    if (name) {
      // Logo-only mode, no tenant logo: EcoMate logo alone.
      return { kind: 'ecomate', src: '', name: '', tagline, initials }
    }
    return { kind: 'generic', src: '', name: '', tagline, initials: '' }
  }
  if (display === 'name+logo') {
    const storefrontFavicon = (branding?.storefrontFavicon || '').trim()
    if (storefrontFavicon && name) {
      return { kind: 'favicon', src: storefrontFavicon, name, tagline, initials }
    }
    if (name) {
      // No favicon: EcoMate logo above the name.
      return { kind: 'ecomate', src: '', name, tagline, initials }
    }
    return { kind: 'generic', src: '', name: '', tagline, initials: '' }
  }
  if (name) {
    if (hasAnyBrandImage) {
      // 'name' mode, tenant has a logo but chose not to display it:
      // the bare name, exactly like the storefront.
      return { kind: 'name', src: '', name, tagline, initials }
    }
    // 'name' mode with no tenant logo: EcoMate logo above the name.
    return { kind: 'ecomate', src: '', name, tagline, initials }
  }
  return { kind: 'generic', src: '', name: '', tagline, initials: '' }
}
