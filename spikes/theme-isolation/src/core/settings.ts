// Website settings isolation — spike model of the fixed design.
// Rules (from website-isolation-color-root.md, Boss 2026-12-30):
//  - Website-only keys (brand_*, theme_document, ...) live ONLY on the
//    website's own record. No tenant-level row, no inheritance, no fallback
//    to another website. Missing own row => undefined (theme default shows).
//  - Writing a website-only key at tenant/General scope is rejected.
//  - isDefaultWebsite comes from the website record, never assumed.
//  - Config cache is keyed tenant+website; warming one site can never serve
//    another site's config.

export const WEBSITE_ONLY_KEYS: ReadonlySet<string> = new Set([
  "brand_primary", "brand_dark", "brand_accent", "brand_text", "brand_bg",
  "brand_success", "brand_danger", "brand_border", "brand_shadow",
  "theme_document", "store_name", "logo_url",
]);

export interface WebsiteRecord {
  tenantId: string;
  websiteId: string;
  isDefault: boolean;
}

export class SettingsStore {
  #websites = new Map<string, WebsiteRecord>();
  #websiteSettings = new Map<string, Map<string, unknown>>();
  #tenantSettings = new Map<string, Map<string, unknown>>();
  #configCache = new Map<string, Record<string, unknown>>();

  registerWebsite(record: WebsiteRecord): void {
    this.#websites.set(`${record.tenantId}:${record.websiteId}`, record);
  }

  isDefaultWebsite(tenantId: string, websiteId: string): boolean {
    return this.#websites.get(`${tenantId}:${websiteId}`)?.isDefault ?? false;
  }

  setTenantSetting(tenantId: string, key: string, value: unknown): void {
    if (WEBSITE_ONLY_KEYS.has(key)) {
      throw new Error(`"${key}" is website-only; write it on the website record, not General scope`);
    }
    const map = this.#tenantSettings.get(tenantId) ?? new Map();
    map.set(key, value);
    this.#tenantSettings.set(tenantId, map);
  }

  setWebsiteSetting(tenantId: string, websiteId: string, key: string, value: unknown): void {
    const id = `${tenantId}:${websiteId}`;
    const map = this.#websiteSettings.get(id) ?? new Map();
    map.set(key, value);
    this.#websiteSettings.set(id, map);
    this.#configCache.delete(id); // invalidate only this website
  }

  getWebsiteConfig(tenantId: string, websiteId: string): Record<string, unknown> {
    const id = `${tenantId}:${websiteId}`;
    const cached = this.#configCache.get(id);
    if (cached) return cached;
    const config: Record<string, unknown> = {};
    // Tenant-scope keys first (delivery/payment defaults), then this
    // website's own rows. Website-only keys can only come from the
    // website's own rows because tenant scope rejects them at write time.
    for (const [k, v] of this.#tenantSettings.get(tenantId) ?? []) config[k] = v;
    for (const [k, v] of this.#websiteSettings.get(id) ?? []) config[k] = v;
    this.#configCache.set(id, config);
    return config;
  }
}
