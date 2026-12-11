import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { cachedBrandingPayload } from '@/lib/brand-paint'
import {
  normalizeBrandColors,
  normalizeBrandDisplay,
  normalizeCentralAuthHost,
  normalizeLoginMethods,
  normalizeSocialProviders,
  type PublicBranding,
} from './branding'

/**
 * Public tenant branding for the auth pages — no session needed
 * (`GET /system-settings/branding` is @Public on the tenant backend).
 * One cached fetch per session (`['public-branding']`, 5-minute
 * staleTime); a failure simply falls back to the generic mark, it
 * never blocks sign-in.
 */
export function usePublicBranding(): {
  branding: PublicBranding | null
  isLoading: boolean
  isError: boolean
} {
  const seed = seedBranding()
  const query = useQuery({
    queryKey: ['public-branding'],
    queryFn: async (): Promise<PublicBranding> => {
      const res = await apiClient.get('/system-settings/branding')
      return normalizeBranding(res.data)
    },
    // Seed from the previous visit's cached payload so the very first render
    // paints the tenant colours (the reported reload flash was this query
    // starting empty and swapping DEFAULT_BRAND_COLORS for the tenant's).
    // `initialDataUpdatedAt: 0` marks the seed stale, so the fresh value is
    // still fetched in the background as before.
    initialData: seed,
    initialDataUpdatedAt: 0,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 1,
  })
  return {
    branding: query.data ?? null,
    isLoading: query.isLoading,
    isError: query.isError,
  }
}

/**
 * Branding from the boot-script cache, normalized — the same shape
 * normalizeBranding() produces for the API response. Returns undefined when
 * nothing is cached (first visit: nothing to flash against).
 */
function seedBranding(): PublicBranding | undefined {
  const cached = cachedBrandingPayload()
  return cached && typeof cached === 'object'
    ? normalizeBranding(cached)
    : undefined
}

/** Fail-soft: a malformed payload degrades to empty branding, never a crash. */
function normalizeBranding(data: unknown): PublicBranding {
  const record = (data ?? {}) as Record<string, unknown>
  const str = (key: string): string =>
    typeof record[key] === 'string' ? (record[key] as string) : ''
  return {
    storeName: str('storeName'),
    adminTitle: str('adminTitle'),
    adminFavicon: str('adminFavicon'),
    adminTagline: str('adminTagline'),
    storefrontFavicon: str('storefrontFavicon'),
    storefrontOgImage: str('storefrontOgImage'),
    storeLogo: str('storeLogo'),
    seoTitle: str('seoTitle'),
    seoDescription: str('seoDescription'),
    // Display mode arrives as `display` from the endpoint; an old
    // backend (pre-polish deploy) sends none — 'name', the
    // storefront's own default.
    display: normalizeBrandDisplay(record['display']),
    // Colours arrive as `colors: {...}` from the endpoint; an old
    // backend (pre-redesign deploy) sends none — normalizeBrandColors
    // then falls back per-key to the storefront defaults.
    colors: normalizeBrandColors(record['colors']),
    // Sign-in methods arrive as `loginMethods: {...}` (login round
    // 2); an old backend sends none — the password default applies.
    // The gateway flag arrives as `smsAvailable` (SMS gateway phase);
    // an old backend sends none — phone OTP stays off.
    smsAvailable: record['smsAvailable'] === true,
    loginMethods: normalizeLoginMethods(
      record['loginMethods'],
      record['smsAvailable'] === true,
    ),
    // Configured social providers arrive as `socialProviders: [...]`
    // (login round 3); an old backend sends none — no social row.
    socialProviders: normalizeSocialProviders(record['socialProviders']),
    // Central auth host arrives as `centralAuthHost` (central-redirect
    // OAuth); an old backend sends none — the production default.
    centralAuthHost: normalizeCentralAuthHost(record['centralAuthHost']),
  }
}
