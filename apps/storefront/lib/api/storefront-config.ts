import apiClient from "../api-client";
import type { CatalogImageRatio } from "../utils/image-ratio";
import type { MediaMeta } from "../types";

export interface StoreSystem {
  id: string;
  name: string;
  logo: string;
  display: 'name' | 'logo' | 'name+logo';
}

export interface BrandColors {
  primary: string;
  primaryDark: string;
  accent: string;
  text: string;
  background: string;
  success: string;
  danger: string;
  border: string;
  shadowSoft: string;
  shadowStrong: string;
}

export interface StorefrontConfig {
  _mediaMeta?: MediaMeta;
  store: {
    name: string;
    tagline: string;
    email: string;
    phone: string;
    address: string;
  };
  systems: StoreSystem[];
  currency: {
    code: string;
    symbol: string;
  };
  delivery: {
    /** Explicit 0 = free delivery. null = no rate set yet. */
    charge: number | null;
    freeDeliveryMin: number;
  };
  /** Canonical mode-aware rate presence from the backend. */
  deliveryConfigured?: boolean;
  deliveryInfo: {
    enabled: boolean;
    title: string;
    rows: { label: string; value: string }[];
  };
  hero: {
    slides: { image: string; link?: string; alt?: string }[];
    secondaryBanner: string;
    secondaryBannerAlt: string;
  };
  social: {
    facebook: string;
    instagram: string;
    youtube: string;
    whatsapp: string;
    messengerUsername: string;
  };
  order: {
    whatsapp: string;
    callNumber: string;
    blockedPhoneMessage: string;
  };
  branding: {
    storefrontFavicon: string;
    storefrontOgImage: string;
    storeLogo: string;
    adminTitle: string;
    adminFavicon: string;
    adminTagline: string;
    colors: BrandColors;
    /** Which colours were explicitly set for THIS website;
     *  absent keys in `colors` carry Classic defaults and must
     *  not override the template palette (colour isolation). */
    colorsExplicit?: Partial<Record<keyof BrandColors, boolean>>;
  };
  seo: {
    title: string;
    description: string;
    keywords: string;
  };
  footer: {
    description: string;
    copyright: string;
  };
  about: {
    text: string;
  };
  shipping: {
    info: string;
  };
  payment: {
    info: string;
  };
  meta: {
    pixelEnabled: boolean;
    /** @deprecated pre-Step-3 singular pixel id; use `pixelIds`. Kept as a fallback. */
    pixelId: string;
    /**
     * Step 3 — every enabled Meta destination's browser pixel id. PUBLIC DATA:
     * this list must never carry an access token (the server excludes it by
     * construction — see backend `publicMetaDestinations()`).
     */
    pixelIds?: string[];
    purchaseMode: 'instant' | 'validated';
    validatedStatus: string;
  };
  tiktok: {
    pixelEnabled: boolean;
    pixelCode: string;
    /** Centralized groups: every assigned TikTok pixel code. */
    pixelCodes?: string[];
    purchaseMode: 'instant' | 'validated';
    validatedStatus: string;
  };
  /** Centralized groups assigned to this EcoMate Website (browser ids only). */
  ga4?: { enabled: boolean; measurementId?: string | null; measurementIds?: string[] };
  clarity?: { enabled: boolean; projectId?: string | null; projectIds?: string[] };
  menu: {
    header: { mode: string; showAllCategories: boolean; excludedCategories: string[]; items: any[] };
    mobile: { mode: string; showAllCategories: boolean; excludedCategories: string[]; items: any[] };
    footer: {
      version?: number;
      configured?: boolean;
      groups: { id: string; title: string; items: { id: string; type: string; label: string; url: string }[] }[];
      /** @deprecated back-compat alias of groups */
      columns: any[];
    };
  };
  faq: {
    items: { question: string; answer: string }[];
  };
  hours: {
    label: string;
    details: { day: string; time: string }[];
  };
  company: {
    name: string;
    registration: string;
    certifications: string;
    teamSize: string;
    ceoName: string;
  };
  checkout: {
    districtEnabled: boolean;
    thanaEnabled: boolean;
    districtRequired: boolean;
    thanaRequired: boolean;
    emailEnabled: boolean;
    emailRequired: boolean;
    couponDefaultExpanded?: boolean;
    notesDefaultExpanded?: boolean;
    paymentOptions?: Record<string, boolean>;
  };
  districtCharges: Record<string, number>;
  shippingMode: 'options' | 'auto_district';
  shippingOptions: { id: string; name: string; amount: number; sortOrder: number }[];
  shippingZones: { id: string; type: 'custom_amount' | 'no_delivery'; amount: number | null; districts: string[]; label: string | null }[];
  catalogImageRatio?: CatalogImageRatio;
  /** Published builder document (S2); absent = Classic path. */
  themeDocument?: unknown;
  homepageSections?: {
    id: string;
    title: string;
    type: 'featured' | 'new_arrivals' | 'popular' | 'category';
    categoryId?: string;
    categorySort?: 'default' | 'new_arrivals' | 'popular';
    limit: number;
    enabled: boolean;
  }[];
  thankYou: {
    title: string;
    subtitle: string;
    description: string;
  };
  features: {
    sizeChart: boolean;
    hideOosFromArchive: boolean;
    maintenanceMode: boolean;
    defaultVariantSelected: boolean;
    showReviews: boolean;
    /** Website live chat contact-widget toggle; absent = ON (default). */
    liveChat?: boolean;
    websiteChat?: boolean;
  };
  /**
   * Contact-widget settings. Website live chat (Unified Inbox) shows
   * in the widget by default; only an explicit `false` turns it off.
   * Absent on backends that predate the setting — treated as ON.
   */
  contactWidget?: {
    enabled?: boolean;
    liveChatEnabled?: boolean;
    websiteChatEnabled?: boolean;
  };
  planFeatures: string[];
  playStoreUrl: string;
  appStoreUrl: string;
  /**
   * Search-engine indexing (D7). One flag drives robots + sitemap +
   * layout meta in lockstep. Fail-closed: only an explicit `true`
   * from a successful config fetch turns indexing on; a missing key,
   * a failed fetch, or SEO_INDEXING_ENABLED=false is OFF
   * (see storefront-config-server.ts).
   */
  searchIndexingEnabled: boolean;
  /**
   * Canonical domain — THE centralized source for the storefront's
   * public origin (sitemap, robots, canonical URLs, metadataBase).
   * Saved in Settings → General (superadmin-only, write-validated);
   * when unset the backend derives it from CLIENT_DOMAIN (auto-seed on
   * read). Absent when neither exists — callers fall through to the
   * request host. The storefront re-validates with
   * canonicalDomainFromConfig() before trusting it.
   */
  canonicalDomain?: string;
}

