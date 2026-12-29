// Public URL stays clean; proxy rewrites to the internal per-theme route.
// /                     -> /theme-internal/<theme>
// /products/<slug>      -> /theme-internal/<theme>/product/<slug>
// /checkout             -> /theme-internal/<theme>/checkout
// Internal /theme-internal/* paths are not public (null => 404 at the edge).

export function publicPathToThemeRoute(pathname: string, themeId: string): string | null {
  if (pathname.startsWith("/theme-internal/")) return null;
  if (pathname === "/") return `/theme-internal/${themeId}`;
  const product = pathname.match(/^\/products\/([^/]+)$/);
  if (product) return `/theme-internal/${themeId}/product/${product[1]}`;
  if (pathname === "/checkout") return `/theme-internal/${themeId}/checkout`;
  return `/theme-internal/${themeId}${pathname}`;
}

export interface HostResolution {
  tenantId: string;
  websiteId: string;
  themeId: string;
  disabled: boolean;
}

// Unknown host => 404. Registry unreachable => serve last-known cache,
// cache miss => 503. A disabled/deleted domain never survives via cache.
export function resolveHost(
  host: string,
  deps: { registry: Map<string, HostResolution> | null; cache: Map<string, HostResolution> },
): { status: 200 | 404 | 503; resolution?: HostResolution; source?: "registry" | "stale-cache" } {
  if (deps.registry) {
    const hit = deps.registry.get(host);
    if (!hit || hit.disabled) return { status: 404 };
    deps.cache.set(host, hit);
    return { status: 200, resolution: hit, source: "registry" };
  }
  const stale = deps.cache.get(host);
  if (!stale) return { status: 503 };
  if (stale.disabled) return { status: 404 };
  return { status: 200, resolution: stale, source: "stale-cache" };
}
