import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for size-charts (packet4 reads; packet16-J writes,
 * dual-path flag-off, blocked-entries pattern). Reads:
 * 'size-charts.reads'. Writes: 'size-charts.writes' —
 * create/update/remove, each ONE read-write withTenant tx. The
 * Prisma update/remove findFirst existence probe folds into the
 * write itself: UPDATE/DELETE ... RETURNING with 0 rows throws
 * code 'P2025' (Prisma update/delete shape), which the service
 * maps to its 'Size chart not found' 404 — same outcome, no
 * probe/write race window. No money/stock/exactly-once/
 * external-in-tx surface; Category/Product sizeChartId SET NULLs
 * via FK on delete, as on the Prisma path.
 *
 * Write semantics matched to Prisma: id app-generated (@default
 * (uuid()) client-side); createdAt = updatedAt = (now() AT TIME
 * ZONE 'UTC') on insert, updatedAt bumped explicitly on update
 * (incl. empty data). Absent fields take defaults (description/
 * image NULL, tableData DB default '[]', isActive true); explicit
 * tableData null binds SQL NULL (Prisma Json null = DbNull);
 * undefined update fields strip. tableData binds as JSON text
 * cast ::jsonb — node-pg would otherwise send a JS array as a PG
 * array literal, never JSON.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps in
 * this table: the tenant_id -> tenantId alias, TIMESTAMP(3) without
 * time zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading on
 * any host TZ), and the nullable JSONB `tableData`.
 *
 * Table/columns verified against prisma/schema.prisma (model
 * SizeChart, no @@map, so table is "SizeChart"; only tenantId is
 * @map("tenant_id"), the rest are quoted camelCase) and the baseline
 * migration 0001: tenant_id UUID, id/name TEXT, description/image
 * TEXT nullable, "tableData" JSONB nullable DEFAULT '[]',
 * "isActive" BOOLEAN, "createdAt"/"updatedAt" TIMESTAMP(3). No
 * Decimal/money columns. There is no database/schema/size-chart.ts
 * yet, so SizeChartRow is declared here in Prisma model order; it
 * must be checked against that schema file when the integration
 * packet adds it (golden proof, DEC-22).
 *
 * `tableData` is passed through untouched: pg already parses JSONB
 * into JS values, exactly what Prisma's Json read returns (DbNull vs
 * JsonNull both surface as null on the Prisma read too; cms-pages
 * precedent). It is typed unknown — the DTO writes any[], but a
 * legacy/imported row can hold any JSON value and Prisma would
 * return it as-is.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "SizeChart", migration 0002) AND every query carries an explicit
 * tenant_id = $1 predicate. The tenantId argument must come from
 * requireTenantId() (validated request context), never from request
 * input. Note the Prisma path has NO tenant filter in the query
 * itself — it relies on RLS alone; the explicit predicate here only
 * narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the closure flag
 * off is the rollback. Selection lives in SizeChartsService via
 * ClosureFlagsService; this repository is flag-agnostic. One
 * inherited exception:
 * findByProductSlug's pre-existing catch(() => null) around findOne
 * swallows Drizzle errors there too (documented in the service).
 */

/**
 * Row shape returned to callers. Identical to the Prisma SizeChart
 * row: { tenantId, id, name, description, image, tableData,
 * isActive, createdAt: Date, updatedAt: Date }.
 */
