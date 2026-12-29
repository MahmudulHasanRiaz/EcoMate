// Cache identity — websiteId is mandatory. The audited bug was a
// tenant-only namespace when websiteId was missing, so two websites shared
// one config entry. Here a missing websiteId is a hard error (fail loud,
// never share), and invalidation tags are scoped to one website.

export interface CacheIdentityInput {
  tenantId: string;
  websiteId?: string;
  themeId: string;
  themeVersion: string;
  docRevision: number;
}

export function cacheIdentity(input: CacheIdentityInput): { key: string; tags: string[] } {
  if (!input.websiteId) {
    throw new Error("cacheIdentity: websiteId is required — tenant-only cache keys mix websites");
  }
  const key = [
    `tenant:${input.tenantId}`,
    `website:${input.websiteId}`,
    `theme:${input.themeId}@${input.themeVersion}`,
    `doc:${input.docRevision}`,
  ].join("|");
  return {
    key,
    tags: [
      `website:${input.tenantId}:${input.websiteId}`,
      `theme:${input.tenantId}:${input.websiteId}:${input.themeId}@${input.themeVersion}`,
    ],
  };
}

export function invalidationTags(input: { tenantId: string; websiteId: string }): string[] {
  if (!input.websiteId) throw new Error("invalidationTags: websiteId is required");
  return [`website:${input.tenantId}:${input.websiteId}`];
}
