import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import type { DatabaseService } from '../../src/database';

/**
 * Department read paths, old-shape vs new Drizzle-path, for golden
 * equivalence (PLAN-v3 §5). Mirrors DepartmentsService semantics
 * (src/departments/departments.service.ts):
 *   findAll: where isActive?, orderBy createdAt desc, skip/take + count
 *   findOne: findFirst where id; create pre-check: findFirst where name
 *
 * Old-shape = plain parameterized SQL on a raw pg client with the tenant
 * GUC set tx-locally by hand — what Prisma effectively executes under RLS,
 * minus Prisma's client-side result shaping. Columns are aliased to Prisma
 * field names (tenant_id -> tenantId) so both sides return the API shape.
 *
 * New path = DatabaseService.withTenant + parameterized pure SQL on the
 * tx facade (SQL-first, PLAN-v3 §1.5.9), plus one tx.execute(sql``) case
 * proving the Drizzle execute surface returns the same rows.
 *
 * Known deliberate deviation, both sides equally: ordering adds `id DESC`
 * as unique tiebreaker. The production Prisma query orders by createdAt
 * only, which is nondeterministic on timestamp ties (skill: every list
 * ordering gets a unique tiebreaker). Golden seeds use distinct createdAt
 * for service-shape cases; the tie case is labelled as hardening.
 */

