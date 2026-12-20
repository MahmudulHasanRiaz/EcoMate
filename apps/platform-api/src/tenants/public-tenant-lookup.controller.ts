import { Controller, Get, NotFoundException, Param, ParseUUIDPipe } from '@nestjs/common';
import { InjectPlatformDatabase, PlatformDatabaseService, mintSystemContext, type PlatformPurpose } from '../database';

import { publicTenantHostRow } from './tenants.drizzle';

/**
 * Packing v1 — public tenant-host lookup.
 *
 * `GET /api/public/tenants/:id/host` → `{ id, slug, name, host }`.
 * No auth, no PII — a tenant host is public DNS info. The Flutter app
 * needs this because after org pick it only knows the org id (which IS
 * the tenant UUID); the tenant host is not derivable from it.
 *
 * Host resolution, in order: the primary TenantDomain with status
 * VERIFIED/ACTIVE → any VERIFIED/ACTIVE domain → 404 (never guess
 * `<slug>.faah.net`). Follows the existing public-endpoint pattern
 * (PublicAuthModeController, `@Controller('public')`, no guards).
 *
 * Packet27-B dual-path (tenants.reads closure, flag OFF = Prisma
 * byte-identical): SYSTEM public identity (D2, plans.public-read
 * precedent) — purpose 'tenants.public-read', job
 * 'public-tenant-host'. COORDINATOR registers purpose (roles [],
 * system jobs ['public-tenant-host'], default 'read', classes
 * ['read']) before flag ON; the registration guard below keeps
 * Prisma until then — fail-to-Prisma, never a mint throw.
 */
@Controller('public')
export class PublicTenantLookupController {
  constructor(
    
    
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    
  ) {}

  

  @Get('tenants/:id/host')
  async getTenantHost(@Param('id', ParseUUIDPipe) id: string) {
    const { tenant, host } = await this.platformDb!.withPlatform(
      mintSystemContext({
        job: 'public-tenant-host',
        purpose: 'tenants.public-read' as PlatformPurpose,
        operationClass: 'read',
        tenantIds: [id],
      }),
      (tx) => publicTenantHostRow(tx, id),
    );
    if (!tenant) throw new NotFoundException('Tenant not found');
    if (!host) throw new NotFoundException('Tenant has no usable host');
    return { id: tenant.id, slug: tenant.slug, name: tenant.name, host };
  }
}
