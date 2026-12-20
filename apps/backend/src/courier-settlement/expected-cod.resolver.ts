// ── expectedCod resolver (PRD §2.1, §2.3) — DB adaptor over the pure function.
//
// Loads the minimum facts (paymentOptionType, total, trashedAt, status name,
// cash Payment rows) then delegates to the pure `expectedCod`. Divergence
// between the cash-payment sum and Order.total is surfaced as a flag; the
// caller turns it into the YELLOW `EXPECTED_COD_DIVERGENCE` exception.

import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CourierSettlementPinnedDrizzleRepository,
  CourierSettlementPinnedClient,
} from './courier-settlement-pinned-drizzle.repository';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  expectedCod,
  type ExpectedCodResult,
  type ExpectedCodOrderInput,
} from './economics';

export type { ExpectedCodResult } from './economics';

@Injectable()
export class ExpectedCodResolver {
  private pinnedRepo?: CourierSettlementPinnedDrizzleRepository;
  private pinnedClient(): any {
    if (!this.pinnedRepo) {
      const database =
        (this as any).pinnedDatabase ?? (this as any).database;
      if (database)
        this.pinnedRepo = new CourierSettlementPinnedDrizzleRepository(database);
    }
    return CourierSettlementPinnedClient(this.pinnedRepo, this.legacyClient);
  }

  constructor(
    private readonly legacyClient: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private readonly pinnedDatabase?: DatabaseService,
  ) {}

  async resolveForOrder(orderId: string): Promise<ExpectedCodResult | null> {
    const order = await this.pinnedClient().order.findFirst({
      where: { id: orderId },
      select: {
        paymentOptionType: true,
        paymentStatus: true,
        trashedAt: true,
        total: true,
        courierStatus: true,
        status: { select: { name: true } },
        payments: { select: { amount: true, gatewayCode: true, status: true, appliedCreditAmount: true } },
      },
    });
    if (!order) return null;
    return this.resolveFromLoaded({
      paymentOptionType: order.paymentOptionType,
      paymentStatus: (order as { paymentStatus?: string | null }).paymentStatus ?? null,
      trashedAt: order.trashedAt,
      statusName: order.status?.name ?? null,
      // Task 10: approval_pending never settles — the raw courier status rides
      // into expectedCod so unsettled rows yield 0.
      courierStatus: (order as { courierStatus?: string | null }).courierStatus ?? null,
      total: toNumber(order.total),
      payments: order.payments.map((p) => ({
        amount: toNumber(p.amount),
        gatewayCode: p.gatewayCode,
        status: String(p.status),
        appliedCreditAmount: toNumber((p as { appliedCreditAmount?: unknown }).appliedCreditAmount),
      })),
    });
  }

  /** Pure adapter — usable from bulk paths that already loaded the facts. */
  resolveFromLoaded(order: ExpectedCodOrderInput): ExpectedCodResult {
    return expectedCod(order);
  }
}

function toNumber(value: unknown): number {
  if (value == null) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}