/**
 * Packet26-C — SQL InTx leaf twins of the three stock READ
 * helpers the orders.create whole-tx needs (PACKET-25-D design
 * leg 23), JOINING the caller's TenantTx (never opens its own
 * tx, never splits the owning exactly-once closure across
 * pools). No closure key of their own and no live caller yet —
 * the owning closure's flag ('orders.create') governs them, so
 * flag OFF is byte-identical Prisma today (packet25-B
 * address-sync precedent). The Prisma forms stay untouched:
 * - StockRouterService.isInventoryManagementEnabled(tx?)
 * - StockService.hasExistingPhysicalReservation(...)
 * - OrdersService.physicalAvailabilityByWarehouse(tx, ...)
 *   (private; the leaf lives in stock, its owning module, so
 *   orders/exchange/verify closures share one twin)
 *
 * Parity: same inputs, same return shapes, same branch
 * semantics (combo-component vs order-item reservation table,
 * ACTIVE/CONSUMED status set, optional cycle/orderItem
 * predicates, variantId ''/undefined → NULL, bin rows summed
 * per warehouse). Tenant isolation is defence-in-depth: every
 * query carries an explicit tenant_id = $1 predicate (the
 * Prisma forms filter by key/ids only and rely on RLS alone),
 * so another tenant's setting/reservation/inventory rows read
 * as absent here.
 *
 * Pinned stabilisation: physicalAvailabilityByWarehouse groups
 * ORDER BY warehouseId — Prisma groupBy order was unspecified
 * (the Prisma comment already disclaims first-seen order;
 * choosePhysicalWarehouse only relies on preferred-first, then
 * any covering warehouse), so warehouse tie-breaks among
 * covering warehouses are now deterministic by id.
 *
 * Sums/counts are cast ::int in SQL: SUM over Int columns is
 * int8 in PostgreSQL, which pg would return as a string;
 * Prisma returns numbers. Quantities are Int — no Decimal,
 * no money arithmetic. Values are bound parameters only.
 */

/** Caller TenantTx surface the leaves need (structural, never
 *  a pool/session accessor; CustomerAddressTx precedent). */
export type StockReadTx = {
  query: (
    sql: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

/**
 * isInventoryManagementEnabled twin: the tenant's
 * 'inventory_enabled' SystemSetting, true only for the exact
 * string 'true' (missing row / any other value = false).
 * Reads on the caller's tx, so an in-tx setting change is
 * visible — same contract as the Prisma tx form; the no-tx
 * Prisma form (second pool connection, combo leg :4044) is
 * NOT replicated: the leaf always joins the owning tx, which
 * is the design §2 requirement for orders.create.
 */
export async function isInventoryManagementEnabledInTx(
  tx: StockReadTx,
  tenantId: string,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT s.value FROM "SystemSetting" AS s ` +
      `WHERE s.tenant_id = $1 AND s.key = $2 LIMIT 1`,
    [tenantId, 'inventory_enabled'],
  );
  return rows[0]?.value === 'true';
}

/**
 * hasExistingPhysicalReservation twin: comboComponentId set →
 * ComboComponentPhysicalReservation by componentId; otherwise
 * PhysicalReservation with optional orderItemId; cycleId
 * narrows either table when supplied. Status ACTIVE/CONSUMED
 * only (RELEASED/RESTORED never count as existing).
 */
export async function hasExistingPhysicalReservationInTx(
  tx: StockReadTx,
  tenantId: string,
  orderId: string,
  orderItemId?: string,
  comboComponentId?: string,
  cycleId?: string,
): Promise<boolean> {
  const params: unknown[] = [tenantId, orderId];
  let sql: string;
  if (comboComponentId) {
    params.push(comboComponentId);
    sql =
      `SELECT 1 AS one FROM "ComboComponentPhysicalReservation" AS r ` +
      `WHERE r.tenant_id = $1 AND r."orderId" = $2 ` +
      `AND r.status IN ('ACTIVE', 'CONSUMED') AND r."componentId" = $3`;
  } else {
    sql =
      `SELECT 1 AS one FROM "PhysicalReservation" AS r ` +
      `WHERE r.tenant_id = $1 AND r."orderId" = $2 ` +
      `AND r.status IN ('ACTIVE', 'CONSUMED')`;
    if (orderItemId) {
      params.push(orderItemId);
      sql += ` AND r."orderItemId" = $${params.length}`;
    }
  }
  if (cycleId) {
    params.push(cycleId);
    sql += ` AND r."cycleId" = $${params.length}`;
  }
  sql += ' LIMIT 1';
  const rows = await tx.query(sql, params);
  return rows.length > 0;
}

export interface PhysicalAvailability {
  rowCount: number;
  totalAvailable: number;
  byWarehouse: Map<string, number>;
}

/**
 * physicalAvailabilityByWarehouse twin: bin rows summed per
 * warehouse (quantity − reservedQuantity), rowCount over all
 * bin rows, totalAvailable over warehouses. variantId
 * undefined/null/'' reads the NULL-variant rows exactly as
 * Prisma's `variantId: variantId || null`.
 */
export async function physicalAvailabilityByWarehouseInTx(
  tx: StockReadTx,
  tenantId: string,
  productId: string,
  variantId?: string | null,
): Promise<PhysicalAvailability> {
  const groups = await tx.query(
    `SELECT pi."warehouseId" AS "warehouseId", ` +
      `COALESCE(SUM(pi.quantity), 0)::int AS quantity, ` +
      `COALESCE(SUM(pi."reservedQuantity"), 0)::int AS "reservedQuantity", ` +
      `COUNT(*)::int AS n ` +
      `FROM "PhysicalInventory" AS pi ` +
      `WHERE pi.tenant_id = $1 AND pi."productId" = $2 ` +
      `AND pi."variantId" IS NOT DISTINCT FROM $3 ` +
      `GROUP BY pi."warehouseId" ORDER BY pi."warehouseId" ASC`,
    [tenantId, productId, variantId || null],
  );
  const byWarehouse = new Map<string, number>();
  let rowCount = 0;
  for (const g of groups) {
    byWarehouse.set(
      g.warehouseId as string,
      Number(g.quantity ?? 0) - Number(g.reservedQuantity ?? 0),
    );
    rowCount += Number(g.n ?? 0);
  }
  return {
    rowCount,
    totalAvailable: [...byWarehouse.values()].reduce((sum, n) => sum + n, 0),
    byWarehouse,
  };
}