export interface DepartmentRow {
  tenantId: string;
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const COLUMNS =
  'tenant_id AS "tenantId", id, name, slug, description, "isActive", "createdAt", "updatedAt"';

export interface FindManyArgs {
  isActive?: boolean;
  page?: number;
  perPage?: number;
  order?: 'createdAt-desc' | 'createdAt-asc' | 'name-asc';
  /** description IS NULL filter (Prisma where: { description: null }). */
  descriptionIsNull?: boolean;
  /** Prisma contains + mode:'insensitive' on name. */
  nameContainsInsensitive?: string;
}

function orderSql(order: FindManyArgs['order']): string {
  switch (order) {
    case 'createdAt-asc':
      return '"createdAt" ASC, id ASC';
    case 'name-asc':
      return 'name ASC, id ASC';
    default:
      return '"createdAt" DESC, id DESC';
  }
}

/** Build WHERE + params once; both paths execute identical SQL text. */
function buildFindMany(args: FindManyArgs): { text: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (args.isActive !== undefined) {
    params.push(args.isActive);
    where.push(`"isActive" = $${params.length}`);
  }
  if (args.descriptionIsNull) where.push('description IS NULL');
  if (args.nameContainsInsensitive !== undefined) {
    // ILIKE with %, _ and \ escaped (Prisma insensitive-contains semantics).
    const escaped = args.nameContainsInsensitive.replace(/[\\%_]/g, (c) => `\\${c}`);
    params.push(`%${escaped}%`);
    where.push(`name ILIKE $${params.length} ESCAPE '\\'`);
  }
  const perPage = Math.min(100, Math.max(1, Math.floor(args.perPage ?? 20) || 20));
  const page = Math.max(1, Math.floor(args.page ?? 1) || 1);
  params.push(perPage, (page - 1) * perPage);
  const text =
    `SELECT ${COLUMNS} FROM "Department"` +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ` ORDER BY ${orderSql(args.order)} LIMIT $${params.length - 1} OFFSET $${params.length}`;
  return { text, params };
}

function buildCount(args: FindManyArgs): { text: string; params: unknown[] } {
  // Same filters as findMany, no pagination (Prisma count({ where })).
  const { text, params } = buildFindMany({ ...args, page: 1, perPage: 1 });
  const wherePart = text.slice(text.indexOf('FROM "Department"'), text.indexOf(' ORDER BY'));
  return {
    text: `SELECT count(*) AS count ${wherePart}`,
    params: params.slice(0, -2),
  };
}

/* ---------------- old-shape (raw client, manual tx-local GUC) ---------------- */

async function oldTx<T>(pool: Pool, tenantId: string, fn: (q: (t: string, p?: unknown[]) => Promise<{ rows: never[] }>) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn((t, p) => client.query(t, p) as Promise<{ rows: never[] }>);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function oldFindMany(pool: Pool, tenantId: string, args: FindManyArgs): Promise<DepartmentRow[]> {
  const { text, params } = buildFindMany(args);
  return oldTx(pool, tenantId, async (q) => (await q(text, params)).rows as DepartmentRow[]);
}

export async function oldCount(pool: Pool, tenantId: string, args: FindManyArgs): Promise<number> {
  const { text, params } = buildCount(args);
  // Prisma count returns number; raw pg count(*) returns string. The
  // conversion is part of the contract the new path must also perform.
  return oldTx(pool, tenantId, async (q) => Number(((await q(text, params)).rows[0] as { count: string }).count));
}

export async function oldFindFirstById(pool: Pool, tenantId: string, id: string): Promise<DepartmentRow | null> {
  return oldTx(pool, tenantId, async (q) => {
    const r = await q(`SELECT ${COLUMNS} FROM "Department" WHERE id = $1 LIMIT 1`, [id]);
    return (r.rows[0] as DepartmentRow | undefined) ?? null;
  });
}

export async function oldFindFirstByName(pool: Pool, tenantId: string, name: string): Promise<DepartmentRow | null> {
  return oldTx(pool, tenantId, async (q) => {
    const r = await q(`SELECT ${COLUMNS} FROM "Department" WHERE name = $1 LIMIT 1`, [name]);
    return (r.rows[0] as DepartmentRow | undefined) ?? null;
  });
}

/* ---------------- new path (DatabaseService.withTenant) ---------------- */

export async function newFindMany(db: DatabaseService, tenantId: string, args: FindManyArgs): Promise<DepartmentRow[]> {
  const { text, params } = buildFindMany(args);
  return db.withTenant(tenantId, (tx) => tx.query<DepartmentRow & Record<string, unknown>>(text, params), {
    accessMode: 'read-only',
  });
}

export async function newCount(db: DatabaseService, tenantId: string, args: FindManyArgs): Promise<number> {
  const { text, params } = buildCount(args);
  return db.withTenant(
    tenantId,
    async (tx) => Number((await tx.query<{ count: string }>(text, params))[0].count),
    { accessMode: 'read-only' },
  );
}

export async function newFindFirstById(db: DatabaseService, tenantId: string, id: string): Promise<DepartmentRow | null> {
  return db.withTenant(
    tenantId,
    async (tx) =>
      (await tx.query<DepartmentRow & Record<string, unknown>>(
        `SELECT ${COLUMNS} FROM "Department" WHERE id = $1 LIMIT 1`,
        [id],
      ))[0] ?? null,
    { accessMode: 'read-only' },
  );
}

export async function newFindFirstByName(db: DatabaseService, tenantId: string, name: string): Promise<DepartmentRow | null> {
  return db.withTenant(
    tenantId,
    async (tx) =>
      (await tx.query<DepartmentRow & Record<string, unknown>>(
        `SELECT ${COLUMNS} FROM "Department" WHERE name = $1 LIMIT 1`,
        [name],
      ))[0] ?? null,
    { accessMode: 'read-only' },
  );
}

function toUtcDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const s = String(value);
  // "YYYY-MM-DD HH:mm:ss[.fff]" (timestamp without tz, session TZ=UTC)
  return new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
}

/**
 * Same findMany through Drizzle's tx.execute(sql``) instead of tx.query —
 * proves the Drizzle surface on the facade returns identical rows.
 * node-postgres execute resolves to the rows array on drizzle-orm 0.45.x;
 * accept a { rows } wrapper too so a driver-shape change fails as a
 * golden diff here, not as a crash elsewhere.
 */
export async function newFindManyViaDrizzleExecute(
  db: DatabaseService,
  tenantId: string,
  args: FindManyArgs,
): Promise<DepartmentRow[]> {
  const perPage = Math.min(100, Math.max(1, Math.floor(args.perPage ?? 20) || 20));
  const page = Math.max(1, Math.floor(args.page ?? 1) || 1);
  return db.withTenant(
    tenantId,
    async (tx) => {
      const result: unknown = await tx.execute(
        sql`SELECT tenant_id AS "tenantId", id, name, slug, description, "isActive", "createdAt", "updatedAt"
            FROM "Department"
            ORDER BY "createdAt" DESC, id DESC
            LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
      );
      const rows = (
        Array.isArray(result)
          ? result
          : (result as { rows?: unknown[] }).rows ?? []
      ) as Array<Record<string, unknown>>;
      // GOLDEN FINDING (2026-12-17, real DB): Drizzle tx.execute returns
      // timestamp(3) columns as strings ("2026-01-05 10:00:00") where raw
      // pg returns Date objects. The converted module must map them back
      // to Date (session TimeZone is pinned UTC by the facade) or the API
      // JSON shape silently changes. This mapping is that fix, in miniature.
      return rows.map((r) => ({
        ...r,
        createdAt: toUtcDate(r.createdAt),
        updatedAt: toUtcDate(r.updatedAt),
      })) as DepartmentRow[];
    },
    { accessMode: 'read-only' },
  );
}
