import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { recordSwuRender } from "./lib/swu-meter";
import {
  aliasRedirectTarget,
  canonicalRedirectTarget,
  isBaseOrPlatformHost,
  normaliseHost,
  readDomainConfig,
  resolveBaseDomainAlias,
} from "./lib/tenant-host";

// Paths that must keep answering on alias hosts instead of redirecting:
// API clients and integration webhooks rely on the alias staying usable.
const ALIAS_EXEMPT_PREFIXES = ["/api", "/_next", "/uploads", "/assets"];

// How long a host→tenant verdict is cached at the edge. Custom-domain changes
// (verify/remove) are rare; the platform registry itself refreshes at 60s.
const HOST_CACHE_TTL_MS = 60_000;
// A "storefront disabled" verdict is cached much shorter: the tenant may
// have just paid for the storefront add-on, and a paid storefront must not
// stay hidden behind a stale cache entry. 15s bounds the wait while still
// absorbing burst traffic to a disabled host. (The backend registry itself
// refreshes within 60s of the change, pushed immediately on plan/add-on
// changes — the edge cache is the only remaining lag.)
const DISABLED_HOST_CACHE_TTL_MS = 15_000;
// Phase 8: fleet-size cap (was 1,000 — a burst of distinct hosts
// evicted warm verdicts and re-flooded /tenants/resolve). Entries
// are small; env-tunable, clamped so a typo cannot unbound memory.
function hostCacheMax(): number {
  return Math.min(
    1_000_000,
    Math.max(
      1_000,
      Number.parseInt(process.env.HOST_VERDICT_CACHE_MAX ?? "", 10) || 100_000,
    ),
  );
}

interface TenantResolvePayload {
  tenantId: string;
  slug: string;
  canonicalHost?: string;
  /**
   * Redirect target: the canonical host, except during a primary-domain
   * outage, when the backend points at the fallback base instead.
   * Undefined = the backend predates the field — fall back to
   * canonicalHost (healthy behaviour).
   */
  effectiveCanonicalHost?: string;
  isAlias?: boolean;
  /** Verified explicit custom-domain redirect alias (308, not platform 301). */
  isRedirect?: boolean;
  redirectStatus?: number | null;
  /**
   * False when the tenant's plan/add-ons do not include the `storefront`
   * feature. Undefined = the backend predates the field (rollout window)
   * — treated as enabled (fail open).
   */
  storefrontEnabled?: boolean;
  /** Tenant display name for the branded no-storefront placeholder. */
  tenantName?: string;
  websiteId?: string;
  websiteSlug?: string;
  websiteName?: string;
  websiteStatus?: string;
  websiteRole?: string;
  websiteCanonicalHost?: string;
  templateId?: string;
  templateVersion?: string;
  isDefaultWebsite?: boolean;
}

interface HostCacheEntry {
  expiresAt: number;
  /** null = the registry explicitly said this host has no tenant. */
  result: TenantResolvePayload | null;
}

const hostCache = new Map<string, HostCacheEntry>();
// Single-flight: concurrent cold-host requests share one resolve
// fetch instead of stampeding the registry (Phase 8).
const hostInflight = new Map<
  string,
  Promise<{ answered: boolean; result: TenantResolvePayload | null }>
>();

/** Test/ops hook: forget cached custom/unknown/base lookups. */
export function clearHostResolutionCache(): void {
  hostCache.clear();
}

/**
 * Cache a host→tenant verdict, evicting instead of clearing when full.
 *
 * A burst of distinct custom hosts used to hit the 1,000-entry cap and
 * `clear()` the entire cache — collapsing every cached verdict at once and
 * re-flooding `/tenants/resolve` (thundering herd). Now expired entries go
 * first; if the cache is still full, only the oldest-inserted entry is
 * evicted. Map insertion order is the eviction order.
 */
function cacheHostResolution(
  host: string,
  result: TenantResolvePayload | null,
  ttlMs: number = HOST_CACHE_TTL_MS,
): void {
  if (!hostCache.has(host) && hostCache.size >= hostCacheMax()) {
    const now = Date.now();
    for (const [key, entry] of hostCache) {
      if (entry.expiresAt <= now) hostCache.delete(key);
    }
    if (hostCache.size >= hostCacheMax()) {
      const oldest = hostCache.keys().next().value;
      if (oldest !== undefined) hostCache.delete(oldest);
    }
  }
  hostCache.set(host, {
    expiresAt: Date.now() + ttlMs,
    result,
  });
}

