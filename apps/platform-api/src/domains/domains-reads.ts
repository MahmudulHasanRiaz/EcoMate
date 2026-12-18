import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from '../database';

/**
 * Dual-path read context for domains (domains.reads, P2-D; leads.reads
 * pilot pattern). Flag OFF (or deps unwired) = Prisma byte-identical;
 * the coordinator registers the 'domains.reads' closure +
 * 'domains.read' purpose and wires PlatformDatabaseModule +
 * ClosureFlagsModule (registry/purposes/env/module wiring are
 * coordinator-owned — casts below are the TODO markers).
 *
 * Identity: console reads mint an operator context (fail closed when
 * the flag is on and no actor was passed, leads pattern). The edge /
 * TLS / probe / internal / poll surfaces have no operator at all
 * (Caddy, service token, job) — they mint a system context naming the
 * surface, never a fake operator.
 */
export interface DomainActor {
  id: string;
  role: string;
}

export class DomainsReads {
  constructor(
    private readonly platformDb?: PlatformDatabaseService,
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  enabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled('domains.reads')
    );
  }

  /** Operator read; throws when the flag is on but no actor was passed. */
  read<T>(
    actor: DomainActor | undefined,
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
        purpose: 'domains.read',
        operationClass: 'read',
      }),
      fn,
    );
  }

  /** System-surface read (edge/TLS/probe/internal/job): no operator exists. */
  systemRead<T>(
    job: string,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(
      mintSystemContext({
        job,
        purpose: 'domains.read',
        operationClass: 'read',
      }),
      fn,
    );
  }
}