export interface SizeChartRow {
  tenantId: string;
  id: string;
  name: string;
  description: string | null;
  image: string | null;
  tableData: unknown;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const SIZE_CHART_COLUMNS = [
  's.tenant_id AS "tenantId"',
  's.id',
  's.name',
  's.description',
  's.image',
  's."tableData"',
  's."isActive"',
  `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(s."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma SizeChart row shape. */
export function mapSizeChartRow(row: Record<string, unknown>): SizeChartRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    description: (row.description as string | null) ?? null,
    image: (row.image as string | null) ?? null,
    // JSONB: pass through exactly as pg parsed it (null stays null).
    tableData: row.tableData === undefined ? null : row.tableData,
    isActive: row.isActive as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function p2025(what: string): Error {
  const err = new Error(`Record to ${what} not found (SizeChart)`) as Error & {
    code: string;
  };
  err.code = 'P2025';
  return err;
}

export interface SizeChartWriteInput {
  name?: string;
  description?: string | null;
  image?: string | null;
  tableData?: unknown;
  isActive?: boolean;
}

export class SizeChartsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full list in one read-only tenant transaction. Mirrors the Prisma
   * findAll exactly: no filter (inactive charts included — the admin
   * list manages them), no pagination/meta (the service returns the
   * bare array), createdAt desc. One deliberate deviation: `id DESC`
   * tiebreaker (skill: every list ordering gets a unique tiebreaker;
   * brands precedent for createdAt-desc lists) — createdAt is
   * TIMESTAMP(3), so same-millisecond creates are realistic; the
   * tiebreaker only orders rows Prisma's order leaves unspecified.
   */
  async findAll(tenantId: string): Promise<SizeChartRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SIZE_CHART_COLUMNS} ` +
            `FROM "SizeChart" s WHERE s.tenant_id = $1 ` +
            `ORDER BY s."createdAt" DESC, s.id DESC`,
          [tenantId],
        );
        return rows.map(mapSizeChartRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single row by id within the tenant — or null (service throws the
   * identical 404). Wrong-tenant id = null, never an existence leak.
   * Unfiltered on isActive, same as Prisma: admin manages inactive
   * charts, and findByProductSlug applies its own isActive gate.
   */
  async findOne(tenantId: string, id: string): Promise<SizeChartRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SIZE_CHART_COLUMNS} ` +
            `FROM "SizeChart" s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapSizeChartRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** create leg: single INSERT ... RETURNING, Prisma defaults. */
  async create(
    tenantId: string,
    input: SizeChartWriteInput,
  ): Promise<SizeChartRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows =
          input.tableData === undefined
            ? await tx.query(
                `INSERT INTO "SizeChart" AS s ` +
                  `(tenant_id, id, name, description, image, ` +
                  `"isActive", "createdAt", "updatedAt") ` +
                  `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ` +
                  `${NOW_UTC}) RETURNING ${SIZE_CHART_COLUMNS}`,
                [
                  tenantId,
                  randomUUID(),
                  input.name,
                  input.description ?? null,
                  input.image ?? null,
                  input.isActive === undefined ? true : input.isActive,
                ],
              )
            : await tx.query(
                `INSERT INTO "SizeChart" AS s ` +
                  `(tenant_id, id, name, description, image, ` +
                  `"tableData", "isActive", "createdAt", "updatedAt") ` +
                  `VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, ` +
                  `${NOW_UTC}, ${NOW_UTC}) ` +
                  `RETURNING ${SIZE_CHART_COLUMNS}`,
                [
                  tenantId,
                  randomUUID(),
                  input.name,
                  input.description ?? null,
                  input.image ?? null,
                  input.tableData === null
                    ? null
                    : JSON.stringify(input.tableData),
                  input.isActive === undefined ? true : input.isActive,
                ],
              );
        return mapSizeChartRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update leg: UPDATE ... RETURNING; 0 rows (missing/other
   * tenant) -> P2025. Only non-undefined fields SET; tableData
   * binds JSON text ::jsonb (null -> SQL NULL).
   */
  async update(
    tenantId: string,
    id: string,
    input: SizeChartWriteInput,
  ): Promise<SizeChartRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<
          [keyof SizeChartWriteInput, string, (v: unknown) => unknown]
        > = [
          ['name', 'name', (v) => v],
          ['description', 'description', (v) => v],
          ['image', 'image', (v) => v],
          [
            'tableData',
            '"tableData"',
            (v) => (v === null ? null : JSON.stringify(v)),
          ],
          ['isActive', '"isActive"', (v) => v],
        ];
        for (const [key, column, bind] of fields) {
          if (input[key] !== undefined) {
            params.push(bind(input[key]));
            sets.push(
              key === 'tableData'
                ? `${column} = $${params.length}::jsonb`
                : `${column} = $${params.length}`,
            );
          }
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        const rows = await tx.query(
          `UPDATE "SizeChart" AS s SET ${sets.join(', ')} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `RETURNING ${SIZE_CHART_COLUMNS}`,
          params,
        );
        if (rows.length === 0) throw p2025('update');
        return mapSizeChartRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** remove leg: DELETE ... RETURNING id; 0 rows -> P2025. */
  async remove(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "SizeChart" AS s ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
          [tenantId, id],
        );
        if (rows.length === 0) throw p2025('delete');
      },
      WRITE_OPTIONS,
    );
  }
}