function isAliasExempt(pathname: string): boolean {
  return ALIAS_EXEMPT_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * The port to keep on a redirect target. In production the storefront sits
 * behind Caddy on the standard ports, so NO port is ever emitted —
 * `request.nextUrl.port` is the INTERNAL container port (3000) and keeping
 * it 301s visitors to `https://{canonical}:3000/` (a plain-HTTP port →
 * TLS error). Dev/E2E keep the request port so local redirects stay
 * reachable on their non-standard port.
 */
function redirectPort(request: NextRequest): string | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  return request.nextUrl.port || undefined;
}

function notFoundHost(): NextResponse {
  return new NextResponse("Unknown host", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "X-Robots-Tag": "noindex",
      "Cache-Control": "public, s-maxage=60",
    },
  });
}

/**
 * Branded placeholder for a tenant without the `storefront` feature
 * (Boss domain model 2026-12-09): the tenant's main domain is reserved
 * for the storefront, so until they take it the root shows a temporary
 * coming-soon page — tenant name, theme-aware EcoMate V2 mark as the
 * fallback logo — never a dead 404. Landing pages stay public under
 * /landing/<slug> on the same domain (gate below exempts them).
 * Self-contained (no storefront assets) so it renders even if the app
 * shell is down. 200 + noindex + no-store: never indexed, never
 * cached — the moment the storefront is enabled, the next request
 * must see the real shop.
 */
