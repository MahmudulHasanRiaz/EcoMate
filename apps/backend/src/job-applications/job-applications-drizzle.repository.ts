import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';

/**
 * Drizzle path for job-applications (packet13-D reads +
 * packet18c writes, dual-path flag-off, tags pattern). Reads:
 * listAdmin, findAdmin, downloadCv metadata. Writes
 * ('job-applications.writes'): apply posting+insert legs,
 * update, deleteCv clear leg — storage upload/delete stay in
 * the service outside the tx, in Prisma-path order.
 *
 * PII shape pinned, no widening: the column list is exactly the
 * Prisma JobApplication scalar set the admin reads already return
 * (fullName/email/phone/coverLetter/cvUrl/internalNote/...), and
 * the CV download select stays { cvUrl, cvOriginalName } only.
 * Nothing here selects a field the Prisma path does not.
 *
 * Parameterized pure SQL on tx.query (SQL-first, DEC-1): $1 is the
 * tenant id in every query/join (explicit tenant_id = $1 defence
 * in depth on top of withTenant RLS), timestamps AT TIME ZONE
 * 'UTC' to reproduce Prisma's TIMESTAMP(3) wall-time-as-UTC
 * reading on any host TZ. The jobPosting include is a LEFT JOIN
 * with its own tenant predicate: under RLS a cross-tenant posting
 * is invisible to Prisma's include (null), and the explicit
 * predicate narrows to the same rows.
 *
 * Failure contract: errors surface; no silent Prisma fallback.
 * Selection lives in JobApplicationsService via
 * ClosureFlagsService ('job-applications.reads', registry entry
 * lands in the integration packet); this repository is
 * flag-agnostic.
 */

