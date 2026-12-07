import { resolveTenantHost } from './tenant-host';
import type { TenantRegistryService } from './tenant-registry.service';

/**
 * Public /uploads access rules (enforced in main.ts onRequest, before
 * the static file handler). Slice 2 — signed URLs only:
 *
 * Files are served ONLY through the /api/files delivery endpoint
 * (stable `/api/files?key=…` URLs + HMAC/SigV4 signed URLs). The
 * static /uploads tree serves NOTHING by default any more:
 *
 * 1. New hierarchy (`tenants/…`, `platform/…`) is NEVER served here.
 * 2. Legacy tenant keys (`t/<uuid>/…`) and legacy flat keys are
 *    served ONLY inside the explicit migration window
 *    (`STORAGE_LEGACY_PUBLIC_UPLOADS=true`, default off) — and then
 *    only under the old rules below. After the re-key backfill the
 *    window closes and /uploads serves nothing at all.
 * 3. Sensitive prefixes are NEVER public, on any host, window or not:
 *    - `backups/` (legacy local backups),
 *    - `courier-settlement/` (settlement invoice files — financial
 *      documents, read back only through the authenticated service),
 *    - `private-local/` / `private-r2/` (private backup/CV storage),
 *    including their tenant-scoped forms `t/<tenantId>/courier-settlement/…`.
 * 4. Inside the migration window, cross-tenant `t/<uuid>/…`: when the
 *    request host safely resolves to a tenant and that tenant is not
 *    the one named in the path, the file is another tenant's media —
 *    404. When the host does not resolve, the legacy public-media
 *    behaviour is preserved for the window only.
 */

const UUID_SEGMENT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SENSITIVE_FIRST_SEGMENTS = new Set([
  'backups',
  'courier-settlement',
  'private-local',
  'private-r2',
]);

/** Lexically collapse `.`/`..`/duplicate separators so an encoded
 *  `/uploads/t/<id>/../courier-settlement/x` cannot slip past the
 *  prefix checks while the static handler serves the resolved path. */
function collapseSegments(pathname: string): string[] {
  const out: string[] = [];
  for (const raw of pathname.replace(/\\/g, '/').split('/')) {
    if (!raw || raw === '.') continue;
    if (raw === '..') {
      out.pop();
      continue;
    }
    out.push(raw);
  }
  return out;
}

export function uploadsAccessDenied(
  pathname: string,
  resolvedTenantId: string | null,
  opts: { legacyPublicUploadsEnabled?: boolean } = {},
): boolean {
  const segments = collapseSegments(pathname);
  if (segments[0] !== 'uploads') return false;
  const rest = segments.slice(1);
  if (rest.length === 0) return false;

  // New hierarchy is never statically served — only /api/files serves it.
  if (rest[0] === 'tenants' || rest[0] === 'platform') return true;

  // Tenant-scoped legacy key: t/<uuid>/…
  if (rest[0] === 't' && rest.length >= 2 && UUID_SEGMENT.test(rest[1])) {
    if (rest.length >= 3 && SENSITIVE_FIRST_SEGMENTS.has(rest[2])) {
      return true;
    }
    // Outside the migration window even the owning tenant's legacy
    // keys are not served here — /api/files serves them instead.
    if (!opts.legacyPublicUploadsEnabled) return true;
    if (
      resolvedTenantId &&
      resolvedTenantId.toLowerCase() !== rest[1].toLowerCase()
    ) {
      return true;
    }
    return false;
  }

  if (SENSITIVE_FIRST_SEGMENTS.has(rest[0])) return true;

  // Legacy flat keys (incl. flat derivatives/): migration window only.
  return !opts.legacyPublicUploadsEnabled;
}

/**
 * Resolve the tenant a request host belongs to, mirroring
 * TenantMiddleware (tenant slug hosts + verified custom hosts).
 * Returns null when the host does not safely resolve to a tenant —
 * callers then preserve legacy public-media behaviour.
 */
export function resolveUploadsTenantId(
  registry: Pick<
    TenantRegistryService,
    'getDomainConfig' | 'resolveBySlug' | 'resolveByHost'
  >,
  host: string | undefined,
): string | null {
  if (!host) return null;
  try {
    const resolution = resolveTenantHost(host, registry.getDomainConfig());
    if (resolution.kind === 'tenant') {
      return registry.resolveBySlug(resolution.slug)?.id ?? null;
    }
    if (resolution.kind === 'custom') {
      return registry.resolveByHost(host)?.id ?? null;
    }
    return null;
  } catch {
    return null;
  }
}
