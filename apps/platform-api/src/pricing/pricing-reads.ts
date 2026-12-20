import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from '../database';

/**
 * Dual-path read context for pricing (pricing.reads, P2-D; leads.reads
 * pilot pattern), shared by the pricing services whose console reads
 * convert in this packet (add-ons, rate-card, commercial-config,
 * pricing, purchases). Flag OFF (or deps unwired) = Prisma
 * byte-identical; the coordinator registers the 'pricing.reads'
 * closure + 'pricing.read' purpose and wires PlatformDatabaseModule +
 * ClosureFlagsModule (registry/purposes/env/module wiring are
 * coordinator-owned — casts below are the TODO markers).
 *
 * Identity: console reads mint an operator context (fail closed when
 * the flag is on and no actor was passed, leads pattern). Mixed-
 * caller reads (margin engine calls getEffectiveConfig/getEffective
 * with no actor) use useSql(): no actor = stay on Prisma rather than
 * breaking system callers or minting a fake operator.
 */
export interface PricingActor {
  id: string;
  role: string;
}

export class PricingReads {
  constructor(
    private readonly platformDb?: PlatformDatabaseService,
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  enabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('pricing.reads')
    );
  }

  /** Mixed-caller gate: SQL only when an operator actor is present. */
  useSql(actor?: PricingActor): boolean {
    return !!(actor?.id && actor?.role && this.enabled());
  }

  read<T>(
    actor: PricingActor | undefined,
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
        purpose: 'pricing.read',
        operationClass: 'read',
      }),
      fn,
    );
  }
}
