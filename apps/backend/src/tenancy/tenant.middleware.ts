import { Injectable, NestMiddleware } from '@nestjs/common';
import { runWithTenant } from './tenant-context';
import { resolveTenantHost } from './tenant-host';
import { TenantRegistryService } from './tenant-registry.service';
import { isInternalRequest } from '../common/rate-limit/internal-request';

@Injectable()
export class TenantMiddleware implements NestMiddleware {
  constructor(private readonly registry: TenantRegistryService) {}

  use(req: any, res: any, next: () => void): void {
    // Browser apps resolve the tenant from the Host they were served on. The
    // x-tenant-host override exists only for server-to-server SSR calls whose
    // API origin differs from the tenant host — it is trusted only when the
    // request also carries the internal shared secret from a private peer.
    // Without that check any client could pick another tenant's RLS context
    // with one header.
    const forwardedHost = req.headers?.['x-tenant-host'];
    const hostHeader = isInternalRequest(req)
      ? forwardedHost ?? req.headers?.host
      : req.headers?.host;
    const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
    if (!host) {
      next();
      return;
    }

    const resolution = resolveTenantHost(
      host,
      this.registry.getDomainConfig(),
    );

    if (resolution.kind === 'tenant') {
      const tenant = this.registry.resolveBySlug(resolution.slug);
      if (tenant) {
        // Non-canonical base-domain hosts are aliases: never index them, even
        // for the non-HTML surfaces the backend serves directly (uploads and
        // API responses).
        if (resolution.isAlias && typeof res?.header === 'function') {
          res.header('X-Robots-Tag', 'noindex');
        }
        // Stash for the structured access log: the Fastify onResponse hook
        // runs outside this ALS scope, so it reads the id off the request.
        (req as any).tenantId = tenant.id;
        runWithTenant(
          {
            tenantId: tenant.id,
            slug: tenant.slug,
            status: tenant.status,
            baseDomain: resolution.baseDomain,
            canonicalHost: resolution.canonicalHost,
            isAlias: resolution.isAlias,
            isSystem: tenant.isSystem === true,
          },
          next,
        );
        return;
      }
    }

    if (resolution.kind === 'custom') {
      const tenant = this.registry.resolveByHost(host);
      if (tenant) {
        const normalised = String(host).trim().toLowerCase().replace(/:\d+$/, '');
        const isRedirect = (tenant.redirectHosts ?? []).includes(normalised);
        if (isRedirect && typeof res?.header === 'function') {
          res.header('X-Robots-Tag', 'noindex');
        }
        // Stash for the structured access log (see above).
        (req as any).tenantId = tenant.id;
        runWithTenant(
          {
            tenantId: tenant.id,
            slug: tenant.slug,
            status: tenant.status,
            canonicalHost:
              isRedirect && tenant.mainHost ? tenant.mainHost : normalised,
            isAlias: isRedirect,
            isSystem: tenant.isSystem === true,
          },
          next,
        );
        return;
      }
    }

    // Local development and maintenance routes have no tenant host. Keep a
    // single-tenant bridge, but never allow an unmatched host in production.
    const defaultTenantId = process.env.DEFAULT_TENANT_ID;
    if (defaultTenantId && process.env.NODE_ENV !== 'production') {
      // Stash for the structured access log (see above).
      (req as any).tenantId = defaultTenantId;
      runWithTenant(
        {
          tenantId: defaultTenantId,
          slug: process.env.DEFAULT_TENANT_SLUG || 'default',
          status: 'active',
        },
        next,
      );
      return;
    }

    // Unknown tenant hosts are handled by the route-level not-found response.
    next();
  }
}
