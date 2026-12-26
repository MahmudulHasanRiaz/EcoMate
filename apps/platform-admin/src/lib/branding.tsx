import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from './api';

export type PublicBranding = {
  platformName: string;
  logoUrl: string | null;
  logoUrlLight: string | null;
  logoUrlDark: string | null;
  faviconUrl: string | null;
};

/** Theme-aware logo: dark theme prefers logoUrlDark, light prefers
 *  logoUrlLight, each falling back to the shared logoUrl. */
export function logoForTheme(
  b: Pick<PublicBranding, 'logoUrl' | 'logoUrlLight' | 'logoUrlDark'>,
  theme: string | null,
): string | null {
  return theme === 'light'
    ? (b.logoUrlLight ?? b.logoUrl ?? b.logoUrlDark)
    : (b.logoUrlDark ?? b.logoUrl ?? b.logoUrlLight);
}

export const DEFAULT_BRANDING: PublicBranding = {
  platformName: 'EcoMate',
  logoUrl: null,
  logoUrlLight: null,
  logoUrlDark: null,
  faviconUrl: null,
};

const BrandingContext = createContext<
  PublicBranding & { refresh: () => Promise<void>; brandingError: string | null }
>({
  ...DEFAULT_BRANDING,
  refresh: async () => undefined,
  brandingError: null,
});

/**
 * Live platform branding (F10/F11). Fetched once from the PUBLIC
 * endpoint (no session needed — the login page needs it too) and applied
 * to the document title + favicon. The sidebar/login render the logo
 * from the same context. A failed fetch keeps the defaults — branding
 * must never break the console.
 *
 * Must render INSIDE AuthProvider (it uses the shared api() caller).
 */
export function BrandingProvider({ children }: { children: ReactNode }) {
  const { api } = useAuth();
  const [branding, setBranding] = useState<PublicBranding>(DEFAULT_BRANDING);
  const [brandingError, setBrandingError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await api('/public/branding').then((response) =>
        readJson<PublicBranding>(response),
      );
      setBranding({
        platformName: next.platformName || DEFAULT_BRANDING.platformName,
        logoUrl: next.logoUrl ?? null,
        logoUrlLight: next.logoUrlLight ?? null,
        logoUrlDark: next.logoUrlDark ?? null,
        faviconUrl: next.faviconUrl ?? null,
      });
      setBrandingError(null);
    } catch (err) {
      // Keep the previous branding (or the defaults) so the console
      // still renders, but surface the failure instead of silently
      // presenting the default name as configured branding.
      setBrandingError(errorMessage(err));
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    document.title = `${branding.platformName} SaaS`;
    const href = branding.faviconUrl ?? branding.logoUrl;
    if (!href) return;
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    if (link.href !== href) link.href = href;
  }, [branding]);

  const [theme, setTheme] = useState<string | null>(() =>
    typeof document === 'undefined'
      ? null
      : document.documentElement.getAttribute('data-theme'),
  );
  useEffect(() => {
    const el = document.documentElement;
    const obs = new MutationObserver(() =>
      setTheme(el.getAttribute('data-theme')),
    );
    obs.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const value = useMemo(
    () => ({
      ...branding,
      logoUrl: logoForTheme(branding, theme),
      refresh,
      brandingError,
    }),
    [branding, theme, refresh, brandingError],
  );

  return (
    <BrandingContext.Provider value={value}>
      {children}
    </BrandingContext.Provider>
  );
}

export function useBranding(): PublicBranding & {
  refresh: () => Promise<void>;
  brandingError: string | null;
} {
  return useContext(BrandingContext);
}