function storefrontDisabledResponse(
  name: string,
  websiteUnavailable = false,
): NextResponse {
  const safeName = name.replace(/[<>&"]/g, "").trim();
  const title = safeName || "Coming soon";
  // EcoMate V2 Polished three-leaf mark (same paths as
  // components/EcoMateLogo.tsx), theme-aware per brand guideline:
  // #1446CB on light, #5B8CFF on dark.
  const mark =
    '<svg viewBox="0 0 192 192" xmlns="http://www.w3.org/2000/svg" fill="currentColor" role="img" aria-label="EcoMate">' +
    '<path d="M 98.33 26.71 C 75.42 43.69 34.42 82.87 66.20 107.43 C 59.44 98.66 60.88 81.85 86.90 61.92 C 102.94 49.73 105.11 36.19 98.33 26.71 Z"/>' +
    '<path d="M 115.08 56.21 C 92.17 73.19 51.17 112.37 82.95 136.93 C 76.19 128.16 77.63 111.35 103.65 91.42 C 119.69 79.23 121.86 65.69 115.08 56.21 Z"/>' +
    '<path d="M 131.83 85.71 C 108.92 102.69 67.92 141.87 99.70 166.43 C 92.94 157.66 94.38 140.85 120.40 120.92 C 136.44 108.73 138.61 95.19 131.83 85.71 Z"/></svg>';
  const body = [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${title}</title>`,
    "<style>",
    ":root{color-scheme:light dark}",
    "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#ffffff;color:#171717;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}",
    "main{text-align:center;padding:24px;max-width:420px}",
    ".mark{width:48px;height:48px;margin:0 auto 16px;color:#1446CB}",
    ".mark svg{width:100%;height:100%;display:block}",
    "h1{font-size:22px;margin:0 0 8px;letter-spacing:-0.02em}",
    "p{margin:0;color:#525252;font-size:14px;line-height:1.6}",
    "@media (prefers-color-scheme:dark){body{background:#020923;color:#fafafa}.mark{color:#5B8CFF}p{color:#a3a3a3}}",
    "</style>",
    "</head>",
    "<body><main>",
    `<div class="mark">${mark}</div>`,
    safeName ? `<h1>${safeName}</h1>` : "",
    websiteUnavailable
      ? "<p>This shop is temporarily unavailable. Please check back later.</p>"
      : "<p>Coming soon. Our online shop is not enabled yet — please check back later.</p>",
    "</main></body>",
    "</html>",
  ].join("\n");
  return new NextResponse(body, {
    status: websiteUnavailable ? 503 : 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "X-Robots-Tag": "noindex",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Ask the backend registry for the tenant behind a host. The result is cached
 * for 60s because the storefront reads it on every SSR request only to stamp
 * tenant-scoped cache tags.
 *
 * `answered` distinguishes "the registry said no" (404 → deny) from "the
 * registry could not be reached" (fail open; SSR itself fails closed without a
 * tenant context).
 */
async function lookupTenantHost(
  host: string,
): Promise<{ answered: boolean; result: TenantResolvePayload | null }> {
  // Local/dev has no platform registry; SSR falls back to the host-scoped tag
  // namespace and the historic single-tenant flow.
  if (process.env.NODE_ENV !== "production") {
    return { answered: false, result: null };
  }

  const cached = hostCache.get(host);
  if (cached && cached.expiresAt > Date.now()) {
    return { answered: true, result: cached.result };
  }
  const inflight = hostInflight.get(host);
  if (inflight) return inflight;
  const promise = lookupTenantHostUncached(host).finally(() => {
    hostInflight.delete(host);
  });
  hostInflight.set(host, promise);
  return promise;
}

async function lookupTenantHostUncached(
  host: string,
): Promise<{ answered: boolean; result: TenantResolvePayload | null }> {

  const api = (
    process.env.API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:4000/api"
  ).replace(/\/+$/, "");
  const secret = process.env.INTERNAL_SHARED_SECRET;

  try {
    const response = await fetch(
      `${api}/tenants/resolve?host=${encodeURIComponent(host)}`,
      {
        headers: secret ? { "x-internal-secret": secret } : {},
        cache: "no-store",
        signal: AbortSignal.timeout(3_000),
      },
    );

    if (response.status === 404) {
      cacheHostResolution(host, null);
      return { answered: true, result: null };
    }

    if (!response.ok) return { answered: false, result: null };

    const body = (await response.json().catch(() => null)) as
      | TenantResolvePayload
      | null;
    if (!body || typeof body.tenantId !== "string" || !body.tenantId) {
      return { answered: false, result: null };
    }

    const result: TenantResolvePayload = {
      tenantId: body.tenantId,
      slug: typeof body.slug === "string" ? body.slug : "",
      canonicalHost: body.canonicalHost,
      effectiveCanonicalHost:
        typeof body.effectiveCanonicalHost === "string"
          ? body.effectiveCanonicalHost
          : undefined,
      isAlias: body.isAlias,
      isRedirect: body.isRedirect === true,
      redirectStatus:
        body.redirectStatus === 308 ? 308 : undefined,
      storefrontEnabled:
        typeof body.storefrontEnabled === "boolean"
          ? body.storefrontEnabled
          : undefined,
      tenantName:
        typeof body.tenantName === "string" && body.tenantName.trim()
          ? body.tenantName.trim()
          : undefined,
      websiteId:
        typeof body.websiteId === "string" && body.websiteId
          ? body.websiteId
          : undefined,
      websiteSlug: body.websiteSlug,
      websiteName: body.websiteName,
      websiteStatus: body.websiteStatus,
      websiteRole: body.websiteRole,
      websiteCanonicalHost: body.websiteCanonicalHost,
      templateId: body.templateId,
      templateVersion: body.templateVersion,
      isDefaultWebsite: body.isDefaultWebsite,
    };
    // A disabled verdict expires fast (DISABLED_HOST_CACHE_TTL_MS) so a
    // freshly paid storefront appears within seconds, not a minute.
    cacheHostResolution(
      host,
      result,
      result.storefrontEnabled === false
        ? DISABLED_HOST_CACHE_TTL_MS
        : HOST_CACHE_TTL_MS,
    );
    return { answered: true, result };
  } catch {
    return { answered: false, result: null };
  }
}

const STOREFRONT_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://connect.facebook.net https://www.googletagmanager.com https://analytics.tiktok.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: https:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https:; frame-src https://www.facebook.com https://www.youtube.com https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; form-action 'self'; report-uri /api/csp-report";

/**
 * Security headers for storefront pages. Framing is denied
 * everywhere except a verified signed theme preview, where
 * only the admin origin that opened the preview (Referer)
 * may frame it — never '*', never an unverified token.
 */
export function applySecurityHeaders(
  response: NextResponse,
  previewAdminOrigin: string | null,
): NextResponse {
  response.headers.set(
    "Content-Security-Policy",
    `${STOREFRONT_CSP}; frame-ancestors ${
      previewAdminOrigin ?? "'none'"
    }`,
  );
  if (previewAdminOrigin) {
    // X-Frame-Options cannot express a cross-origin allowlist;
    // CSP frame-ancestors above is the control for preview.
    response.headers.delete("X-Frame-Options");
  } else {
    response.headers.set("X-Frame-Options", "DENY");
  }
  return response;
}

/**
 * Verify a signed theme-preview token with the backend (the
 * token issuer) and return the admin origin allowed to frame
 * the preview, or null. Fail closed: no token, no Referer,
 * no website verdict, backend error — all deny framing.
 */
async function verifiedPreviewAdminOrigin(
  request: NextRequest,
  resolved: TenantResolvePayload | null,
  normalisedHost: string,
): Promise<string | null> {
  const token = request.nextUrl.searchParams.get("theme_preview");
  const referer = request.headers.get("referer");
  if (!token || !referer || !resolved?.websiteId) return null;
  let adminOrigin: string;
  try {
    adminOrigin = new URL(referer).origin;
  } catch {
    return null;
  }
  const api = (
    process.env.API_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:4000/api"
  ).replace(/\/+$/, "");
  const secret = process.env.INTERNAL_SHARED_SECRET;
  try {
    const response = await fetch(
      `${api}/websites/${encodeURIComponent(resolved.websiteId)}/theme-preview?token=${encodeURIComponent(token)}`,
      {
        headers: {
          "x-tenant-host": normalisedHost,
          ...(secret ? { "x-internal-secret": secret } : {}),
        },
        cache: "no-store",
        signal: AbortSignal.timeout(3_000),
      },
    );
    return response.ok ? adminOrigin : null;
  } catch {
    return null;
  }
}

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Host is the address the proxy was actually reached on. x-forwarded-host is
  // deliberately NOT used here: it is client-controllable unless the edge
  // overwrites it, and a spoofed value could bounce a visitor to another
  // tenant's canonical host.
  const host = request.headers.get("host") ?? "";
  const normalisedHost = normaliseHost(host);
  const config = readDomainConfig();
  const baseResolution = resolveBaseDomainAlias(host, config);
  const exempt = isAliasExempt(pathname);

  // Production verdict canonical wins over local env alias
  // (non-default website fallback host canonical differs).
  if (
    baseResolution?.isAlias &&
    !exempt &&
    process.env.NODE_ENV !== "production"
  ) {
    const redirect = aliasRedirectTarget(host, pathname, search, config, {
      protocol: request.nextUrl.protocol,
      port: redirectPort(request),
    });
    if (redirect) {
      const response = NextResponse.redirect(redirect, 301);
      // Belt-and-braces with the 301: an alias must never be indexed, even
      // if a crawler records the redirect response itself.
      response.headers.set("X-Robots-Tag", "noindex");
      return response;
    }
  }

  let resolved: TenantResolvePayload | null = null;

  if (!exempt) {
    if (!baseResolution) {
      // Platform/base hosts are not storefronts. Serving them here would render
      // an empty tenant shell on www/api/cname and hide a routing mistake.
      if (isBaseOrPlatformHost(host, config)) return notFoundHost();

      const lookup = await lookupTenantHost(normalisedHost);
      resolved = lookup.result;
      if (lookup.answered && !resolved) return notFoundHost();
    } else if (process.env.NODE_ENV === "production") {
      // Base-domain hosts resolve locally; the registry lookup only supplies
      // the tenant id for cache tags. A stale registry must not 404 a valid
      // base host, so a 404 here is ignored.
      resolved = (await lookupTenantHost(normalisedHost)).result;
    }
  }

  // Authoritative canonicalisation: the backend verdict (which follows the
  // PLATFORM domain config, synced from the console) outranks the local
  // env config. A tenant-domain change via the console therefore redirects
  // old-domain hosts to the new canonical host even before this app is
  // redeployed with new env. The local alias redirect above stays as the
  // fast path for env-known aliases; this covers the rest (including a
  // host the stale env does not know is an alias at all). Exempt paths
  // never reach here with a verdict (no lookup ran for them).
  if (!exempt && resolved) {
    // Website canonical (Phase 2) outranks the tenant canonical: a
    // non-default website's fallback/alias host canonicalises to that
    // website's main host, never the default website's slug host.
    const verdictCanonical =
      resolved.websiteCanonicalHost || resolved.canonicalHost;
    const canonicalRedirect =
      canonicalRedirectTarget(normalisedHost, resolved, pathname, search, {
        protocol: request.nextUrl.protocol,
        port: redirectPort(request),
      }) ||
      (baseResolution?.isAlias &&
      verdictCanonical &&
      normaliseHost(verdictCanonical) !== normalisedHost
        ? `${request.nextUrl.protocol}//${normaliseHost(verdictCanonical)}${pathname}${search}`
        : null);
    if (canonicalRedirect) {
      const response = NextResponse.redirect(
        canonicalRedirect,
        resolved.isRedirect && resolved.redirectStatus === 308 ? 308 : 301,
      );
      response.headers.set("X-Robots-Tag", "noindex");
      return response;
    }
  }

  // Production alias fallback: the verdict carries no canonical host
  // (registry unreachable or pre-Phase-2 backend), so the local env
  // alias redirect still applies — an alias must never serve duplicate
  // content just because the registry lookup failed. A verdict whose
  // canonical host IS this host (website main on an alias base) serves.
  if (
    baseResolution?.isAlias &&
    !exempt &&
    process.env.NODE_ENV === "production" &&
    !resolved?.websiteCanonicalHost &&
    !resolved?.canonicalHost
  ) {
    const redirect = aliasRedirectTarget(host, pathname, search, config, {
      protocol: request.nextUrl.protocol,
      port: redirectPort(request),
    });
    if (redirect) {
      const response = NextResponse.redirect(redirect, 301);
      response.headers.set("X-Robots-Tag", "noindex");
      return response;
    }
  }

  // Storefront add-on gate (Boss domain model 2026-12-09): the main
  // domain is reserved for the storefront. A tenant without the
  // `storefront` feature gets the branded coming-soon placeholder on
  // the root and every storefront page — but landing pages stay
  // public via directory path (/landing/<slug>) on the same domain,
  // with or without a storefront. Only an explicit `false` gates —
  // undefined (a backend predating the field, rollout window) and an
  // unreachable registry (resolved null) both fail open, so tenants
  // WITH the feature see zero change. Admin and POS never pass
  // through this proxy; /api + asset paths are exempt above (landing
  // checkout/order calls ride /api, so they keep working too).
  const isLandingPath =
    pathname === "/landing" || pathname.startsWith("/landing/");
  const websiteUnavailable =
    resolved?.websiteStatus !== undefined &&
    resolved.websiteStatus !== "ACTIVE";
  if (websiteUnavailable && !exempt) {
    return storefrontDisabledResponse(
      resolved?.websiteName || resolved?.tenantName || "",
      true,
    );
  }
  if (resolved?.storefrontEnabled === false && !isLandingPath) {
    return storefrontDisabledResponse(resolved.tenantName || "");
  }

  const aliasNoindex = baseResolution?.isAlias === true;

  // Inject the resolved tenant identity for SSR. serverFetch uses it to
  // namespace Next cache tags (t:<tenantId>:products/config) and forwards
  // x-tenant-host to the backend, which trusts the override only with the
  // internal secret.
  const requestHeaders = new Headers(request.headers);
  // Identity headers are proxy-issued only. Strip any
  // client-supplied copies first, or a visitor could spoof
  // x-website-id/x-tenant-id on a host whose verdict carries
  // none and read another website's cached identity.
  for (const name of [
    "x-tenant-host",
    "x-tenant-id",
    "x-tenant-slug",
    "x-website-id",
    "x-website-canonical-host",
    "x-website-is-default",
    "x-template-id",
    "x-template-version",
  ]) {
    requestHeaders.delete(name);
  }
  if (normalisedHost) requestHeaders.set("x-tenant-host", normalisedHost);
  if (resolved?.tenantId) requestHeaders.set("x-tenant-id", resolved.tenantId);
  if (resolved?.websiteId) requestHeaders.set("x-website-id", resolved.websiteId);
  // Per-website canonical for sitemap/robots/metadata: a non-default
  // website must never inherit the tenant canonical (Phase 8).
  if (resolved?.websiteCanonicalHost)
    requestHeaders.set("x-website-canonical-host", resolved.websiteCanonicalHost);
  if (resolved?.websiteId)
    requestHeaders.set(
      "x-website-is-default",
      resolved.isDefaultWebsite ? "1" : "0",
    );
  if (resolved?.templateId) requestHeaders.set("x-template-id", resolved.templateId);
  if (resolved?.templateVersion)
    requestHeaders.set("x-template-version", resolved.templateVersion);
  const slug = resolved?.slug || baseResolution?.slug;
  if (slug) requestHeaders.set("x-tenant-slug", slug);

  // /api/* requests are rewritten to the backend by next.config
  // (standalone storefronts without Caddy path-routing, incl. the local
  // harness). The rewrite replaces Host with the backend origin, so the
  // backend cannot resolve the tenant from it — it must trust the
  // x-tenant-host override, which it only does together with the internal
  // secret from a private peer. Without this, every tenant API call
  // through the rewrite 403s ("Tenant context is required"). The secret
  // is set here, server-side, by the middleware: the browser never sees
  // it, and it only travels storefront → backend over the private
  // network — the same trust model as serverFetch. (In production Caddy
  // routes /api/* to the backend before the storefront, so the rewrite
  // path is inert there.) Side effect: rewritten browser calls count as
  // internal and are exempt from the backend's adaptive rate limiter,
  // exactly like SSR fetches.
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    const secret = process.env.INTERNAL_SHARED_SECRET;
    if (secret) requestHeaders.set("x-internal-secret", secret);
  }

  // Apply strict CSP only to landing pages.
  // Custom code runs in an opaque-origin sandboxed iframe
  // (components/landing/CustomRenderer.tsx, lib/landing-sandbox.ts) —
  // isolation is the control, and the srcDoc document adds its own
  // stricter CSP (connect-src 'none', form-action 'none'). This parent
  // CSP is defense-in-depth and is inherited by the srcDoc document,
  // so it must stay compatible: inline script/style for Next + the
  // sandbox bridge/custom code, https images/fonts, YouTube embeds.
  // No 'unsafe-eval', no Tailwind CDN, no http: subresources.
  if (pathname.startsWith("/landing/")) {
    const isDev = process.env.NODE_ENV !== "production";
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.cdnfonts.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' data: blob: https:",
      "worker-src 'none'",
      "manifest-src 'self'",
      "frame-ancestors 'none'",
      "font-src 'self' data: https://fonts.gstatic.com https://fonts.cdnfonts.com",
      `connect-src 'self'${isDev ? " ws: wss:" : ""}`,
      "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ");

    const response = NextResponse.next({ request: { headers: requestHeaders } });
    response.headers.set("Content-Security-Policy", csp);
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("X-Frame-Options", "DENY");
    response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    response.headers.set("x-is-landing", "true");
    if (aliasNoindex) response.headers.set("X-Robots-Tag", "noindex");

    // SWU (pricing 2A): one R per page render. The classifier inside
    // recordSwuRender excludes /api + static paths; only resolved
    // tenants count, and metering never breaks the response.
    recordSwuRender(resolved?.tenantId ?? "", pathname);

    return response;
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  if (aliasNoindex) response.headers.set("X-Robots-Tag", "noindex");
  const previewAdminOrigin = await verifiedPreviewAdminOrigin(
    request,
    resolved,
    normalisedHost,
  );
  applySecurityHeaders(response, previewAdminOrigin);
  recordSwuRender(resolved?.tenantId ?? "", pathname);
  return response;
}

export const config = {
  // Everything except Next's own immutable build assets. /api IS included
  // on purpose: the proxy injects x-tenant-host + the internal secret for
  // /api/* requests, which the next.config rewrite needs to carry the
  // tenant to the backend (the rewrite replaces Host with the backend
  // origin). /api stays alias-exempt — no redirect, no registry lookup,
  // no 404 — via ALIAS_EXEMPT_PREFIXES, so including it here only adds
  // the header injection, not host gating.
  matcher: ["/((?!_next|uploads|assets).*)"],
};
