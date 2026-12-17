import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for campaigns (packet5 reads; packet17-G writes,
 * dual-path flag-off, coupons/designations pattern). Reads
 * ('campaigns.reads'): findAllTemplates, findTemplate, findAll,
 * findOne. Writes ('campaigns.writes'): template + campaign
 * create/update/remove, each ONE read-write withTenant tx folding
 * the Prisma existence/template checks in (missing template ->
 * NotFound 'Template not found'; missing campaign -> P2025,
 * service maps to 'Campaign not found'; non-draft remove ->
 * BadRequest, same messages/order as Prisma).
 *
 * EXCLUSION — sendCampaign/sendTest DB legs: packet29-E
 *   'campaigns.send-claim' (campaigns-send-drizzle.repository.ts);
 *   email-queue enqueue stays external. Formerly pinned: the send path. It reads the campaign +
 *   template, flips status, enqueues per-recipient mail and writes
 *   sent/failed totals — a write/send flow, never a read closure.
 *   Unlike coupons update/remove (which inherit the flipped findOne
 *   existence read), the write/send paths here keep their internal
 *   existence/content reads on Prisma too (CampaignsService
 *   prismaFindTemplate/prismaFindOne), so with 'campaigns.reads'
 *   enabled a send still reads and writes through one path and can
 *   never act on a row the read closure served. Pinned by test.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here: the tenant_id -> tenantId alias, TIMESTAMP(3) without time
 * zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), the CampaignStatus enum, the JSONB columns, and
 * the template relation includes. There is no
 * database/schema/email-campaign.ts yet, so the row types below are
 * declared here in Prisma model order; they must be checked against
 * that schema file when the integration packet adds it (golden
 * proof, DEC-22).
 *
 * JSONB columns (EmailTemplate.variables, EmailCampaign.recipients,
 * EmailCampaign.segmentFilter) are passed through untouched: pg
 * already parses JSONB into the same JS value Prisma returns
 * (array/object/primitive), and SQL NULL arrives as null. Never
 * stringified, re-parsed or defaulted — the []/{} column defaults
 * are stored values, not read-time fallbacks, so a stored NULL
 * stays null exactly as on the Prisma read. (DbNull vs JsonNull
 * both surface as null on the Prisma read too; cms-pages
 * precedent. The golden corpus must pin that on a real DB before
 * any flip.)
 *
 * status is the CampaignStatus enum: pg returns it as its text
 * label, identical to Prisma's enum string. The optional status
 * filter binds `$n::"CampaignStatus"` (employees precedent) so an
 * invalid status errors instead of silently matching nothing —
 * Prisma likewise rejects an invalid enum value rather than
 * returning an empty page (the error class differs; both are 500s,
 * never a wrong-shape 200).
 *
 * The template includes are LEFT JOINs on "EmailTemplate" with the
 * tenant predicate inside the join condition: Prisma loads the
 * relation under RLS, so a cross-tenant (corrupt) template is
 * invisible there; here it yields template: null instead of
 * leaking the other tenant's template. A same-tenant template (the
 * FK target, the only reachable case in practice) maps to the
 * exact include shape — { id, name } for findAll, the full
 * EmailTemplate row for findOne — and a null templateId yields
 * template: null, as Prisma does.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "EmailTemplate" and "EmailCampaign") AND every query/join
 * carries an explicit tenant_id = $1 predicate. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input. Note the Prisma path has NO
 * tenant filter in the query itself — it relies on RLS alone; the
 * explicit predicates here only narrow to the same rows.
 *
 * Write semantics matched to Prisma: id app-generated;
 * createdAt=updatedAt=(now() AT TIME ZONE 'UTC'), updatedAt bumped
 * on update incl. empty-data; undefined stripped; variables/
 * recipients/segmentFilter null-or-undefined -> column defaults
 * on create (service ?? undefined) and stripped on update;
 * JSONB binds JSON text ::jsonb; scheduledAt binds ISO text via
 * ($n::timestamptz AT TIME ZONE 'UTC'); template name unique race
 * 23505 -> P2002, FK 23503 -> P2003. Campaign status/totals/sentAt
 * are never written by CRUD (send path owns them, pinned).
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * closure flag off is the rollback. Selection
 * lives in CampaignsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** EmailTemplate scalars in Prisma model order. */
