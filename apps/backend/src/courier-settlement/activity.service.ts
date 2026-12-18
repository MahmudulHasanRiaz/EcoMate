// ── Invoice activity trail (§5, §14.3, §16). Append-only, idempotent per
// (invoiceId, action, dedupeKey) — the unique index makes retries safe.

import { Injectable } from '@nestjs/common';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  CourierSettlementDrizzleRepository,
  courierSettlementDrizzleRead,
  courierSettlementDrizzleWrite,
} from './courier-settlement-drizzle.repository';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

import type { CourierSettlementActivityAction } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface ActivityInput {
  invoiceId: string;
  action: CourierSettlementActivityAction;
  actor?: string | null;
  detail?: Record<string, unknown>;
  dedupeKey?: string | null;
}

@Injectable()
export class CourierSettlementActivityService {
  private readonly drizzleReads?: CourierSettlementDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CourierSettlementDrizzleRepository(database)
      : undefined;
  }

  /** Record an activity; a repeat with the same dedupeKey is a no-op. */
  async record(input: ActivityInput) {
    // Packet19-D 'courier-settlement.writes' (flag OFF): standalone
    // append, never inside a Prisma tx at any call site.
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    if (drizzle) {
      return drizzle.repository.recordActivity(drizzle.tenantId, input);
    }
    try {
      return await this.prisma.courierSettlementActivity.create({
        data: {
          invoiceId: input.invoiceId,
          action: input.action,
          actor: input.actor ?? null,
          detail: (input.detail ?? {}) as never,
          dedupeKey: input.dedupeKey ?? null,
        },
      });
    } catch (e: unknown) {
      if (isUniqueViolation(e)) return null; // idempotent replay
      throw e;
    }
  }

  async list(invoiceId: string) {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    if (drizzle) {
      return drizzle.repository.listActivity(drizzle.tenantId, invoiceId);
    }
    // Packet54-G shadow (OFF): activity list dual-read compare;
    // settlement import/finalize/accounting never dual-executed.
    const prismaLeg = () =>
      this.prisma.courierSettlementActivity.findMany({
        where: { invoiceId },
        orderBy: { timestamp: 'asc' },
      });
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    return (
      (await shadowReadOrNull(
        this.shadow,
        'courier-settlement.reads',
        tenantId,
        prismaLeg,
        repo && tenantId ? () => repo.listActivity(tenantId, invoiceId) : null,
      )) ?? (await prismaLeg())
    );
  }
}

function isUniqueViolation(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { code?: string }).code === 'P2002'
  );
}
