"use client";

import { createContext, useContext, useState, useEffect, useCallback, ReactNode } from "react";
import { getStorefrontConfig, StorefrontConfig } from "@/lib/api/storefront-config";
import { mergeDeferredConfig } from "@/lib/api/storefront-config-split";

const DEFAULT_CONFIG: StorefrontConfig = {
  store: { name: "Store", tagline: "", email: "", phone: "", address: "" },
  systems: [],
  currency: { code: "BDT", symbol: "৳" },
  delivery: { charge: 0, freeDeliveryMin: 0 },
  deliveryInfo: { enabled: true, title: '', rows: [] },
  hero: { slides: [], secondaryBanner: '', secondaryBannerAlt: '' },
  social: { facebook: "", instagram: "", youtube: "", whatsapp: "", messengerUsername: "" },
  order: { whatsapp: "", callNumber: "", blockedPhoneMessage: "This phone number has been blocked. Please contact support." },
  branding: { storefrontFavicon: "", storefrontOgImage: "", storeLogo: "", adminTitle: "", adminFavicon: "", adminTagline: "", colors: { primary: '#1446CB', primaryDark: '#0F36A3', accent: '#E77250', text: '#0a0a0a', background: '#FFFFFF', success: '#22C55E', danger: '#EF4444', border: '#E5E7EB', shadowSoft: '0 8px 25px rgba(20,70,203,0.15)', shadowStrong: '0 15px 45px -5px rgba(20,70,203,0.6)' } },
  seo: { title: "", description: "", keywords: "" },
  footer: { description: "", copyright: "" },
  about: { text: "" },
  shipping: { info: "" },
  payment: { info: "" },
  meta: { pixelEnabled: false, pixelId: "", purchaseMode: "instant", validatedStatus: "" },
  tiktok: { pixelEnabled: false, pixelCode: "", purchaseMode: "instant", validatedStatus: "" },
  menu: { header: { mode: "include", showAllCategories: false, excludedCategories: [], items: [] }, mobile: { mode: "include", showAllCategories: false, excludedCategories: [], items: [] }, footer: { version: 1, configured: false, groups: [], columns: [] } },
  faq: { items: [] },
  hours: { label: "", details: [] },
  company: { name: "", registration: "", certifications: "", teamSize: "", ceoName: "" },
  checkout: { districtEnabled: true, thanaEnabled: true, districtRequired: false, thanaRequired: false, emailEnabled: true, emailRequired: false, couponDefaultExpanded: false, notesDefaultExpanded: false, paymentOptions: { FULL_PAYMENT: true, PARTIAL_PAYMENT: true, CASH_ON_DELIVERY: true } },
  districtCharges: {},
  shippingMode: 'options',
  shippingOptions: [],
  shippingZones: [],
  features: { sizeChart: false, hideOosFromArchive: false, maintenanceMode: false, defaultVariantSelected: true, showReviews: true },
  thankYou: { title: '', subtitle: '', description: '' },
  planFeatures: [],
  playStoreUrl: '',
  appStoreUrl: '',
  homepageSections: [],
  // Client-side default until the full config loads: fail-closed.
  searchIndexingEnabled: false,
};

function getBootstrappedConfig(): StorefrontConfig | undefined {
  try {
    const el = document.getElementById('__INITIAL_CONFIG__');
    if (el?.textContent) return JSON.parse(el.textContent);
  } catch {}
  return undefined;
}

interface StorefrontConfigContextType {
  config: StorefrontConfig;
  isLoading: boolean;
  refresh: () => void;
}

const StorefrontConfigContext = createContext<StorefrontConfigContextType>({
  config: DEFAULT_CONFIG,
  isLoading: true,
  refresh: () => {},
});

export function StorefrontConfigProvider({ children, initialConfig, needsDeferredConfig = false }: { children: ReactNode; initialConfig?: StorefrontConfig; needsDeferredConfig?: boolean }) {
  const [config, setConfig] = useState<StorefrontConfig>(
    initialConfig || getBootstrappedConfig() || DEFAULT_CONFIG
  );
  const [isLoading, setIsLoading] = useState(false);

  // P2 config split: the layout now inlines only the first-paint subset
  // (see lib/api/storefront-config-split.ts). Deferred fields (checkout
  // shipping data, FAQ bodies, delivery info, …) are filled in once on
  // mount via the existing cached client config fetch, and merged over
  // the critical subset. First paint never waits on this; consumers of
  // deferred fields are route-specific (checkout / PDP / thank-you)
  // and render after mount.
  useEffect(() => {
    if (!needsDeferredConfig) return;
    let cancelled = false;
    getStorefrontConfig()
      .then((full) => {
        if (!cancelled) setConfig((prev) => mergeDeferredConfig(prev, full));
      })
      .catch((err) => { console.error('Request failed:', err); });
    return () => { cancelled = true; };
  }, [needsDeferredConfig]);

  const refresh = useCallback(() => {
    setIsLoading(true);
    getStorefrontConfig()
      .then(setConfig)
      .catch((err) => { console.error('Request failed:', err); })
      .finally(() => setIsLoading(false));
  }, []);

  return (
    <StorefrontConfigContext.Provider value={{ config, isLoading, refresh }}>
      {children}
    </StorefrontConfigContext.Provider>
  );
}

export function useStorefrontConfig() {
  return useContext(StorefrontConfigContext);
}
