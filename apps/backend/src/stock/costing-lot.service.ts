import { Injectable, BadRequestException, Logger, Optional, Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, CostingLotConsumptionType } from '@prisma/client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import {
  StockDrizzleRepository,
  selectStockCostingRestorable,
  selectStockReads,
} from './stock-drizzle.repository';
import {
  StockCostingShortfallError,
  StockWriteDrizzleRepository,
  selectStockWrite,
} from './stock-write-drizzle.repository';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';

/**
 * The costing lots at a location do not cover the requested movement.
 *
 * Distinguished from a plain BadRequestException so a caller can tell a COST
 * problem (no cost basis for the movement) apart from a STOCK problem (not
 * enough units), and react differently — e.g. a transfer marks the movement
 * PARTIAL instead of treating it as an ordinary validation failure.
 */
export class CostingLotShortfallError extends BadRequestException {
  readonly productId: string;
  readonly variantId: string | null;
  readonly warehouseId: string;
  readonly requested: number;
  readonly consumed: number;
  readonly shortfall: number;
  readonly referenceType: string;
  readonly referenceId: string;

  constructor(details: {
    productId: string;
    variantId: string | null;
    warehouseId: string;
    requested: number;
    consumed: number;
    shortfall: number;
    referenceType: string;
    referenceId: string;
    type: CostingLotConsumptionType;
  }) {
    super(
      `Insufficient costing lots for product ${details.productId}` +
        `${details.variantId ? ` variant ${details.variantId}` : ''} at warehouse ${details.warehouseId}: ` +
        `requested ${details.requested}, costed ${details.consumed}, ` +
        `${details.shortfall} unit(s) have no cost basis. ` +
        `Reference ${details.referenceType}:${details.referenceId}. ` +
        `Receive or re-cost the missing quantity before moving stock.`,
    );
    this.name = 'CostingLotShortfallError';
    this.productId = details.productId;
    this.variantId = details.variantId;
    this.warehouseId = details.warehouseId;
    this.requested = details.requested;
    this.consumed = details.consumed;
    this.shortfall = details.shortfall;
    this.referenceType = details.referenceType;
    this.referenceId = details.referenceId;
  }
}

