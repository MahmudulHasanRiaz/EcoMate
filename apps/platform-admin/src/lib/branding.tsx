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
  faviconUrl: string | null;
};

export const DEFAULT_BRANDING: PublicBranding = {
  platformName: 'EcoMate',
  logoUrl: null,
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

  const value = useMemo(
    () => ({ ...branding, refresh, brandingError }),
    [branding, refresh, brandingError],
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