export function hasPlanFeature(config: { planFeatures?: string[] } | null | undefined, key: string): boolean {
  const features = config?.planFeatures;
  if (!features) return false;
  // '*' opens every feature (Special Custom Plan) — every consumer must go
  // through this helper instead of a bare .includes(key).
  return features.includes('*') || features.includes(key);
}

/**
 * Website live chat contact-widget setting: default ON. Only an
 * explicit `false` in the tenant's contact-widget settings turns it
 * off; a missing setting (older backend / not configured) stays ON.
 * The public website-chat status endpoint remains the authority for
 * whether chat is actually available (feature + Storefront gating).
 */
export function isWebsiteLiveChatSettingOn(
  config: Pick<StorefrontConfig, "contactWidget" | "features"> | null | undefined,
): boolean {
  if (!config) return true;
  const widget = config.contactWidget;
  if (
    widget?.enabled === false ||
    widget?.liveChatEnabled === false ||
    widget?.websiteChatEnabled === false
  ) {
    return false;
  }
  if (config.features?.liveChat === false || config.features?.websiteChat === false) {
    return false;
  }
  return true;
}

let cachedConfig: StorefrontConfig | null = null;
let fetchPromise: Promise<StorefrontConfig> | null = null;

export async function getStorefrontConfig(): Promise<StorefrontConfig> {
  if (cachedConfig) return cachedConfig;
  if (fetchPromise) return fetchPromise;
  fetchPromise = apiClient.get<StorefrontConfig>("/system-settings/storefront")
    .then(({ data }) => {
      cachedConfig = data;
      return data;
    });
  const config = await fetchPromise;
  fetchPromise = null;
  return config;
}

export function clearConfigCache() {
  cachedConfig = null;
}
