import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for job postings (packet5, dual-path flag-off,
 * coupons pattern). Covers ONLY the pure reads: listPublic,
 * findPublicBySlug, listAdmin, findAdmin.
 *
 * Writes (packet17-E, 'job-postings.writes'): create/update (no
 * delete route exists), one read-write withTenant tx each, folding
 * department/designation existence (tenant-scoped, same 404s),
 * unique-slug probe and include read-back in; salary/feature checks
 * stay in the service (salary via pure callback at the Prisma-order
 * point). Slug race -> P2002, FK race -> P2003, missing/other-tenant
 * update -> P2025 (service -> 404). Job applications live in their
 * own module, untouched; _count.applications is read-only.
 *
 * PUBLIC-ROUTE CAVEAT (brands precedent): listPublic/findPublicBySlug
 * serve the @Public() /jobs routes. On the Prisma path they carry no
 * tenant filter in the query — tenant scoping comes from RLS under
 * whatever tenant context the request resolved. This path needs an
 * explicit tenant id for withTenant + the tenant_id = $1 predicates,
 * so with 'job-postings.reads' enabled a public request that reaches
 * the service WITHOUT a tenant context throws TENANT_CONTEXT_REQUIRED
 * (requireTenantId in the service) instead of serving rows. That is
 * deliberate fail-closed behaviour, identical to brands' public
 * findAll/findOne: enabling the closure is only safe once public
 * /jobs traffic is proven to always carry tenant context (golden/
 * staging proof, DEC-22). Flag-off (the default) is unchanged, and
 * flipping the closure off is the rollback. With a tenant cohort
 * configured, a no-context request stays on Prisma instead (cohort
 * membership unproven, per closure-flag semantics).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here: the tenant_id -> tenantId alias, TIMESTAMP(3) without time
 * zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), the department/designation { id, name, slug }
 * includes, and _count.applications. There is no
 * database/schema/job-posting.ts yet, so the row types below are
 * declared here in Prisma model order; they must be checked against
 * that schema file when the integration packet adds it (golden
 * proof, DEC-22). benefits is Json? — node-pg returns jsonb already
 * parsed, the same value Prisma returns; SQL NULL maps to null.
 * salaryMin/salaryMax are Int? (JS number / null, no Decimal here).
 *
 * Department/designation includes are LEFT JOINs with the tenant
 * predicate inside each join condition: Prisma loads the relations
 * under RLS, so a cross-tenant (corrupt) department/designation row
 * is invisible there and the include is null; here the join simply
 * does not match and the include is likewise null, never a leak of
 * the other tenant's name/slug. A same-tenant row (the FK target,
 * the only reachable case in practice) maps to the exact
 * { id, name, slug } select shape. departmentId/designationId NULL
 * also yields a null include, matching Prisma.
 *
 * _count.applications is a correlated count subquery over
 * "JobApplication" in the same statement as the parent row
 * (coupons/brands precedent), never a LEFT JOIN + GROUP BY (fan-out
 * risk). The subquery carries its own tenant_id = $1 predicate:
 * Prisma's _count runs under RLS on "JobApplication", so a
 * (corrupt) cross-tenant application pointing at this posting is
 * already invisible there — the explicit predicate only narrows to
 * the same rows, defence-in-depth.
 *
 * listPublic mirrors the Prisma path exactly: PUBLISHED only,
 * deadline NULL or in the future, optional employmentType equality,
 * optional location contains-insensitive, optional department filter
 * resolved by id OR slug (unknown department = empty page with
 * totalPages 0, never a 404 and never an unfiltered list), same
 * { data, meta } shape, sortOrder asc then createdAt desc. The
 * deadline comparison converts the service-supplied instant to UTC
 * wall time — `($n::timestamptz AT TIME ZONE 'UTC')` — because the
 * stored TIMESTAMP(3) is wall-time-as-UTC (Prisma's reading); a bare
 * timestamptz comparison would convert using the session time zone
 * and shift the visibility boundary on a non-UTC host. The location
 * contains is ILIKE with %, _ and \ escaped (ESCAPE '\'), matching
 * Prisma's literal contains semantics — user input can never act as
 * a LIKE pattern.
 *
 * findPublicBySlug fetches by slug only, exactly like Prisma; the
 * PUBLISHED / deadline visibility checks (and their identical 404)
 * stay in the service, shared by both paths.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "JobPosting", "Department", "Designation" and "JobApplication")
 * AND every query/subquery/join carries an explicit tenant_id = $1
 * predicate. The tenantId argument must come from requireTenantId()
 * (validated request context), never from request input. Note the
 * Prisma path has NO tenant filter in the query itself — it relies
 * on RLS alone; the explicit predicates here only narrow to the
 * same rows.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'job-postings.reads' closure flag off is the rollback. Selection
 * lives in JobPostingsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** { id, name, slug } include shape for department/designation. */
export interface PostingRelationRow {
  id: string;
  name: string;
  slug: string;
}

/** JobPosting scalars in Prisma model order + the two includes. */
export interface JobPostingRow {
  tenantId: string;
  id: string;
  slug: string;
  title: string;
  departmentId: string | null;
  designationId: string | null;
  location: string;
  employmentType: string;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryDisplay: string | null;
  description: string;
  requirements: string | null;
  responsibilities: string | null;
  benefits: unknown;
  deadline: Date | null;
  status: string;
  sortOrder: number;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  department: PostingRelationRow | null;
  designation: PostingRelationRow | null;
}

/** Admin row: + Prisma include { _count: { select: { applications } } }. */
export type JobPostingAdminRow = JobPostingRow & {
  _count: { applications: number };
};

/**
 * Column list in Prisma model order, aliased to Prisma field names so
 * the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names. Relation columns are aliased
 * dept-prefixed/desig-prefixed so they cannot collide with posting scalars.
 */
const POSTING_COLUMNS = [
  'jp.tenant_id AS "tenantId"',
  'jp.id',
  'jp.slug',
  'jp.title',
  'jp."departmentId"',
  'jp."designationId"',
  'jp.location',
  'jp."employmentType"',
  'jp."salaryMin"',
  'jp."salaryMax"',
  'jp."salaryDisplay"',
  'jp.description',
  'jp.requirements',
  'jp.responsibilities',
  'jp.benefits',
  `(jp.deadline AT TIME ZONE 'UTC') AS deadline`,
  'jp.status',
  'jp."sortOrder"',
  'jp."createdById"',
  `(jp."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(jp."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
  'd.id AS "deptId"',
  'd.name AS "deptName"',
  'd.slug AS "deptSlug"',
  'des.id AS "desigId"',
  'des.name AS "desigName"',
  'des.slug AS "desigSlug"',
].join(', ');

/**
 * Relation joins, tenant predicate inside each join condition (see
 * header). $1 is the tenant id in every query below.
 */
const POSTING_JOINS =
  `LEFT JOIN "Department" d ` +
  `ON d.tenant_id = $1 AND d.id = jp."departmentId" ` +
  `LEFT JOIN "Designation" des ` +
  `ON des.tenant_id = $1 AND des.id = jp."designationId"`;

/**
 * _count.applications as a correlated subquery over
 * "JobApplication". count(*) is bigint; ::text pins the wire type
 * and Number() restores the JS number Prisma's _count returns
 * (exact to 2^53, far beyond any application count).
 */
const APPLICATIONS_COUNT =
  `(SELECT count(*)::text FROM "JobApplication" ja ` +
  `WHERE ja.tenant_id = $1 AND ja."jobPostingId" = jp.id) ` +
  `AS "applicationsCount"`;

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toRelation(
  id: unknown,
  name: unknown,
  slug: unknown,
): PostingRelationRow | null {
  // No joined row (NULL FK, or RLS-invisible cross-tenant row) maps
  // to a null include, exactly as Prisma returns it.
  return id === null || id === undefined
    ? null
    : { id: id as string, name: name as string, slug: slug as string };
}

/** Map one raw joined row to the exact Prisma JobPosting shape. */
export function mapJobPostingRow(row: Record<string, unknown>): JobPostingRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    departmentId: row.departmentId as string | null,
    designationId: row.designationId as string | null,
    location: row.location as string,
    employmentType: row.employmentType as string,
    salaryMin: row.salaryMin as number | null,
    salaryMax: row.salaryMax as number | null,
    salaryDisplay: row.salaryDisplay as string | null,
    description: row.description as string,
    requirements: row.requirements as string | null,
    responsibilities: row.responsibilities as string | null,
    benefits: row.benefits ?? null,
    deadline: toNullableDate(row.deadline),
    status: row.status as string,
    sortOrder: row.sortOrder as number,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    department: toRelation(row.deptId, row.deptName, row.deptSlug),
    designation: toRelation(row.desigId, row.desigName, row.desigSlug),
  };
}

function mapJobPostingAdminRow(
  row: Record<string, unknown>,
): JobPostingAdminRow {
  return {
    ...mapJobPostingRow(row),
    _count: { applications: Number(row.applicationsCount ?? 0) },
  };
}

/**
 * Escape a user-supplied contains needle for ILIKE ... ESCAPE '\' so
 * %, _ and \ match literally (Prisma contains semantics).
 */
export function escapeLikeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_FIELDS: readonly WriteField[] = [
  ['slug', 'slug'],
  ['title', 'title'],
  ['departmentId', '"departmentId"'],
  ['designationId', '"designationId"'],
  ['location', 'location'],
  ['employmentType', '"employmentType"'],
  ['salaryMin', '"salaryMin"'],
  ['salaryMax', '"salaryMax"'],
  ['salaryDisplay', '"salaryDisplay"'],
  ['description', 'description'],
  ['requirements', 'requirements'],
  ['responsibilities', 'responsibilities'],
  ['benefits', 'benefits', 'json'],
  ['deadline', 'deadline', 'date'],
  ['status', 'status'],
  ['sortOrder', '"sortOrder"'],
  ['createdById', '"createdById"'],
];

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** Prisma-shaped coded error (P2002/P2003/P2025 parity, packet16 pattern). */
function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505 -> P2002, 23503 -> P2003; anything else rethrows raw. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

type WriteKind = 'plain' | 'json' | 'date' | 'decimal';
type WriteField = readonly [key: string, column: string, kind?: WriteKind];

/**
 * Bind one provided (non-undefined) value. Dates bind ISO text cast
 * ::timestamptz AT TIME ZONE 'UTC' (stored TIMESTAMP(3) is Prisma
 * wall-time-as-UTC; a bare Date bind would shift by session TZ).
 * JSON binds text ::jsonb (node-pg would send JS arrays as PG arrays);
 * null binds SQL NULL (DbNull, as Prisma null on a Json? field).
 * Decimal binds exact text ::numeric, never a float.
 */
function bindValue(
  params: unknown[],
  value: unknown,
  kind: WriteKind = 'plain',
): string {
  if (kind === 'date') {
    params.push(
      value === null
        ? null
        : value instanceof Date
          ? value.toISOString()
          : new Date(value as string).toISOString(),
    );
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'json') {
    params.push(value === null ? null : JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'decimal') {
    if (value === null) {
      params.push(null);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('amount must be finite');
      params.push(String(value));
    } else {
      // Prisma.Decimal / exact string: toString is the exact decimal text.
      params.push(String(value));
    }
    return `$${params.length}::numeric`;
  }
  params.push(value);
  return `$${params.length}`;
}

/**
 * INSERT from provided fields only: undefined keys are omitted so DB
 * defaults apply exactly as Prisma @default; explicit null binds NULL.
 * id is app-generated (Prisma @default(uuid()) is client-side);
 * createdAt = updatedAt = tx now (UTC wall time).
 */
function buildInsert(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, randomUUID()];
  const cols = ['tenant_id', 'id'];
  const vals = ['$1', '$2'];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      cols.push(column);
      vals.push(bindValue(params, data[key], kind));
    }
  }
  cols.push('"createdAt"', '"updatedAt"');
  vals.push(NOW_UTC, NOW_UTC);
  return {
    sql:
      `INSERT INTO "${table}" AS ${alias} (${cols.join(', ')}) ` +
      `VALUES (${vals.join(', ')}) RETURNING ${columns}`,
    params,
  };
}

/** UPDATE provided fields only; updatedAt always bumps (Prisma @updatedAt). */
function buildUpdate(
  table: string,
  alias: string,
  columns: string,
  tenantId: string,
  id: string,
  data: Record<string, unknown>,
  fields: readonly WriteField[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [tenantId, id];
  const sets: string[] = [];
  for (const [key, column, kind] of fields) {
    if (data[key] !== undefined) {
      sets.push(`${column} = ${bindValue(params, data[key], kind)}`);
    }
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  return {
    sql:
      `UPDATE "${table}" AS ${alias} SET ${sets.join(', ')} ` +
      `WHERE ${alias}.tenant_id = $1 AND ${alias}.id = $2 ` +
      `RETURNING ${columns}`,
    params,
  };
}

export class JobPostingsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Public list in one read-only tenant transaction. Mirrors the
   * Prisma listPublic exactly (see header): page/perPage already
   * normalised by the service, identically on both paths; `now` is
   * the service's instant for the deadline visibility rule. One
   * deliberate deviation: `jp.id DESC` tiebreaker after
   * sortOrder/createdAt (skill: every list ordering gets a unique
   * tiebreaker; coupons list shape) — it only orders rows whose
   * sortOrder and createdAt both tie, where Prisma's order is
   * unspecified, keeping pagination stable across pages. Data +
   * count run in one transaction (Prisma runs them as two pooled
   * queries; one snapshot can only be more consistent).
   */
  async listPublic(
    tenantId: string,
    query: {
      department?: string;
      type?: string;
      location?: string;
      page: number;
      perPage: number;
      now: Date;
    },
  ): Promise<{
    data: JobPostingRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const { page, perPage } = query;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        // $1 is always the tenant id; further params append in order.
        const params: unknown[] = [tenantId];
        const conditions = ['jp.tenant_id = $1', `jp.status = 'PUBLISHED'`];
        params.push(query.now.toISOString());
        conditions.push(
          `(jp.deadline IS NULL OR jp.deadline > ($${params.length}::timestamptz AT TIME ZONE 'UTC'))`,
        );
        if (query.type) {
          params.push(query.type);
          conditions.push(`jp."employmentType" = $${params.length}`);
        }
        if (query.location) {
          params.push(escapeLikeContains(query.location));
          conditions.push(`jp.location ILIKE $${params.length} ESCAPE '\\'`);
        }
        if (query.department) {
          // Resolve by id OR slug within the tenant, exactly like
          // the Prisma department.findFirst; unknown = empty page.
          const deptRows = await tx.query(
            `SELECT d.id FROM "Department" d ` +
              `WHERE d.tenant_id = $1 AND (d.id = $2 OR d.slug = $2) ` +
              `LIMIT 1`,
            [tenantId, query.department],
          );
          if (deptRows.length === 0) {
            return {
              data: [],
              meta: { total: 0, page, perPage, totalPages: 0 },
            };
          }
          params.push(deptRows[0].id);
          conditions.push(`jp."departmentId" = $${params.length}`);
        }
        const where = conditions.join(' AND ');

        const rows = await tx.query(
          `SELECT ${POSTING_COLUMNS} FROM "JobPosting" jp ` +
            `${POSTING_JOINS} WHERE ${where} ` +
            `ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any posting count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "JobPosting" jp ` +
            `WHERE ${where}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapJobPostingRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single posting by slug within the tenant, with the
   * department/designation includes — or null. Visibility
   * (PUBLISHED / deadline) is NOT filtered here: the service applies
   * the identical checks and 404 on both paths, exactly as it does
   * over the Prisma row. Wrong-tenant slug = null, never an
   * existence leak.
   */
  async findPublicBySlug(
    tenantId: string,
    slug: string,
  ): Promise<JobPostingRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${POSTING_COLUMNS} FROM "JobPosting" jp ` +
            `${POSTING_JOINS} ` +
            `WHERE jp.tenant_id = $1 AND jp.slug = $2 LIMIT 1`,
          [tenantId, slug],
        );
        return rows.length > 0 ? mapJobPostingRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Admin list in one read-only tenant transaction. Mirrors the
   * Prisma listAdmin exactly: optional status equality filter,
   * department/designation includes + _count.applications, same
   * { data, meta } shape (page/perPage already normalised by the
   * service, identically on both paths), sortOrder asc then
   * createdAt desc, plus the `jp.id DESC` tiebreaker deviation
   * documented on listPublic. Data + count in one transaction.
   */
  async listAdmin(
    tenantId: string,
    query: { status?: string; page: number; perPage: number },
  ): Promise<{
    data: JobPostingAdminRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const { page, perPage } = query;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const conditions = ['jp.tenant_id = $1'];
        if (query.status) {
          params.push(query.status);
          conditions.push(`jp.status = $${params.length}`);
        }
        const where = conditions.join(' AND ');

        const rows = await tx.query(
          `SELECT ${POSTING_COLUMNS}, ${APPLICATIONS_COUNT} ` +
            `FROM "JobPosting" jp ${POSTING_JOINS} WHERE ${where} ` +
            `ORDER BY jp."sortOrder" ASC, jp."createdAt" DESC, jp.id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "JobPosting" jp ` +
            `WHERE ${where}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapJobPostingAdminRow),
          meta: {
            total,
            page,
            perPage,
            totalPages: Math.ceil(total / perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single admin posting by id within the tenant, with includes +
   * _count.applications — or null (service throws the identical
   * 404). Wrong-tenant id = null, never an existence leak.
   */
  async findAdmin(
    tenantId: string,
    id: string,
  ): Promise<JobPostingAdminRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${POSTING_COLUMNS}, ${APPLICATIONS_COUNT} ` +
            `FROM "JobPosting" jp ${POSTING_JOINS} ` +
            `WHERE jp.tenant_id = $1 AND jp.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapJobPostingAdminRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  // ---- Writes (packet17-E, 'job-postings.writes') ----

  private async assertDepartmentAndDesignation(
    tx: {
      query: (t: string, p?: unknown[]) => Promise<Record<string, unknown>[]>;
    },
    tenantId: string,
    departmentId?: string | null,
    designationId?: string | null,
  ): Promise<void> {
    if (departmentId) {
      const rows = await tx.query(
        `SELECT d.id FROM "Department" d ` +
          `WHERE d.tenant_id = $1 AND d.id = $2 LIMIT 1`,
        [tenantId, departmentId],
      );
      if (rows.length === 0) {
        throw new NotFoundException('Department not found');
      }
    }
    if (designationId) {
      const rows = await tx.query(
        `SELECT des.id FROM "Designation" des ` +
          `WHERE des.tenant_id = $1 AND des.id = $2 LIMIT 1`,
        [tenantId, designationId],
      );
      if (rows.length === 0) {
        throw new NotFoundException('Designation not found');
      }
    }
  }

  /** Include read-back in the write tx (Prisma include: POSTING_INCLUDE). */
  private async findWithIncludes(
    tx: {
      query: (t: string, p?: unknown[]) => Promise<Record<string, unknown>[]>;
    },
    tenantId: string,
    id: string,
  ): Promise<JobPostingRow> {
    const rows = await tx.query(
      `SELECT ${POSTING_COLUMNS} FROM "JobPosting" jp ${POSTING_JOINS} ` +
        `WHERE jp.tenant_id = $1 AND jp.id = $2 LIMIT 1`,
      [tenantId, id],
    );
    return mapJobPostingRow(rows[0]);
  }

  async create(
    tenantId: string,
    data: Record<string, unknown>,
    baseSlug: string,
    validate: () => void,
  ): Promise<JobPostingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.assertDepartmentAndDesignation(
          tx,
          tenantId,
          data.departmentId as string | null,
          data.designationId as string | null,
        );
        validate();
        let slug = baseSlug;
        let n = 2;
        for (;;) {
          const taken = await tx.query(
            `SELECT jp.id FROM "JobPosting" jp ` +
              `WHERE jp.tenant_id = $1 AND jp.slug = $2 LIMIT 1`,
            [tenantId, slug],
          );
          if (taken.length === 0) break;
          slug = `${baseSlug}-${n++}`;
        }
        const { sql, params } = buildInsert(
          'JobPosting',
          'jp',
          'jp.id',
          tenantId,
          { ...data, slug },
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          return await this.findWithIncludes(
            tx,
            tenantId,
            rows[0].id as string,
          );
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  async update(
    tenantId: string,
    id: string,
    data: Record<string, unknown>,
    validate: (existing: JobPostingRow) => void,
  ): Promise<JobPostingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT ${POSTING_COLUMNS} FROM "JobPosting" jp ${POSTING_JOINS} ` +
            `WHERE jp.tenant_id = $1 AND jp.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (JobPosting)');
        }
        await this.assertDepartmentAndDesignation(
          tx,
          tenantId,
          data.departmentId as string | null | undefined,
          data.designationId as string | null | undefined,
        );
        validate(mapJobPostingRow(current[0]));
        const { sql, params } = buildUpdate(
          'JobPosting',
          'jp',
          'jp.id',
          tenantId,
          id,
          data,
          WRITE_FIELDS,
        );
        try {
          const rows = await tx.query(sql, params);
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (JobPosting)',
            );
          }
          return await this.findWithIncludes(tx, tenantId, id);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }
}
