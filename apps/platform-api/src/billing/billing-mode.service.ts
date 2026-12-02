import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import { isMeterKey } from '../pricing/pricing-document';

/**
 * Prepaid/postpaid billing mode (amendment §3.0, 2C).
 *
 * ALL pricing is PREPAID by default — the customer pays first and uses
 * against paid quota; when quota ends, they pay again to use more.
 * Postpaid (use first, invoice later) is a SPECIAL EXCEPTION, granted
 * per-tenant/per-metric by an operator for specific clients only.
 *
 * A PostpaidGrant row is the only thing that makes a meter postpaid:
 * no row — or a revoked row — means prepaid. The grant is the single
 * read path for every postpaid decision (mid-cycle invoices, the
 * recovery ladder, the ceiling check); nothing else in the codebase
 * may decide "postpaid" on its own.
 */
@Injectable()
export class BillingModeService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
  ) {}

  /** True when the tenant has an ACTIVE (unrevoked) postpaid grant for the meter (or '*'). */
  async isPostpaid(tenantId: string, metric: string): Promise<boolean> {
    const grants = await this.prisma.postpaidGrant.findMany({
      where: {
        tenantId,
        revokedAt: null,
        OR: [{ metric }, { metric: '*' }],
      },
      select: { id: true },
    });
    return grants.length > 0;
  }

  async listGrants(tenantId?: string) {
    return this.prisma.postpaidGrant.findMany({
      where: tenantId ? { tenantId } : {},
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Grant a postpaid exception for one tenant + one meter. A revoked
   * grant for the same pair is reactivated (not duplicated — the
   * [tenantId, metric] pair is unique). An already-active grant is a
   * 409: granting twice must never create a second live exception.
   */
  async grant(
    tenantId: string,
    metric: string,
    grantedById?: string,
    reason?: string,
  ) {
    if (metric !== '*' && !isMeterKey(metric)) {
      throw new BadRequestException(
        `Unknown meter "${metric}" — grant a known meter key or "*"`,
      );
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const existing = await this.prisma.postpaidGrant.findUnique({
      where: { tenantId_metric: { tenantId, metric } },
    });
    if (existing && !existing.revokedAt) {
      throw new ConflictException(
        `Tenant already has an active postpaid grant for "${metric}"`,
      );
    }
    const grant = existing
      ? await this.prisma.postpaidGrant.update({
          where: { id: existing.id },
          data: {
            revokedAt: null,
            revokedById: null,
            grantedById: grantedById ?? existing.grantedById,
            reason: reason ?? existing.reason,
          },
        })
      : await this.prisma.postpaidGrant.create({
          data: {
            tenantId,
            metric,
            grantedById: grantedById ?? null,
            reason: reason ?? null,
          },
        });
    await this.audit.record({
      actorId: grantedById,
      tenantId,
      action: 'billing.postpaid.granted',
      entity: 'PostpaidGrant',
      entityId: grant.id,
      after: { metric, reason: reason ?? null },
    });
    return grant;
  }

  /** Revoke a postpaid grant — the meter returns to prepaid at once. */
  async revoke(tenantId: string, metric: string, revokedById?: string) {
    const existing = await this.prisma.postpaidGrant.findUnique({
      where: { tenantId_metric: { tenantId, metric } },
    });
    if (!existing || existing.revokedAt) {
      throw new NotFoundException(
        `No active postpaid grant for "${metric}" on this tenant`,
      );
    }
    const grant = await this.prisma.postpaidGrant.update({
      where: { id: existing.id },
      data: { revokedAt: new Date(), revokedById: revokedById ?? null },
    });
    await this.audit.record({
      actorId: revokedById,
      tenantId,
      action: 'billing.postpaid.revoked',
      entity: 'PostpaidGrant',
      entityId: grant.id,
      after: { metric },
    });
    return grant;
  }
}
