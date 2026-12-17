import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import type { DomainActor } from './domains-reads';

/**
 * Dual-path write context for domains (domains.writes, P4-D).
 * Flag OFF (or deps unwired) = Prisma byte-identical; the
 * coordinator registers the 'domains.writes' closure +
 * 'domains.write' purpose (write opclass; operator roles
 * SUPERADMIN/BILLING/SUPPORT — the tenants/domains-admin guards)
 * and env companions (registry/purposes/env are coordinator-owned,
 * hence the `as never` casts, settings.reads precedent).
 *
 * Identity: console callers must thread {id, role}; the internal
 * (tenant-backend service-token) surface has no operator and mints
 * a system context naming the surface, never a fake operator (D2).
 * A bare actorId string (legacy tenants-controller threading) fails
 * closed when the flag is on — role must be threaded before flip.
 * Audit: descriptor is inserted by the facade in the same tx,
 * fail-closed (D1); the Prisma path's AuditService.record call is
 * skipped on the SQL path so exactly one audit row lands.
 */
export type DomainWriteActor = DomainActor | string | undefined;

export class DomainsWrites {
  constructor(
    private readonly platformDb?: PlatformDatabaseService,
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  enabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('domains.writes' as never)
    );
  }

  write<T>(
    actor: DomainWriteActor,
    tenantId: string,
    job: string,
    fn: (tx: PlatformTx) => Promise<T>,
    audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  ): Promise<T> {
    if (typeof actor === 'string') {
      throw new BadRequestException(
        'Operator identity with role is required for this write',
      );
    }
    const ctx = actor
      ? mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: 'domains.write' as never,
          operationClass: 'write',
          tenantIds: [tenantId],
        })
      : mintSystemContext({
          job,
          purpose: 'domains.write' as never,
          operationClass: 'write',
          tenantIds: [tenantId],
        });
    return this.platformDb!.withPlatform(ctx, fn, { audit });
  }
}
