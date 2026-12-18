import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext } from '../tenancy/tenant-context';
import { money, roundMoney, type MoneyValue } from '../common/finance/money';

/**
 * Packet38-B 'marketing.allocation' (proposed key, flag OFF,
 * coordinator registers + env companions): MarketingAllocationService
 * whole closure — allocateCampaignDate (attribution+order+items read,
 * campaign currency, allocation-mode setting, day consumptions,
 * allocation upsert, product-cost replace), runCampaignSpendAllocations
 * (groupBy+aggregate), rebuildFromInsights (insight scan). 10 Prisma
 * delegate sites + 1 $transaction.
 *
 * SQL-first parameterized pure SQL on tx.query, explicit
 * tenant_id = $1 on every table/join. Money EXACT bignumber (DEC-13):
 * DB decimals pinned ::text, entry.spend (JS number at the existing
 * API) enters via its shortest decimal string; share/rate division
 * unrounded, rounding-once HALF_UP at persist boundaries (spend 4dp,
 * cost 2dp, rate 4dp column, ratio 6dp column) — the Prisma float
 * Math.round path is the pinned divergence class (1.005-style).
 * Hardening pinned: reads+writes in ONE withTenant tx (Prisma read
 * outside its write tx); mode-setting read is a separate read-only
 * leg so its fail-to-default catch cannot abort the write tx.
 * Candidate order pinned attribution id ASC (Prisma unspecified);
 * allocation upsert conflict target is the existing
 * ("orderId","campaignId") unique (not tenant-composite — DEC-29
 * scan owns widening it).
 */

export type AllocationMode = 'product_value' | 'equal' | 'quantity';
const ALLOCATION_MODES: AllocationMode[] = ['product_value', 'equal', 'quantity'];
const ALLOCATION_MODE_SETTING = 'marketing_allocation_mode';

type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };
const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;

export interface SpendEntryInput {
  campaignId: string;
  date: Date;
  spend: number;
}

