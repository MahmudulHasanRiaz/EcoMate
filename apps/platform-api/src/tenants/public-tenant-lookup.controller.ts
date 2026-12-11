import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
} from '@nestjs/common';
import { PlatformPrismaService } from '../prisma/prisma.service';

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
 */
@Controller('public')
export class PublicTenantLookupController {
  constructor(private readonly prisma: PlatformPrismaService) {}

  @Get('tenants/:id/host')
  async getTenantHost(@Param('id', ParseUUIDPipe) id: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
      select: { id: true, slug: true, name: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');

    // Primary first, then any usable domain, oldest first for stability.
    const domain = await this.prisma.tenantDomain.findFirst({
      where: {
        tenantId: id,
        status: { in: ['VERIFIED', 'ACTIVE'] },
      },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      select: { host: true },
    });
    if (!domain) throw new NotFoundException('Tenant has no usable host');

    return {
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      host: domain.host,
    };
  }
}