export interface EmailTemplateRow {
  tenantId: string;
  id: string;
  name: string;
  subject: string;
  body: string;
  variables: unknown;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** EmailCampaign scalars in Prisma model order. */
export interface EmailCampaignRow {
  tenantId: string;
  id: string;
  name: string;
  subject: string;
  templateId: string | null;
  content: string | null;
  recipients: unknown;
  segmentFilter: unknown;
  scheduledAt: Date | null;
  sentAt: Date | null;
  status: string;
  totalSent: number;
  totalFailed: number;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** findAll row: Prisma include { template: { select: { id, name } } }. */
export type EmailCampaignListRow = EmailCampaignRow & {
  template: { id: string; name: string } | null;
};

/** findOne row: Prisma include { template: true }. */
export type EmailCampaignDetailRow = EmailCampaignRow & {
  template: EmailTemplateRow | null;
};

/**
 * EmailTemplate column list in Prisma model order, aliased to
 * Prisma field names so the mapped object (and its JSON key order)
 * matches a Prisma row exactly. Only tenant_id needs an alias; the
 * rest are already the quoted camelCase column names from the
 * baseline migration. `prefix` namespaces the aliases for the
 * findOne join, where campaign and template columns would collide.
 */
function templateColumns(alias: string, prefix: string): string {
  return [
    `${alias}.tenant_id AS "${prefix}tenantId"`,
    `${alias}.id AS "${prefix}id"`,
    `${alias}.name AS "${prefix}name"`,
    `${alias}.subject AS "${prefix}subject"`,
    `${alias}.body AS "${prefix}body"`,
    `${alias}.variables AS "${prefix}variables"`,
    `${alias}."isActive" AS "${prefix}isActive"`,
    `(${alias}."createdAt" AT TIME ZONE 'UTC') AS "${prefix}createdAt"`,
    `(${alias}."updatedAt" AT TIME ZONE 'UTC') AS "${prefix}updatedAt"`,
  ].join(', ');
}

const TEMPLATE_COLUMNS = templateColumns('t', '');
const JOINED_TEMPLATE_COLUMNS = templateColumns('t', 'template');

/** EmailCampaign column list in Prisma model order (alias c). */
const CAMPAIGN_COLUMNS = [
  'c.tenant_id AS "tenantId"',
  'c.id',
  'c.name',
  'c.subject',
  'c."templateId"',
  'c.content',
  'c.recipients',
  'c."segmentFilter"',
  `(c."scheduledAt" AT TIME ZONE 'UTC') AS "scheduledAt"`,
  `(c."sentAt" AT TIME ZONE 'UTC') AS "sentAt"`,
  'c.status',
  'c."totalSent"',
  'c."totalFailed"',
  'c."createdBy"',
  `(c."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(c."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/**
 * Map one raw tx.query row to the exact Prisma EmailTemplate shape.
 * `prefix` reads the findOne join's namespaced aliases; the nested
 * object itself is built in Prisma model order either way.
 */
export function mapEmailTemplateRow(
  row: Record<string, unknown>,
  prefix = '',
): EmailTemplateRow {
  return {
    tenantId: row[`${prefix}tenantId`] as string,
    id: row[`${prefix}id`] as string,
    name: row[`${prefix}name`] as string,
    subject: row[`${prefix}subject`] as string,
    body: row[`${prefix}body`] as string,
    // JSONB passthrough: pg's parsed value, SQL NULL -> null.
    variables: row[`${prefix}variables`] ?? null,
    isActive: row[`${prefix}isActive`] as boolean,
    createdAt: toDate(row[`${prefix}createdAt`]),
    updatedAt: toDate(row[`${prefix}updatedAt`]),
  };
}

/** Map one raw tx.query row to the exact Prisma EmailCampaign shape. */
export function mapEmailCampaignRow(
  row: Record<string, unknown>,
): EmailCampaignRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    name: row.name as string,
    subject: row.subject as string,
    templateId: row.templateId as string | null,
    content: row.content as string | null,
    // JSONB passthrough: pg's parsed value, SQL NULL -> null.
    recipients: row.recipients ?? null,
    segmentFilter: row.segmentFilter ?? null,
    scheduledAt: toNullableDate(row.scheduledAt),
    sentAt: toNullableDate(row.sentAt),
    status: row.status as string,
    totalSent: row.totalSent as number,
    totalFailed: row.totalFailed as number,
    createdBy: row.createdBy as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export function mapCampaignListRow(
  row: Record<string, unknown>,
): EmailCampaignListRow {
  return {
    ...mapEmailCampaignRow(row),
    template:
      row.templateRowId === null || row.templateRowId === undefined
        ? null
        : {
            id: row.templateRowId as string,
            name: row.templateName as string,
          },
  };
}

export function mapCampaignDetailRow(
  row: Record<string, unknown>,
): EmailCampaignDetailRow {
  return {
    ...mapEmailCampaignRow(row),
    template:
      row.templateid === null || row.templateid === undefined
        ? null
        : mapEmailTemplateRow(row, 'template'),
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

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** pg 23505/23503 -> Prisma P2002/P2003; anything else rethrows. */
function rethrowPgAsPrisma(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (EmailTemplate)', err);
  }
  if (code === '23503') {
    throw codedError('P2003', 'Foreign key constraint failed (campaigns)', err);
  }
  throw err;
}

export interface TemplateWriteInput {
  name?: string;
  subject?: string;
  body?: string;
  variables?: unknown;
  isActive?: boolean;
}

export interface CampaignWriteInput {
  name?: string;
  subject?: string;
  templateId?: string | null;
  content?: string | null;
  recipients?: unknown;
  segmentFilter?: unknown;
  scheduledAt?: Date | string | null;
}

export class CampaignsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full template list in one read-only tenant transaction. Mirrors
   * the Prisma findAllTemplates exactly: no filter, no
   * pagination/meta (the service returns the bare array),
   * createdAt desc. One deliberate deviation: `id DESC` tiebreaker
   * (skill: every list ordering gets a unique tiebreaker; coupons
   * list shape) — it only orders rows whose createdAt ties, where
   * Prisma's order is unspecified.
   */
  async findAllTemplates(tenantId: string): Promise<EmailTemplateRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${TEMPLATE_COLUMNS} ` +
            `FROM "EmailTemplate" t WHERE t.tenant_id = $1 ` +
            `ORDER BY t."createdAt" DESC, t.id DESC`,
          [tenantId],
        );
        return rows.map((row) => mapEmailTemplateRow(row));
      },
      READ_OPTIONS,
    );
  }

  /**
   * Single template by id within the tenant — or null (service
   * throws the identical 404). Wrong-tenant id = null, never an
   * existence leak.
   */
  async findTemplate(
    tenantId: string,
    id: string,
  ): Promise<EmailTemplateRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${TEMPLATE_COLUMNS} ` +
            `FROM "EmailTemplate" t ` +
            `WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapEmailTemplateRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Paginated campaign list with the template { id, name } include
   * and the optional status filter, in one read-only tenant
   * transaction. Mirrors the Prisma findAll exactly: same
   * { data, meta } shape (page/perPage already normalised by the
   * service, identically on both paths — perPage clamped, page
   * passed through), createdAt desc. Data + count run in one
   * transaction (Prisma runs them as two pooled queries; one
   * snapshot can only be more consistent). One deliberate
   * deviation: `c.id DESC` tiebreaker inside previously-
   * unspecified createdAt-tie order, keeping pagination stable
   * across pages.
   */
  async findAll(
    tenantId: string,
    page: number,
    perPage: number,
    status?: string,
  ): Promise<{
    data: EmailCampaignListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        // $1 is always the tenant id; the status filter, when
        // present, takes $2 and shifts LIMIT/OFFSET by one.
        const statusClause = status
          ? ` AND c.status = $2::"CampaignStatus"`
          : '';
        const limitPlaceholder = status ? '$3' : '$2';
        const offsetPlaceholder = status ? '$4' : '$3';
        const params: unknown[] = status
          ? [tenantId, status, perPage, (page - 1) * perPage]
          : [tenantId, perPage, (page - 1) * perPage];

        const rows = await tx.query(
          `SELECT ${CAMPAIGN_COLUMNS}, ` +
            `t.id AS "templateRowId", t.name AS "templateName" ` +
            `FROM "EmailCampaign" c ` +
            `LEFT JOIN "EmailTemplate" t ` +
            `ON t.tenant_id = $1 AND t.id = c."templateId" ` +
            `WHERE c.tenant_id = $1${statusClause} ` +
            `ORDER BY c."createdAt" DESC, c.id DESC ` +
            `LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
          params,
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any campaign count). Same tenant + status
        // predicates as the data query, so meta.total matches the
        // filtered page exactly as Prisma's count({ where }) does.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "EmailCampaign" c ` +
            `WHERE c.tenant_id = $1${statusClause}`,
          status ? [tenantId, status] : [tenantId],
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapCampaignListRow),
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
   * Single campaign by id within the tenant, with the full template
   * include — or null (service throws the identical 404).
   * Wrong-tenant id = null, never an existence leak.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<EmailCampaignDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${CAMPAIGN_COLUMNS}, ${JOINED_TEMPLATE_COLUMNS} ` +
            `FROM "EmailCampaign" c ` +
            `LEFT JOIN "EmailTemplate" t ` +
            `ON t.tenant_id = $1 AND t.id = c."templateId" ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        return rows.length > 0 ? mapCampaignDetailRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** createTemplate leg. */
  async createTemplate(
    tenantId: string,
    input: TemplateWriteInput & { name: string; subject: string; body: string },
  ): Promise<EmailTemplateRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "EmailTemplate" AS t ` +
              `(tenant_id, id, name, subject, body, variables, ` +
              `"isActive", "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, ` +
              `${NOW_UTC}, ${NOW_UTC}) RETURNING ${TEMPLATE_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.subject,
              input.body,
              JSON.stringify(input.variables ?? []),
              input.isActive ?? true,
            ],
          );
          return mapEmailTemplateRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** updateTemplate leg: existence via RETURNING count (P2025). */
  async updateTemplate(
    tenantId: string,
    id: string,
    input: TemplateWriteInput,
  ): Promise<EmailTemplateRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const scalar: Array<[keyof TemplateWriteInput, string]> = [
          ['name', 'name'],
          ['subject', 'subject'],
          ['body', 'body'],
          ['isActive', '"isActive"'],
        ];
        for (const [key, column] of scalar) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        if (input.variables != null) {
          params.push(JSON.stringify(input.variables));
          sets.push(`variables = $${params.length}::jsonb`);
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "EmailTemplate" AS t SET ${sets.join(', ')} ` +
              `WHERE t.tenant_id = $1 AND t.id = $2 ` +
              `RETURNING ${TEMPLATE_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (EmailTemplate)');
          }
          return mapEmailTemplateRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** removeTemplate leg (campaigns SET NULL via FK, as Prisma). */
  async removeTemplate(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `DELETE FROM "EmailTemplate" AS t ` +
              `WHERE t.tenant_id = $1 AND t.id = $2 RETURNING t.id`,
            [tenantId, id],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to delete not found (EmailTemplate)');
          }
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** In-tx template existence (Prisma prismaFindTemplate parity). */
  private async assertTemplate(
    tx: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> },
    tenantId: string,
    templateId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT t.id FROM "EmailTemplate" t ` +
        `WHERE t.tenant_id = $1 AND t.id = $2 LIMIT 1`,
      [tenantId, templateId],
    );
    if (rows.length === 0) throw new NotFoundException('Template not found');
  }

  /** create campaign leg: template check + INSERT in one tx. */
  async createCampaign(
    tenantId: string,
    input: CampaignWriteInput & { name: string; subject: string },
  ): Promise<EmailCampaignRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (input.templateId) {
          await this.assertTemplate(tx, tenantId, input.templateId);
        }
        try {
          const rows = await tx.query(
            `INSERT INTO "EmailCampaign" AS c ` +
              `(tenant_id, id, name, subject, "templateId", content, ` +
              `recipients, "segmentFilter", "scheduledAt", "sentAt", ` +
              `status, "totalSent", "totalFailed", "createdBy", ` +
              `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, ` +
              `$6, $7::jsonb, $8::jsonb, ` +
              `($9::timestamptz AT TIME ZONE 'UTC'), NULL, 'draft', ` +
              `0, 0, NULL, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${CAMPAIGN_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              input.name,
              input.subject,
              input.templateId ?? null,
              input.content ?? null,
              JSON.stringify(input.recipients ?? []),
              JSON.stringify(input.segmentFilter ?? {}),
              input.scheduledAt == null
                ? null
                : new Date(input.scheduledAt).toISOString(),
            ],
          );
          return mapEmailCampaignRow(rows[0]);
        } catch (err) {
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update campaign leg: existence (P2025) -> template check ->
   * provided-fields UPDATE. recipients/segmentFilter set only when
   * truthy (service { set } semantics); scheduledAt null clears.
   */
  async updateCampaign(
    tenantId: string,
    id: string,
    input: CampaignWriteInput,
  ): Promise<EmailCampaignRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT c.id FROM "EmailCampaign" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to update not found (EmailCampaign)');
        }
        if (input.templateId) {
          await this.assertTemplate(tx, tenantId, input.templateId);
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const scalar: Array<[keyof CampaignWriteInput, string]> = [
          ['name', 'name'],
          ['subject', 'subject'],
          ['templateId', '"templateId"'],
          ['content', 'content'],
        ];
        for (const [key, column] of scalar) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        if (input.recipients) {
          params.push(JSON.stringify(input.recipients));
          sets.push(`recipients = $${params.length}::jsonb`);
        }
        if (input.segmentFilter) {
          params.push(JSON.stringify(input.segmentFilter));
          sets.push(`"segmentFilter" = $${params.length}::jsonb`);
        }
        if (input.scheduledAt !== undefined) {
          params.push(
            input.scheduledAt === null
              ? null
              : new Date(input.scheduledAt).toISOString(),
          );
          sets.push(
            `"scheduledAt" = ($${params.length}::timestamptz AT TIME ZONE 'UTC')`,
          );
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "EmailCampaign" AS c SET ${sets.join(', ')} ` +
              `WHERE c.tenant_id = $1 AND c.id = $2 ` +
              `RETURNING ${CAMPAIGN_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (EmailCampaign)');
          }
          return mapEmailCampaignRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowPgAsPrisma(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** remove campaign leg: draft-only guard + DELETE in one tx. */
  async removeCampaign(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT c.status AS status FROM "EmailCampaign" c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw codedError('P2025', 'Record to delete not found (EmailCampaign)');
        }
        if (current[0].status !== 'draft') {
          throw new BadRequestException('Only draft campaigns can be deleted');
        }
        const rows = await tx.query(
          `DELETE FROM "EmailCampaign" AS c ` +
            `WHERE c.tenant_id = $1 AND c.id = $2 RETURNING c.id`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to delete not found (EmailCampaign)');
        }
      },
      WRITE_OPTIONS,
    );
  }
}