export class MarketingAllocationDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private async resolveMode(tenantId: string): Promise<AllocationMode> {
    try {
      const rows = await this.database.withTenant(
        tenantId,
        async (tx: Tx) =>
          tx.query(
            `SELECT value FROM "SystemSetting" ` +
              `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
            [tenantId, ALLOCATION_MODE_SETTING],
          ),
        READ_OPTIONS,
      );
      const value = rows[0]?.value as AllocationMode | undefined;
      return value && ALLOCATION_MODES.includes(value) ? value : 'product_value';
    } catch {
      return 'product_value';
    }
  }

  async allocateCampaignDate(
    tenantId: string,
    entry: SpendEntryInput,
  ): Promise<{ allocated: number; orders: number }> {
    if (entry.spend <= 0) return { allocated: 0, orders: 0 };
    const dayStart = new Date(entry.date);
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    const mode = await this.resolveMode(tenantId);

    return this.database.withTenant(tenantId, async (tx: Tx) => {
      const attributions = await tx.query(
        `SELECT a.id AS "attributionId", a."orderId", ` +
          `o.total::text AS total, o."trashedAt" ` +
          `FROM "OrderAttribution" a ` +
          `JOIN "Order" o ON o.id = a."orderId" AND o.tenant_id = $1 ` +
          `WHERE a.tenant_id = $1 AND a."campaignId" = $2 ` +
          `AND o."createdAt" >= $3 AND o."createdAt" < $4 ` +
          `ORDER BY a.id ASC`,
        [tenantId, entry.campaignId, dayStart, dayEnd],
      );
      const candidates = attributions.filter((a) => !a.trashedAt);
      if (candidates.length === 0) return { allocated: 0, orders: 0 };

      const orderIds = candidates.map((a) => a.orderId as string);
      const itemRows = await tx.query(
        `SELECT id, "orderId", quantity, price::text AS price ` +
          `FROM "OrderItem" WHERE tenant_id = $1 AND "orderId" = ANY($2) ` +
          `ORDER BY id ASC`,
        [tenantId, orderIds],
      );
      const itemsByOrder = new Map<string, Row[]>();
      for (const it of itemRows) {
        const list = itemsByOrder.get(it.orderId as string) ?? [];
        list.push(it);
        itemsByOrder.set(it.orderId as string, list);
      }

      const campaignRows = await tx.query(
        `SELECT aa.currency FROM "MarketingCampaign" c ` +
          `JOIN "AdAccount" aa ON aa.id = c."adAccountId" ` +
          `AND aa.tenant_id = $1 ` +
          `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
        [tenantId, entry.campaignId],
      );
      const allocatedCurrency =
        (campaignRows[0]?.currency as string | undefined) ?? 'USD';

      const orderTotals = new Map<string, MoneyValue>();
      let sumTotals = money('0');
      const orderQuantities = new Map<string, number>();
      let sumQuantities = 0;
      for (const a of candidates) {
        const total = money(a.total as string);
        orderTotals.set(a.orderId as string, total);
        sumTotals = sumTotals.plus(total);
        const qty = (itemsByOrder.get(a.orderId as string) ?? []).reduce(
          (sum, it) => sum + (it.quantity as number),
          0,
        );
        orderQuantities.set(a.orderId as string, qty);
        sumQuantities += qty;
      }

      const consumptions = await tx.query(
        `SELECT "effectiveRate"::text AS "effectiveRate", ` +
          `"consumedAmount"::text AS "consumedAmount" ` +
          `FROM "MarketingConsumption" WHERE tenant_id = $1 ` +
          `AND "campaignId" = $2 AND source = 'spend_sync' ` +
          `AND "spendDate" >= $3::date AND "spendDate" < $4::date`,
        [tenantId, entry.campaignId, dayStart, dayEnd],
      );
      let totalFundedSpend = money('0');
      let weighted = money('0');
      for (const r of consumptions) {
        const consumed = money(r.consumedAmount as string);
        totalFundedSpend = totalFundedSpend.plus(consumed);
        weighted = weighted.plus(consumed.times(money(r.effectiveRate as string)));
      }
      const dayRate = totalFundedSpend.isGreaterThan(0)
        ? weighted.dividedBy(totalFundedSpend)
        : money('0');
      const sourceSpend = totalFundedSpend.isZero()
        ? money(String(entry.spend))
        : totalFundedSpend;

      let allocatedTotal = money('0');
      for (const a of candidates) {
        const orderId = a.orderId as string;
        let share: MoneyValue;
        if (mode === 'equal') {
          share = money('1').dividedBy(candidates.length);
        } else if (mode === 'quantity') {
          share =
            sumQuantities > 0
              ? money(String(orderQuantities.get(orderId) || 0)).dividedBy(
                  sumQuantities,
                )
              : money('1').dividedBy(candidates.length);
        } else {
          share = sumTotals.isGreaterThan(0)
            ? (orderTotals.get(orderId) ?? money('0')).dividedBy(sumTotals)
            : money('1').dividedBy(candidates.length);
        }
        const allocatedSpend = roundMoney(sourceSpend.times(share), 4);
        if (allocatedSpend.isLessThanOrEqualTo(0)) continue;
        allocatedTotal = allocatedTotal.plus(allocatedSpend);
        const allocatedCost = roundMoney(allocatedSpend.times(dayRate), 2);

        const allocRows = await tx.query(
          `INSERT INTO "MarketingCostAllocation" (tenant_id, id, ` +
            `"orderId", "attributionId", "campaignId", "allocatedSpend", ` +
            `"allocatedCurrency", "allocatedRate", "allocatedCost", ` +
            `"allocationMethod", "calculatedAt") VALUES ($1, ` +
            `gen_random_uuid()::text, $2, $3, $4, $5::numeric, $6, ` +
            `$7::numeric, $8::numeric, $9::"MarketingAllocationMethod", now()) ` +
            `ON CONFLICT ("orderId", "campaignId") DO UPDATE SET ` +
            `"allocatedSpend" = EXCLUDED."allocatedSpend", ` +
            `"allocatedCost" = EXCLUDED."allocatedCost", ` +
            `"allocatedRate" = EXCLUDED."allocatedRate", ` +
            `"allocationMethod" = EXCLUDED."allocationMethod", ` +
            `"calculatedAt" = now() RETURNING id`,
          [
            tenantId,
            orderId,
            a.attributionId as string,
            entry.campaignId,
            allocatedSpend.toFixed(4),
            allocatedCurrency,
            roundMoney(dayRate, 4).toFixed(4),
            allocatedCost.toFixed(2),
            mode,
          ],
        );
        const allocationId = allocRows[0].id as string;

        const items = itemsByOrder.get(orderId) ?? [];
        let itemSum = money('0');
        const itemValues = items.map((it) => {
          const value = money(it.price as string).times(it.quantity as number);
          itemSum = itemSum.plus(value);
          return { item: it, value };
        });
        await tx.query(
          `DELETE FROM "ProductMarketingCost" ` +
            `WHERE tenant_id = $1 AND "allocationId" = $2`,
          [tenantId, allocationId],
        );
        for (const { item, value } of itemValues) {
          const ratio = itemSum.isGreaterThan(0)
            ? value.dividedBy(itemSum)
            : money('1').dividedBy(Math.max(items.length, 1));
          await tx.query(
            `INSERT INTO "ProductMarketingCost" (tenant_id, id, ` +
              `"orderItemId", "allocationId", "marketingCost", ` +
              `"allocationRatio", "calculatedAt") VALUES ($1, ` +
              `gen_random_uuid()::text, $2, $3, $4::numeric, ` +
              `$5::numeric, now())`,
            [
              tenantId,
              item.id as string,
              allocationId,
              roundMoney(allocatedCost.times(ratio), 2).toFixed(2),
              roundMoney(ratio, 6).toFixed(6),
            ],
          );
        }
      }
      return {
        allocated: Number(allocatedTotal.toString()),
        orders: candidates.length,
      };
    });
  }

  async runCampaignSpendAllocations(
    tenantId: string,
    fromDate?: Date,
    toDate?: Date,
  ): Promise<Array<{ allocated: number; orders: number }>> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "campaignId", "spendDate"::text AS "spendDate", ` +
            `COALESCE(SUM("consumedAmount"), 0)::text AS spend ` +
            `FROM "MarketingConsumption" WHERE tenant_id = $1 ` +
            `AND "campaignId" IS NOT NULL AND source = 'spend_sync' ` +
            `AND ($2::date IS NULL OR "spendDate" >= $2::date) ` +
            `AND ($3::date IS NULL OR "spendDate" < $3::date) ` +
            `GROUP BY "campaignId", "spendDate" ` +
            `ORDER BY "spendDate" ASC, "campaignId" ASC`,
          [tenantId, fromDate ?? null, toDate ?? null],
        ),
      READ_OPTIONS,
    );
    const results: Array<{ allocated: number; orders: number }> = [];
    for (const row of rows) {
      if (!row.campaignId || !row.spendDate) continue;
      results.push(
        await this.allocateCampaignDate(tenantId, {
          campaignId: row.campaignId as string,
          date: new Date(`${row.spendDate as string}T00:00:00Z`),
          spend: Number(row.spend as string),
        }),
      );
    }
    return results;
  }

  async rebuildFromInsights(
    tenantId: string,
    fromDate?: string,
    toDate?: string,
  ): Promise<Array<{ allocated: number; orders: number }>> {
    const rows = await this.database.withTenant(
      tenantId,
      async (tx: Tx) =>
        tx.query(
          `SELECT "campaignId", date::text AS date, spend::text AS spend ` +
            `FROM "MarketingCampaignInsight" WHERE tenant_id = $1 ` +
            `AND ($2::date IS NULL OR date >= $2::date) ` +
            `AND ($3::date IS NULL OR date <= $3::date) ` +
            `ORDER BY date ASC, id ASC`,
          [tenantId, fromDate ?? null, toDate ?? null],
        ),
      READ_OPTIONS,
    );
    const results: Array<{ allocated: number; orders: number }> = [];
    for (const row of rows) {
      const spend = money(row.spend as string);
      if (spend.isLessThanOrEqualTo(0)) continue;
      results.push(
        await this.allocateCampaignDate(tenantId, {
          campaignId: row.campaignId as string,
          date: new Date(`${row.date as string}T00:00:00Z`),
          spend: Number(spend.toString()),
        }),
      );
    }
    return results;
  }
}

/**
 * Packet38-B selection (proposed key, flag OFF until coordinator
 * registers it + env companions; ClosureKey cast goes away then).
 * Context-less callers stay Prisma; enabled-but-unwired throws.
 */
export function marketingDrizzleAllocation(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: MarketingAllocationDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled('marketing.allocation' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "marketing.allocation" is enabled but DatabaseService ' +
        'is not wired into MarketingModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository: new MarketingAllocationDrizzleRepository(database), tenantId };
}
