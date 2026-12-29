import { NextResponse, type NextRequest } from "next/server";
import { publicPathToThemeRoute, resolveHost, type HostResolution } from "./core/routing";

// Spike stand-in for the production registry resolve (Rust /tenants/resolve):
// host -> tenant+website+theme. x-spike-theme header overrides for local
// measurement only; production takes theme from the website record/document.
const REGISTRY = new Map<string, HostResolution>([
  ["aurora.example", { tenantId: "t1", websiteId: "main", themeId: "aurora", disabled: false }],
  ["bazaar.example", { tenantId: "t1", websiteId: "second", themeId: "bazaar", disabled: false }],
]);
const CACHE = new Map<string, HostResolution>();

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (pathname.startsWith("/api/") || pathname.startsWith("/_next/")) return NextResponse.next();
  // Internal theme routes are never public URLs.
  if (pathname.startsWith("/theme-internal/")) return new NextResponse("Not found", { status: 404 });
  if (pathname.startsWith("/dyn-internal")) {
    // Method-C comparison route, measurement only.
    return req.headers.get("x-spike-dyn") === "1" ? NextResponse.next() : new NextResponse("Not found", { status: 404 });
  }
  const host = req.headers.get("host") ?? "";
  const override = req.headers.get("x-spike-theme");
  let themeId: string | undefined;
  if (override) themeId = override;
  else {
    const r = resolveHost(host, { registry: REGISTRY, cache: CACHE });
    if (r.status !== 200) return new NextResponse(r.status === 503 ? "Service unavailable" : "Not found", { status: r.status });
    themeId = r.resolution?.themeId;
  }
  if (!themeId) return new NextResponse("Not found", { status: 404 });
  const target = publicPathToThemeRoute(pathname, themeId);
  if (!target) return new NextResponse("Not found", { status: 404 });
  const url = req.nextUrl.clone();
  url.pathname = target;
  const res = NextResponse.rewrite(url);
  res.headers.set("x-spike-theme-resolved", themeId);
  return res;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
