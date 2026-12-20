import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import type { FeatureActor } from './features-reads';

/**
 * Dual-path write context for features (features.writes, P4-D).
 * Flag OFF (or deps unwired) = Prisma byte-identical; the
 * coordinator registers the 'features.writes' closure +
 * 'features.write' purpose (write opclass; operator roles
 * SUPERADMIN/BILLING — the features controller guard) and env
 * companions (registry/purposes/env are coordinator-owned, hence
 * the `as never` casts, settings.reads precedent).
 *
 * Console-only surface: fail closed when the flag is on and no
 * {id, role} actor was threaded (a bare actorId string is not an
 * identity the facade can mint). Audit descriptor lands in the
 * same tx, fail-closed (D1); AuditService.record is skipped on
 * the SQL path so exactly the Prisma-path audit rows land.
 */
export type FeatureWriteActor = FeatureActor | string | undefined;

export class FeaturesWrites {
  constructor(
    private readonly platformDb?: PlatformDatabaseService,
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  enabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('features.writes' as never)
    );
  }

  write<T>(
    actor: FeatureWriteActor,
    fn: (tx: PlatformTx) => Promise<T>,
    audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  ): Promise<T> {
    if (!actor || typeof actor === 'string' || !actor.id || !actor.role) {
      throw new BadRequestException(
        'Operator identity with role is required for this write',
      );
    }
    return this.platformDb!.withPlatform(
      mintOperatorContext({
        operatorId: actor.id,
        role: actor.role as PlatformRole,
        purpose: 'features.write' as never,
        operationClass: 'write',
      }),
      fn,
      { audit },
    );
  }
}
