import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for accounts (packet16-E, dual-path
 * flag-off, hr-schedule pattern). Pure reads only: findAll
 * and findOne (account scalars + children scalars, the
 * Prisma include { children: true } shape — children carry
 * no nested children key, exactly as Prisma returns them)
 * and getChartOfAccounts (all account scalars; tree
 * assembly stays in the service, shared by both paths).
 * create/update/remove stay on Prisma pinned, including
 * their code/parent/ancestor/journal-line/gateway-mapping
 * pre-reads and the findOne load inside update/remove
 * (service keeps a Prisma-only loader for those) — a write
 * closure must never split across pools. No money column
 * is read here; Account carries no Decimal.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1):
 * $1 is the tenant id in every query (explicit
 * tenant_id = $1 defence in depth on top of withTenant
 * RLS). Children are one bounded parent-first query
 * ("parentId" = ANY($ids::text[]), never a deep join,
 * never N+1), fetched regardless of the findAll type
 * filter exactly as Prisma's include does. Column spec is
 * the Prisma scalar fields in model order (tenantId first,
 * 14 fields verified against schema.prisma — a schema
 * change to Account must update it in the same change or
 * the golden diff fails). type enum pinned ::text;
 * createdAt/updatedAt via AT TIME ZONE 'UTC' (TIMESTAMP(3)
 * wall-time-as-UTC on any host TZ). Ordering mirrors
 * Prisma (findAll code ASC; chart type ASC, code ASC —
 * ORDER BY the enum column itself, so DB enum order as on
 * the Prisma path); id ASC only orders Prisma-unspecified
 * ties, likewise children code ASC, id ASC.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Selection lives in AccountsService via
 * ClosureFlagsService ('accounts.reads'); this repository
 * is flag-agnostic. findOne returns null when absent
 * (service maps to the same NotFoundException).
 */

type ColKind = 'v' | 't' | 'e';
type ColSpec = readonly [field: string, column: string, kind: ColKind];
type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const ACCOUNT_SPEC: ColSpec[] = [
  ['tenantId', 'tenant_id', 'v'],
  ['id', 'id', 'v'],
  ['code', 'code', 'v'],
  ['name', 'name', 'v'],
  ['type', 'type', 'e'],
  ['parentId', 'parentId', 'v'],
  ['description', 'description', 'v'],
  ['isActive', 'isActive', 'v'],
  ['isGroup', 'isGroup', 'v'],
  ['isSystem', 'isSystem', 'v'],
  ['createdBy', 'createdBy', 'v'],
  ['updatedBy', 'updatedBy', 'v'],
  ['createdAt', 'createdAt', 't'],
  ['updatedAt', 'updatedAt', 't'],
];

function colsSql(alias: string): string {
  return ACCOUNT_SPEC.map(([field, column, kind]) => {
    const col = `${alias}."${column}"`;
    if (kind === 'e') return `${col}::text AS "${field}"`;
    if (kind === 't') return `(${col} AT TIME ZONE 'UTC') AS "${field}"`;
    return `${col} AS "${field}"`;
  }).join(', ');
}

function mapRow(row: Row): Row {
  const out: Row = {};
  for (const [field, , kind] of ACCOUNT_SPEC) {
    const value = row[field];
    if (kind === 't') {
      out[field] =
        value instanceof Date ? value : new Date(value as string);
    } else {
      out[field] = value ?? null;
    }
  }
  return out;
}

export class AccountsDrizzleRepository {
  constructor(
    private readonly database: Pick<DatabaseService, 'withTenant'>,
  ) {}

  private async withChildren(
    tx: Tx,
    tenantId: string,
    accountRows: Row[],
  ): Promise<Row[]> {
    const accounts = accountRows.map(mapRow);
    if (accounts.length === 0) return accounts;
    const childRows = await tx.query(
      `SELECT ${colsSql('a')} FROM "Account" a ` +
        `WHERE a.tenant_id = $1 AND a."parentId" = ANY($2::text[]) ` +
        `ORDER BY a.code ASC, a.id ASC`,
      [tenantId, accounts.map((a) => a.id as string)],
    );
    const byParent = new Map<string, Row[]>();
    for (const row of childRows) {
      const child = mapRow(row);
      const list = byParent.get(child.parentId as string) ?? [];
      list.push(child);
      byParent.set(child.parentId as string, list);
    }
    for (const account of accounts) {
      account.children = byParent.get(account.id as string) ?? [];
    }
    return accounts;
  }

  /** findAll (optional type filter) with children. */
  async findAll(tenantId: string, type?: string): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'a.tenant_id = $1';
        if (type) {
          params.push(type);
          // Bind with enum cast: an invalid type is a Postgres
          // error where Prisma raised a validation error (error
          // shape differs; valid values behave identically).
          where += ` AND a.type = $2::"AccountType"`;
        }
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a WHERE ${where} ` +
            `ORDER BY a.code ASC, a.id ASC`,
          params,
        );
        return this.withChildren(tx, tenantId, rows);
      },
      READ_OPTIONS,
    );
  }

  /** findOne with children, or null when absent. */
  async findOne(tenantId: string, id: string): Promise<Row | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const [account] = await this.withChildren(tx, tenantId, rows);
        return account;
      },
      READ_OPTIONS,
    );
  }

  /** getChartOfAccounts source rows (scalars only). */
  async findAllForChart(tenantId: string): Promise<Row[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${colsSql('a')} FROM "Account" a ` +
            `WHERE a.tenant_id = $1 ` +
            `ORDER BY a.type ASC, a.code ASC, a.id ASC`,
          [tenantId],
        );
        return rows.map(mapRow);
      },
      READ_OPTIONS,
    );
  }
}