@Injectable()
export class CostingLotService {
  private readonly logger = new Logger(CostingLotService.name);
  private readonly drizzleReads?: StockDrizzleRepository;
  private readonly drizzleWrites?: StockWriteDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Drizzle read path (packet10, 'stock.reads', flag-off);
    // @Optional appended params keep manual constructions on
    // Prisma (fail-to-Prisma). FIFO claim/restore writes and
    // their reads stay on Prisma — see repository header.
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet63-G shadow (OFF): restorable-quantity dual-read
    // compare only; StockModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new StockDrizzleRepository(database)
      : undefined;
    this.drizzleWrites = database
      ? new StockWriteDrizzleRepository(database)
      : undefined;
  }

  private drizzleRead() {
    return selectStockReads(this.flags, this.drizzleReads);
  }

  /** Packet23 'stock.costing-fifo', standalone forms only;
   *  caller-tx FIFO/restore stays Prisma (owning closure). */
  private drizzleWrite() {
    return selectStockWrite(
      this.flags,
      this.drizzleWrites,
      'stock.costing-fifo',
      getTenantContext()?.tenantId,
      requireTenantId,
    );
  }

  private rethrowShortfall(err: unknown, type: CostingLotConsumptionType): never {
    if (err instanceof StockCostingShortfallError) {
      throw new CostingLotShortfallError({
        productId: err.productId,
        variantId: err.variantId,
        warehouseId: err.warehouseId,
        requested: err.requested,
        consumed: err.consumed,
        shortfall: err.shortfall,
        referenceType: err.referenceType,
        referenceId: err.referenceId,
        type,
      });
    }
    throw err;
  }

  /**
   * Warehouse-scoped FIFO deduction. Returns lots consumed in order.
   * Creates CostingLotConsumption records for each lot consumed.
   *
   * THROWS on a shortfall. A partial consumption means part of the movement has
   * NO cost basis: stock has moved but its valuation has not, so any caller that
   * continued would complete the movement with understated valuation. Failing
   * loudly lets the caller's transaction roll the movement back (or mark the
   * movement partial) instead of silently losing cost lineage. Pass
   * `allowShortfall: true` only for callers that deliberately tolerate a
   * movement without cost basis.
   */
  async consumeFIFO(params: {
    productId: string;
    variantId: string | null;
    warehouseId: string;
    quantity: number;
    type: CostingLotConsumptionType;
    referenceType: string;
    referenceId: string;
    tx?: Prisma.TransactionClient;
    allowShortfall?: boolean;
  }): Promise<{ lotId: string; quantity: number; unitCost: Prisma.Decimal }[]> {
    if (!params.tx) {
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        try {
          return await drizzle.repository.consumeFifo(drizzle.tenantId, params);
        } catch (err) {
          this.rethrowShortfall(err, params.type);
        }
      }
    }
    const { consumed, remaining } = await this.claimFIFO(params, false);
    if (remaining > 0) {
      this.logShortfall(params, remaining, 0);
      if (!params.allowShortfall) {
        throw new CostingLotShortfallError({
          productId: params.productId,
          variantId: params.variantId ?? null,
          warehouseId: params.warehouseId,
          requested: params.quantity,
          consumed: params.quantity - remaining,
          shortfall: remaining,
          referenceType: params.referenceType,
          referenceId: params.referenceId,
          type: params.type,
        });
      }
    }
    return consumed;
  }

  /**
   * Aggregate consume: multiple allocations from same lot are aggregated
   * into a single CostingLotConsumption record. Shortfall is logged at
   * ERROR and tolerated (partial consumption returned), as before.
   */
  async consumeFIFOAggregated(params: {
    productId: string;
    variantId: string | null;
    warehouseId: string;
    quantity: number;
    type: CostingLotConsumptionType;
    referenceType: string;
    referenceId: string;
    tx?: Prisma.TransactionClient;
  }): Promise<{ lotId: string; quantity: number; unitCost: Prisma.Decimal }[]> {
    if (!params.tx) {
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        return drizzle.repository.consumeFifoAggregated(drizzle.tenantId, params);
      }
    }
    const { consumed, remaining } = await this.claimFIFO(params, true);
    if (remaining > 0) {
      this.logShortfall(params, remaining, 0);
    }
    return consumed;
  }

  /**
   * Single-statement FIFO claim (Round 4, 2026-12-09).
   *
   * Replaces the old 3-queries-per-lot loop (findFirst + guarded updateMany
   * + consumption create) with ONE statement per pass of up to 128 lots:
   *
   *   candidates: oldest open lots for product+variant+warehouse
   *               (receivedAt, createdAt, id — id only breaks exact ties,
   *               which were previously unspecified), window-summed so only
   *               the lots needed to cover the quantity are locked;
   *   locked:     those rows FOR UPDATE in FIFO order. Deliberately NOT
   *               SKIP LOCKED: skipping a locked oldest lot would consume
   *               a newer lot and change COGS — strict FIFO must wait.
   *               Locking in the same FIFO order for every consumer is
   *               what prevents deadlocks between concurrent deductions;
   *   claims:     quantities recomputed from the FRESH remainingQty seen
   *               after the lock wait (a concurrent consumer may have
   *               drained a candidate between snapshot and lock), so the
   *               claim never goes negative and never false-shortfalls
   *               while later lots still hold stock;
   *   updated + inserted: decrement and consumption rows in the same
   *               statement (atomic even without a caller transaction).
   *               Aggregated mode upserts on the
   *               (referenceType, referenceId, costingLotId, type) unique
   *               key; plain mode inserts, preserving the old unique-
   *               violation behaviour for a repeated reference+lot.
   *
   * A pass that claims less than requested repeats for the remainder
   * (needed lots were drained concurrently, or >128 lots span the
   * deduction). Every pass either fulfils, drains at least one lot, or
   * finds no candidates, so it terminates; the pass cap only guards
   * against pathological drain/refill livelock, after which the caller
   * sees the same shortfall path as a genuine lack of lots. A retry can
   * never re-claim a lot from an earlier pass of the same call: a
   * partially claimed lot means the request was fulfilled.
   *
   * Tenant isolation is the existing RLS policy on the tenant-scoped
   * client (same as the Prisma queries this replaces, which also carried
   * no explicit tenantId); consumption tenant_id comes from the column
   * default, exactly as the old create() relied on.
   */
  private async claimFIFO(
    params: {
      productId: string;
      variantId: string | null;
      warehouseId: string;
      quantity: number;
      type: CostingLotConsumptionType;
      referenceType: string;
      referenceId: string;
      tx?: Prisma.TransactionClient;
    },
    aggregated: boolean,
  ): Promise<{
    consumed: { lotId: string; quantity: number; unitCost: Prisma.Decimal }[];
    remaining: number;
  }> {
    const client = params.tx ?? this.prisma;
    const consumed: { lotId: string; quantity: number; unitCost: Prisma.Decimal }[] = [];
    let remaining = params.quantity;
    if (remaining <= 0) return { consumed, remaining: 0 };

    const variantId = params.variantId || null;
    // Placeholder numbers shift with the variant predicate: an unused
    // bind parameter is a protocol error, and IS NOT DISTINCT FROM $n
    // cannot use the FIFO index the way IS NULL / = can.
    const variantPredicate = variantId ? '"variantId" = $2' : '"variantId" IS NULL';
    const pWarehouse = variantId ? 3 : 2;
    const pQuantity = variantId ? 4 : 3;
    const pType = variantId ? 5 : 4;
    const pRefType = variantId ? 6 : 5;
    const pRefId = variantId ? 7 : 6;
    const sql = `
      WITH candidates AS (
        SELECT id, "remainingQty", "unitCost", "receivedAt", "createdAt",
               (SUM("remainingQty") OVER (
                  ORDER BY "receivedAt", "createdAt", id
                ) - "remainingQty") AS before_qty
        FROM (
          SELECT id, "remainingQty", "unitCost", "receivedAt", "createdAt"
          FROM "CostingLot"
          WHERE "productId" = $1 AND ${variantPredicate}
            AND "warehouseId" = $${pWarehouse} AND "remainingQty" > 0
          ORDER BY "receivedAt", "createdAt", id
          LIMIT 128
        ) oldest
      ),
      needed AS (SELECT * FROM candidates WHERE before_qty < $${pQuantity}),
      locked AS (
        SELECT n.id, l."remainingQty" AS fresh_qty, n."unitCost",
               n."receivedAt", n."createdAt"
        FROM needed n
        JOIN "CostingLot" l ON l.id = n.id
        ORDER BY n."receivedAt", n."createdAt", n.id
        FOR UPDATE OF l
      ),
      claims AS (
        SELECT id, "unitCost", "receivedAt", "createdAt",
               LEAST(
                 fresh_qty,
                 $${pQuantity} - (SUM(fresh_qty) OVER (
                         ORDER BY "receivedAt", "createdAt", id
                       ) - fresh_qty)
               )::int AS qty
        FROM locked
      ),
      live AS (SELECT * FROM claims WHERE qty > 0),
      updated AS (
        UPDATE "CostingLot" l
        SET "remainingQty" = l."remainingQty" - c.qty
        FROM live c
        WHERE l.id = c.id AND l."remainingQty" >= c.qty
        RETURNING l.id
      ),
      inserted AS (
        INSERT INTO "CostingLotConsumption"
          (id, "costingLotId", type, quantity, "unitCost",
           "referenceType", "referenceId")
        SELECT gen_random_uuid()::text, c.id, $${pType}::"CostingLotConsumptionType",
               c.qty, c."unitCost", $${pRefType}, $${pRefId}
        FROM live c JOIN updated u ON u.id = c.id
        ${aggregated ? 'ON CONFLICT ("referenceType", "referenceId", "costingLotId", type) DO UPDATE SET quantity = "CostingLotConsumption".quantity + EXCLUDED.quantity' : ''}
        RETURNING "costingLotId"
      )
      SELECT c.id AS "lotId", c.qty AS quantity,
             c."unitCost"::text AS "unitCost", n.needed_count
      FROM (SELECT count(*)::int AS needed_count FROM needed) n
      LEFT JOIN live c ON true
      LEFT JOIN updated u ON u.id = c.id
      WHERE c.id IS NULL OR u.id IS NOT NULL
      ORDER BY c."receivedAt", c."createdAt", c.id`;

    for (let pass = 0; pass < 1000 && remaining > 0; pass++) {
      const rows = await client.$queryRawUnsafe<
        {
          lotId: string | null;
          quantity: number | null;
          unitCost: string | null;
          needed_count: number;
        }[]
      >(
        sql,
        params.productId,
        ...(variantId ? [variantId] : []),
        params.warehouseId,
        remaining,
        params.type,
        params.referenceType,
        params.referenceId,
      );
      const claimed = rows.filter((r) => r.lotId !== null);
      if (claimed.length === 0) {
        // No candidates at all = genuine shortfall. Candidates existed
        // but were drained while we waited on their locks = retry; the
        // next pass sees the following lots.
        if (!rows[0] || rows[0].needed_count === 0) break;
        continue;
      }
      for (const row of claimed) {
        consumed.push({
          lotId: row.lotId!,
          quantity: row.quantity!,
          unitCost: new Prisma.Decimal(row.unitCost!),
        });
        remaining -= row.quantity!;
      }
    }
    return { consumed, remaining };
  }

  /**
   * A costing-lot shortfall means part of the movement has NO cost basis
   * (valuation/reporting will drift). It must never be a silent console.warn:
   * log it with the full reference at error level.
   */
  private logShortfall(
    params: {
      productId: string;
      variantId: string | null;
      warehouseId: string;
      quantity: number;
      type: CostingLotConsumptionType;
      referenceType: string;
      referenceId: string;
    },
    remaining: number,
    racedLots: number,
  ): void {
    const consumedQty =
      Math.round((params.quantity - remaining) * 10000) / 10000;
    this.logger.error(
      `Insufficient costing lots — product ${params.productId} (variant ${params.variantId ?? 'n/a'}) ` +
        `at warehouse ${params.warehouseId}: requested ${params.quantity}, consumed ${consumedQty}, ` +
        `shortfall ${remaining}. Reference ${params.referenceType}:${params.referenceId} (${params.type})` +
        (racedLots > 0
          ? `; ${racedLots} lot(s) were being consumed concurrently.`
          : '.'),
    );
  }

  /**
   * Get remaining restorable quantity for a consumption record.
   * restorable = consumption.quantity - SUM(restorations.quantity)
   */
  async getRestorableQuantity(
    consumptionId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    // Packet34-A 'stock.costing-restorable' no-tx form (flag OFF;
    // caller-tx stays Prisma).
    if (!tx) {
      const read = selectStockCostingRestorable(this.flags, this.drizzleReads);
      if (read)
        return read.repository.restorableQuantity(read.tenantId, consumptionId);
      // Packet63-G shadow (OFF): no-tx quantity dual-read
      // compare only; FIFO/restore writes and the caller-tx
      // form below are never dual-executed.
      const prismaLeg = async () => {
        const consumption =
          await this.prisma.costingLotConsumption.findFirst({
            where: { id: consumptionId },
            include: { restorations: { select: { quantity: true } } },
          });
        if (!consumption) return 0;
        const restored = consumption.restorations.reduce(
          (sum, r) => sum + r.quantity,
          0,
        );
        return consumption.quantity - restored;
      };
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzleReads;
      return shadowReadOrNull(
        this.shadow,
        'stock.costing-restorable',
        tenantId,
        prismaLeg,
        repo && tenantId
          ? () => repo.restorableQuantity(tenantId, consumptionId)
          : null,
      ) ?? prismaLeg();
    }
    const client = tx ?? this.prisma;
    const consumption = await client.costingLotConsumption.findFirst({
      where: { id: consumptionId },
      include: { restorations: { select: { quantity: true } } },
    });
    if (!consumption) return 0;
    const restored = consumption.restorations.reduce((sum, r) => sum + r.quantity, 0);
    return consumption.quantity - restored;
  }

  /**
   * Restore cost for a return. Creates CostingLotRestoration records
   * and new CostingLots at original unit cost.
   *
   * Walks consumptions in reverse (newest first) to find restorable balance.
   * Fails if total restorable < returnQty.
   *
   * Idempotent per returnReferenceId: restorations already recorded under
   * the same reference count toward returnQty, so a duplicate call is a
   * no-op and a call interrupted mid-way resumes for the remainder only
   * (the existing restoration row is topped up — @@unique([consumptionId,
   * returnReferenceId]) forbids a second row). When the caller supplies the
   * returned order's own identifiers (orderItemIds and/or cycleId), that
   * order's consumptions are restored from FIRST — the exact cost basis of
   * the units that actually went out — and the general pool is only touched
   * for any remainder.
   */
  async restoreForReturn(params: {
    returnReferenceId: string;
    productId: string;
    variantId: string | null;
    warehouseId: string;
    returnQty: number;
    orderItemIds?: string[];
    cycleId?: string;
    tx?: Prisma.TransactionClient;
  }): Promise<void> {
    if (!params.tx) {
      const drizzle = this.drizzleWrite();
      if (drizzle) {
        return drizzle.repository.restoreForReturn(drizzle.tenantId, params);
      }
    }
    const client = params.tx ?? this.prisma;
    const lotScope = {
      productId: params.productId,
      variantId: params.variantId ?? null,
      warehouseId: params.warehouseId,
    };

    // Idempotency: what has THIS return reference already restored (within
    // this product/variant/warehouse scope)?
    const priorForRef = await client.costingLotRestoration.findMany({
      where: {
        returnReferenceId: params.returnReferenceId,
        consumption: {
          type: 'FULFILLMENT',
          referenceType: 'ORDER_ITEM',
          costingLot: lotScope,
        },
      },
      select: { id: true, consumptionId: true, quantity: true },
    });
    const alreadyRestored = priorForRef.reduce((sum, r) => sum + r.quantity, 0);
    let returnRemaining = params.returnQty - alreadyRestored;
    if (returnRemaining <= 0) return; // duplicate call — nothing left to do
    const priorByConsumption = new Map(
      priorForRef.map((r) => [r.consumptionId, r]),
    );

    // Find all FULFILLMENT consumptions for this product/variant/warehouse, newest first
    const consumptions = await client.costingLotConsumption.findMany({
      where: {
        type: 'FULFILLMENT',
        referenceType: 'ORDER_ITEM',
        costingLot: lotScope,
      },
      orderBy: { createdAt: 'desc' },
      include: { restorations: { select: { quantity: true } } },
    });

    // Prefer the returned order's OWN consumptions (exact cost basis);
    // stable partition keeps newest-first order inside each group.
    const ownItemIds = new Set(params.orderItemIds ?? []);
    const isOwn = (c: { referenceId: string; cycleId: string | null }) =>
      ownItemIds.has(c.referenceId) ||
      (params.cycleId != null && c.cycleId === params.cycleId);
    const ordered =
      ownItemIds.size > 0 || params.cycleId != null
        ? [
            ...consumptions.filter(isOwn),
            ...consumptions.filter((c) => !isOwn(c)),
          ]
        : consumptions;

    const restorationBatches: {
      consumptionId: string;
      quantity: number;
      unitCost: Prisma.Decimal;
      existingRestorationId?: string;
    }[] = [];

    for (const consumption of ordered) {
      if (returnRemaining <= 0) break;
      const restored = consumption.restorations.reduce((sum, r) => sum + r.quantity, 0);
      const restorable = consumption.quantity - restored;
      if (restorable <= 0) continue;

      const toRestore = Math.min(returnRemaining, restorable);
      restorationBatches.push({
        consumptionId: consumption.id,
        quantity: toRestore,
        unitCost: consumption.unitCost,
        existingRestorationId: priorByConsumption.get(consumption.id)?.id,
      });
      returnRemaining -= toRestore;
    }

    if (returnRemaining > 0) {
      throw new BadRequestException(
        `Cannot restore cost for return: insufficient consumption history. ` +
        `Requested: ${params.returnQty}, available: ${params.returnQty - returnRemaining}`,
      );
    }

    // Create restoration records and new costing lots. A consumption already
    // restored under this same reference (interrupted earlier call) is
    // topped up in place instead of duplicated.
    for (const batch of restorationBatches) {
      if (batch.existingRestorationId) {
        await client.costingLotRestoration.update({
          where: { id: batch.existingRestorationId },
          data: { quantity: { increment: batch.quantity } },
        });
      } else {
        await client.costingLotRestoration.create({
          data: {
            consumptionId: batch.consumptionId,
            returnReferenceId: params.returnReferenceId,
            quantity: batch.quantity,
            unitCost: batch.unitCost,
          },
        });
      }

      // Create new CostingLot at original unit cost for returned stock
      const lotNumber = `RET-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await client.costingLot.create({
        data: {
          productId: params.productId,
          variantId: params.variantId,
          warehouseId: params.warehouseId,
          lotNumber,
          unitCost: batch.unitCost,
          totalCost: batch.unitCost.mul(batch.quantity),
          quantity: batch.quantity,
          remainingQty: batch.quantity,
          receivedAt: new Date(),
        },
      });
    }
  }

  /**
   * Get consumption history for a product/variant/warehouse.
   * Used for return allocation UI.
   */
  async getConsumptionHistory(params: {
    productId: string;
    variantId?: string | null;
    warehouseId?: string;
  }) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.consumptionHistory(drizzle.tenantId, params);
    }
    const where: any = {
      type: 'FULFILLMENT',
      referenceType: 'ORDER_ITEM',
    };
    if (params.productId) {
      where.costingLot = {
        productId: params.productId,
        ...(params.variantId !== undefined && { variantId: params.variantId ?? null }),
        ...(params.warehouseId && { warehouseId: params.warehouseId }),
      };
    }

    return this.prisma.costingLotConsumption.findMany({
      where,
      include: {
        costingLot: {
          select: { productId: true, variantId: true, warehouseId: true, lotNumber: true },
        },
        restorations: { select: { quantity: true, returnReferenceId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Get valuation for a warehouse (or all warehouses).
   * Returns cost-weighted stock value per product/variant.
   */
  async getValuation(warehouseId?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const lots = await drizzle.repository.costingValuationLots(
        drizzle.tenantId,
        warehouseId,
      );
      return this.aggregateValuation(lots);
    }
    const where: any = { remainingQty: { gt: 0 } };
    if (warehouseId) where.warehouseId = warehouseId;

    const lots = await this.prisma.costingLot.findMany({
      where,
      select: {
        productId: true,
        variantId: true,
        warehouseId: true,
        unitCost: true,
        remainingQty: true,
        totalCost: true,
      },
    });

    return this.aggregateValuation(lots);
  }

  /** Shared valuation aggregation (both read paths). */
  private aggregateValuation(
    lots: Array<{
      productId: string;
      variantId: string | null;
      warehouseId: string;
      unitCost: Prisma.Decimal;
      remainingQty: number;
      totalCost: Prisma.Decimal;
    }>,
  ) {
    const map = new Map<string, {
      productId: string;
      variantId: string | null;
      warehouseId: string;
      totalQty: number;
      totalValue: number;
      weightedUnitCost: number;
    }>();

    for (const lot of lots) {
      const key = `${lot.productId}|${lot.variantId}|${lot.warehouseId}`;
      const existing = map.get(key);
      const lotValue = Number(lot.unitCost) * lot.remainingQty;
      if (existing) {
        existing.totalQty += lot.remainingQty;
        existing.totalValue += lotValue;
        existing.weightedUnitCost = existing.totalValue / existing.totalQty;
      } else {
        map.set(key, {
          productId: lot.productId,
          variantId: lot.variantId,
          warehouseId: lot.warehouseId,
          totalQty: lot.remainingQty,
          totalValue: lotValue,
          weightedUnitCost: Number(lot.unitCost),
        });
      }
    }

    return Array.from(map.values());
  }
}