export interface JobApplicationRow {
  tenantId: string;
  id: string;
  jobPostingId: string;
  fullName: string;
  email: string;
  phone: string;
  coverLetter: string | null;
  cvUrl: string | null;
  cvOriginalName: string | null;
  cvDeletedAt: Date | null;
  cvDeletedById: string | null;
  portfolioUrl: string | null;
  status: string;
  internalNote: string | null;
  reviewedById: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type JobApplicationListRow = JobApplicationRow & {
  jobPosting: { id: string; title: string; slug: string } | null;
};

export type JobApplicationDetailRow = JobApplicationRow & {
  jobPosting: {
    id: string;
    title: string;
    slug: string;
    location: string;
    employmentType: string;
  } | null;
};

const APPLICATION_COLUMNS = [
  'a.tenant_id AS "tenantId"',
  'a.id',
  'a."jobPostingId"',
  'a."fullName"',
  'a.email',
  'a.phone',
  'a."coverLetter"',
  'a."cvUrl"',
  'a."cvOriginalName"',
  `(a."cvDeletedAt" AT TIME ZONE 'UTC') AS "cvDeletedAt"`,
  'a."cvDeletedById"',
  'a."portfolioUrl"',
  'a.status',
  'a."internalNote"',
  'a."reviewedById"',
  `(a."reviewedAt" AT TIME ZONE 'UTC') AS "reviewedAt"`,
  `(a."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export function mapJobApplicationRow(
  row: Record<string, unknown>,
): JobApplicationRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    jobPostingId: row.jobPostingId as string,
    fullName: row.fullName as string,
    email: row.email as string,
    phone: row.phone as string,
    coverLetter: row.coverLetter as string | null,
    cvUrl: row.cvUrl as string | null,
    cvOriginalName: row.cvOriginalName as string | null,
    cvDeletedAt: toDateOrNull(row.cvDeletedAt),
    cvDeletedById: row.cvDeletedById as string | null,
    portfolioUrl: row.portfolioUrl as string | null,
    status: row.status as string,
    internalNote: row.internalNote as string | null,
    reviewedById: row.reviewedById as string | null,
    reviewedAt: toDateOrNull(row.reviewedAt),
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

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (JobApplication)', err);
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (JobApplication)',
      err,
    );
  }
  throw err;
}

export class JobApplicationsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** Mirrors listAdmin: optional jobId/status filters, createdAt
   * desc (id ASC tiebreaker only orders Prisma-unspecified ties),
   * same { data, meta } shape. Data+count in one read-only tx. */
  async listAdmin(
    tenantId: string,
    query: { jobId?: string; status?: string; page: number; perPage: number },
  ): Promise<{
    data: JobApplicationListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const { page, perPage } = query;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['a.tenant_id = $1'];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        if (query.jobId) where.push(`a."jobPostingId" = ${bind(query.jobId)}`);
        if (query.status) where.push(`a.status = ${bind(query.status)}`);
        const whereSql = where.join(' AND ');
        const limit = bind(perPage);
        const offset = bind((page - 1) * perPage);
        const rows = await tx.query(
          `SELECT ${APPLICATION_COLUMNS}, ` +
            `p.id AS "posting__id", p.title AS "posting__title", ` +
            `p.slug AS "posting__slug" ` +
            `FROM "JobApplication" a ` +
            `LEFT JOIN "JobPosting" p ON p.id = a."jobPostingId" ` +
            `AND p.tenant_id = $1 ` +
            `WHERE ${whereSql} ` +
            `ORDER BY a."createdAt" DESC, a.id ASC ` +
            `LIMIT ${limit} OFFSET ${offset}`,
          params,
        );
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "JobApplication" a ` +
            `WHERE ${whereSql}`,
          params.slice(0, params.length - 2),
        );
        const total = Number(countRows[0]?.total ?? 0);
        return {
          data: rows.map((row) => ({
            ...mapJobApplicationRow(row),
            jobPosting:
              row.posting__id === null || row.posting__id === undefined
                ? null
                : {
                    id: row.posting__id as string,
                    title: row.posting__title as string,
                    slug: row.posting__slug as string,
                  },
          })),
          meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
        };
      },
      READ_OPTIONS,
    );
  }

  async findAdmin(
    tenantId: string,
    id: string,
  ): Promise<JobApplicationDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${APPLICATION_COLUMNS}, ` +
            `p.id AS "posting__id", p.title AS "posting__title", ` +
            `p.slug AS "posting__slug", p.location AS "posting__location", ` +
            `p."employmentType" AS "posting__employmentType" ` +
            `FROM "JobApplication" a ` +
            `LEFT JOIN "JobPosting" p ON p.id = a."jobPostingId" ` +
            `AND p.tenant_id = $1 ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        return {
          ...mapJobApplicationRow(row),
          jobPosting:
            row.posting__id === null || row.posting__id === undefined
              ? null
              : {
                  id: row.posting__id as string,
                  title: row.posting__title as string,
                  slug: row.posting__slug as string,
                  location: row.posting__location as string,
                  employmentType: row.posting__employmentType as string,
                },
        };
      },
      READ_OPTIONS,
    );
  }

  /** downloadCv metadata select only — exactly the Prisma select. */
  async findCvMeta(
    tenantId: string,
    id: string,
  ): Promise<{ cvUrl: string | null; cvOriginalName: string | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT "cvUrl", "cvOriginalName" FROM "JobApplication" ` +
            `WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return {
          cvUrl: rows[0].cvUrl as string | null,
          cvOriginalName: rows[0].cvOriginalName as string | null,
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet18c, 'job-applications.writes') ──────────────
  // PII (name/email/phone/cover letter/CV key) bound-params only,
  // never logged. Storage upload/delete stay in the service,
  // outside the write tx, in Prisma-path order (posting leg ->
  // upload -> insert; CV-state leg -> delete -> clear).

  /** apply posting leg (exact Prisma select). */
  async postingForApply(
    tenantId: string,
    slug: string,
  ): Promise<{ id: string; status: string; deadline: Date | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT p.id, p.status, ` +
            `(p.deadline AT TIME ZONE 'UTC') AS deadline ` +
            `FROM "JobPosting" AS p ` +
            `WHERE p.tenant_id = $1 AND p.slug = $2 LIMIT 1`,
          [tenantId, slug],
        );
        if (rows.length === 0) return null;
        return {
          id: rows[0].id as string,
          status: rows[0].status as string,
          deadline: toDateOrNull(rows[0].deadline),
        };
      },
      READ_OPTIONS,
    );
  }

  /** apply insert leg; returns { id } only (Prisma select parity). */
  async createApplication(
    tenantId: string,
    input: {
      jobPostingId: string;
      fullName: string;
      email: string;
      phone: string;
      coverLetter: string | null;
      cvUrl: string;
      cvOriginalName: string;
      portfolioUrl: string | null;
    },
  ): Promise<{ id: string }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `INSERT INTO "JobApplication" AS a ` +
              `(tenant_id, id, "jobPostingId", "fullName", email, ` +
              `phone, "coverLetter", "cvUrl", "cvOriginalName", ` +
              `"portfolioUrl", status, "createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ` +
              `$11, ${NOW_UTC}, ${NOW_UTC}) RETURNING a.id`,
            [
              tenantId,
              randomUUID(),
              input.jobPostingId,
              input.fullName,
              input.email,
              input.phone,
              input.coverLetter,
              input.cvUrl,
              input.cvOriginalName,
              input.portfolioUrl,
              'NEW',
            ],
          );
          return { id: rows[0].id as string };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * update: existence (404) -> transition guard (exact message)
   * -> UPDATE + posting include load, one tx.
   */
  async updateApplication(
    tenantId: string,
    id: string,
    input: { status?: string; internalNote?: string | null },
    reviewerId: string | undefined,
    allowedTransitions: Record<string, string[]>,
  ): Promise<JobApplicationListRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT a.status, a."reviewedById" FROM "JobApplication" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Application not found');
        }
        const existingStatus = current[0].status as string;
        if (
          input.status !== undefined &&
          input.status !== existingStatus
        ) {
          const allowed = allowedTransitions[existingStatus] ?? [];
          if (!allowed.includes(input.status)) {
            throw new BadRequestException(
              `Cannot move an application from ${existingStatus} to ${input.status}`,
            );
          }
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        sets.push(
          `"reviewedById" = ${bind(
            reviewerId ?? (current[0].reviewedById as string | null),
          )}`,
        );
        sets.push(`"reviewedAt" = ${NOW_UTC}`);
        if (input.status !== undefined) {
          sets.push(`status = ${bind(input.status)}`);
        }
        if (input.internalNote !== undefined) {
          sets.push(`"internalNote" = ${bind(input.internalNote)}`);
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        const rows = await tx.query(
          `UPDATE "JobApplication" AS a SET ${sets.join(', ')} ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 ` +
            `RETURNING ${APPLICATION_COLUMNS}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (JobApplication)',
          );
        }
        return this.withPosting(tx, tenantId, rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** deleteCv state leg (cvUrl only, no widening). */
  async applicationCvState(
    tenantId: string,
    id: string,
  ): Promise<{ cvUrl: string | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT a."cvUrl" FROM "JobApplication" AS a ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return { cvUrl: rows[0].cvUrl as string | null };
      },
      READ_OPTIONS,
    );
  }

  /** deleteCv clear leg (storage delete already done in service). */
  async clearCv(
    tenantId: string,
    id: string,
    deletedById?: string,
  ): Promise<JobApplicationListRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "JobApplication" AS a SET "cvUrl" = NULL, ` +
            `"cvDeletedAt" = ${NOW_UTC}, "cvDeletedById" = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE a.tenant_id = $1 AND a.id = $2 ` +
            `RETURNING ${APPLICATION_COLUMNS}`,
          [tenantId, id, deletedById ?? null],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (JobApplication)',
          );
        }
        return this.withPosting(tx, tenantId, rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** jobPosting {id,title,slug} include attach (same tx). */
  private async withPosting(
    tx: TenantTx,
    tenantId: string,
    row: Record<string, unknown>,
  ): Promise<JobApplicationListRow> {
    const application = mapJobApplicationRow(row);
    const postingRows = await tx.query(
      `SELECT p.id, p.title, p.slug FROM "JobPosting" AS p ` +
        `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, application.jobPostingId],
    );
    return {
      ...application,
      jobPosting:
        postingRows.length === 0
          ? null
          : {
              id: postingRows[0].id as string,
              title: postingRows[0].title as string,
              slug: postingRows[0].slug as string,
            },
    };
  }
}
