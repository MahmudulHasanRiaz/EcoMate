import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for block-settings (packet6, dual-path flag-off,
 * tags pattern).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim.
 *
 * Scope is the getSettings READ leg only, and that read has a write
 * hiding inside it: Prisma getSettings creates the 'singleton' row
 * with DEFAULT_SETTINGS when it is missing. This repository therefore
 * NEVER creates anything — it returns the row or null, and on null
 * BlockSettingsService falls through to the untouched Prisma path,
 * which re-runs its own findFirst and then its existing create. That
 * preserves the exact create semantics (defaults payload, tenant_id
 * filled by the column default from the app.tenant_id GUC, and the
 * pre-existing concurrent-first-read race: two callers can both miss
 * and both attempt the Prisma create, one taking the composite-PK
 * P2002 — identical before and after this change; the SQL read adds
 * no new create attempt and removes none). If another caller creates
 * the row between the SQL miss and the Prisma findFirst, the Prisma
 * leg simply finds it, same as a Prisma-only interleaving.
 *
 * Shape traps in this table: there are NO timestamp columns (model is
 * tenantId/id/data only), so there is nothing for AT TIME ZONE 'UTC'
 * to pin here — do not invent createdAt/updatedAt. `data` is JSONB
 * NOT NULL; pg parses it to the same JS value Prisma's Json returns,
 * and the service feeds it to the same deepMerge either way, so a
 * stored partial/legacy payload merges over defaults identically.
 * The composite PK is (tenant_id, id) with id='singleton' per tenant
 * (migration 20261210010000), so tenant_id = $1 AND id = $2 selects
 * at most one row; LIMIT 1 mirrors findFirst.
 *
 * There is no database/schema/block-settings.ts yet, so
 * BlockSettingsRow is declared here in Prisma model order; it must be
 * checked against that schema file when the integration packet adds
 * it (golden proof, DEC-22).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "BlockSettings") AND the query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from request
 * input. Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicate here only
 * narrows to the same row.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error (the missing-row fall-through
 * is a null result, not an error path) — flipping the
 * 'block-settings.reads' closure flag off is the rollback. Selection
 * lives in BlockSettingsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/**
 * Row shape returned to callers. Identical to the Prisma
 * BlockSettings row: { tenantId, id, data }. `data` stays `unknown`:
 * it is whatever JSONB holds, exactly as Prisma's Json would hand it
 * to deepMerge — narrowing it here would diverge on legacy payloads.
 */
export interface BlockSettingsRow {
  tenantId: string;
  id: string;
  data: unknown;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias.
 */
const BLOCK_SETTINGS_COLUMNS = [
  'bs.tenant_id AS "tenantId"',
  'bs.id',
  'bs.data',
].join(', ');

/** Map one raw tx.query row to the exact Prisma BlockSettings shape. */
export function mapBlockSettingsRow(
  row: Record<string, unknown>,
): BlockSettingsRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    data: row.data,
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export class BlockSettingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * The tenant's 'singleton' row, or null when it does not exist yet.
   * Null is NOT an error and NOT a defaults payload: the service
   * falls through to the Prisma create-if-missing path (see header),
   * so first-read creation semantics are byte-for-byte the old ones.
   * Wrong-tenant rows are invisible (RLS + explicit predicate), so a
   * tenant whose row was never created correctly gets null here and
   * its own fresh defaults row from the Prisma leg.
   */
  async findSingleton(tenantId: string): Promise<BlockSettingsRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${BLOCK_SETTINGS_COLUMNS} ` +
            `FROM "BlockSettings" bs ` +
            `WHERE bs.tenant_id = $1 AND bs.id = $2 LIMIT 1`,
          [tenantId, 'singleton'],
        );
        return rows.length > 0 ? mapBlockSettingsRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }
}
