import { resolveTenantHost } from './tenant-host';
import type { TenantRegistryService } from './tenant-registry.service';

/**
 * Public /uploads access rules (enforced in main.ts onRequest, before
 * the static file handler):
 *
 * 1. Sensitive prefixes are NEVER public, on any host:
 *    - `backups/` (legacy local backups),
 *    - `courier-settlement/` (settlement invoice files — financial
 *      documents, read back only through the authenticated service),
 *    - `private-local/` / `private-r2/` (private backup/CV storage),
 *    including their tenant-scoped forms `t/<tenantId>/courier-settlement/…`
 *    (storage.store prefixes new keys with the tenant).
 * 2. Cross-tenant `t/<uuid>/…`: when the request host safely resolves
 *    to a tenant and that tenant is not the one named in the path, the
 *    file is another tenant's media — 404. When the host does not
 *    resolve (platform host, unknown host, registry not yet synced,
 *    direct-IP/CDN fetch) the request is preserved: legacy public
 *    media URLs keep working exactly as before, and only the
 *    sensitive prefixes above are blocked unconditionally.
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
): boolean {
  const segments = collapseSegments(pathname);
  if (segments[0] !== 'uploads') return false;
  const rest = segments.slice(1);
  if (rest.length === 0) return false;

  // Tenant-scoped key: t/<uuid>/…
  if (rest[0] === 't' && rest.length >= 2 && UUID_SEGMENT.test(rest[1])) {
    if (rest.length >= 3 && SENSITIVE_FIRST_SEGMENTS.has(rest[2])) {
      return true;
    }
    if (
      resolvedTenantId &&
      resolvedTenantId.toLowerCase() !== rest[1].toLowerCase()
    ) {
      return true;
    }
    return false;
  }

  return SENSITIVE_FIRST_SEGMENTS.has(rest[0]);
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
