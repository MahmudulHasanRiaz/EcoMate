import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from '../database';

/**
 * Dual-path read context for features (features.reads, P2-D;
 * leads.reads pilot pattern). Flag OFF (or deps unwired) = Prisma
 * byte-identical; the coordinator registers the 'features.reads'
 * closure + 'features.read' purpose and wires PlatformDatabaseModule
 * + ClosureFlagsModule (registry/purposes/env/module wiring are
 * coordinator-owned — casts below are the TODO markers). Console
 * reads only: fail closed when the flag is on and no actor was
 * passed (leads pattern).
 */
export interface FeatureActor {
  id: string;
  role: string;
}

export class FeaturesReads {
  constructor(
    private readonly platformDb?: PlatformDatabaseService,
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  enabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('features.reads')
    );
  }

  read<T>(
    actor: FeatureActor | undefined,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        'Operator identity is required for this read',
      );
    }
    return this.platformDb!.withPlatform(
      mintOperatorContext({
        operatorId: actor.id,
        role: actor.role as PlatformRole,
        purpose: 'features.read',
        operationClass: 'read',
      }),
      fn,
    );
  }
}
