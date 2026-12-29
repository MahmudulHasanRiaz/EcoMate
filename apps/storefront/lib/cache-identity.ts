/**
 * Cache identity for one EcoMate Website (Phase 2).
 *
 * Two websites of one tenant must never share a Data Cache entry
 * or an invalidation tag, and a template change must not serve
 * the previous template's cached render. Identity is therefore
 * tenant + website + template(+version) everywhere:
 *
 *   URL namespace  __tenant=<t>&__website=<w>&__template=<id>@<ver>
 *   tags           t:<t>:<tag>                      (General fan-out)
 *                  t:<t>:w:<w>:<tag>                (one website)
 *                  t:<t>:w:<w>:tpl:<id>@<ver>:<tag> (exact render)
 *
 * The website segment is ALWAYS present. A tenant-only key
 * was the isolation hole: whichever website warmed the cache
 * first served its config/products to the tenant's other
 * websites. Unresolved identity (registry outage) falls back
 * to a host-scoped segment (api-server passes `host:<host>`),
 * never a shared tenant-only entry. A resolved Classic
 * default website produces the identical namespace as before.
 */
export interface CacheIdentity {
  tenantScope: string;
  websiteId?: string;
  templateId?: string;
  templateVersion?: string;
}

const segment = (value: string | undefined, fallback: string): string => {
  const cleaned = (value ?? "").trim().replace(/[^A-Za-z0-9._-]/g, "-");
  return cleaned || fallback;
};

export function templateScope(identity: CacheIdentity): string {
  return `${segment(identity.templateId, "classic")}@${segment(
    identity.templateVersion,
    "unversioned",
  )}`;
}

/** Query-string namespace appended to serverFetch URLs. */
export function cacheNamespaceParams(identity: CacheIdentity): string {
  const params = new URLSearchParams();
  params.set("__tenant", identity.tenantScope);
  params.set("__website", segment(identity.websiteId, "unresolved"));
  params.set("__template", templateScope(identity));
  return params.toString();
}

/**
 * Tag hierarchy for one base tag. Purging the tenant tag fans
 * out to every website (General settings); purging the website
 * tag hits every template of that website; the template tag is
 * the exact render identity.
 */
export function scopedCacheTags(
  identity: CacheIdentity,
  tag: string,
): string[] {
  if (tag.startsWith("t:")) return [tag];
  const website = segment(identity.websiteId, "unresolved");
  const tags = [
    `t:${identity.tenantScope}:${tag}`,
    `t:${identity.tenantScope}:w:${website}:${tag}`,
    `t:${identity.tenantScope}:w:${website}:tpl:${templateScope(identity)}:${tag}`,
  ];
  return tags;
}

/**
 * Validate/normalise an invalidation tag for a purge request.
 * Returns null for a tag scoped to another tenant/website, or
 * an unknown base tag. `websiteId`/`template` narrow the purge:
 * absent website = tenant fan-out tag only.
 */
export function purgeTag(
  tag: string,
  tenantId: string,
  allowed: readonly string[],
  websiteId?: string,
  template?: string,
): string | null {
  const scoped =
    /^t:([^:]+)(?::w:([^:]+))?(?::tpl:([^:]+))?:(.+)$/.exec(tag);
  if (scoped) {
    if (scoped[1].toLowerCase() !== tenantId.toLowerCase()) return null;
    if (scoped[2] && websiteId && scoped[2] !== websiteId) return null;
    if (scoped[3] && template && scoped[3] !== template) return null;
    return allowed.includes(scoped[4]) ? tag : null;
  }
  if (!allowed.includes(tag)) return null;
  if (websiteId && template) {
    return `t:${tenantId}:w:${websiteId}:tpl:${template}:${tag}`;
  }
  if (websiteId) return `t:${tenantId}:w:${websiteId}:${tag}`;
  return `t:${tenantId}:${tag}`;
}
