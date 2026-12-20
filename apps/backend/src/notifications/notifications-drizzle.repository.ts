import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { JsonValue } from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for notifications (packet5 reads; packet17-G writes,
 * dual-path flag-off, coupons/designations pattern). Reads
 * ('notifications.reads'): findAllSettings + findAllLogs. Writes
 * ('notifications.writes'): createSetting upsert + updateSetting +
 * removeSetting, each ONE read-write withTenant tx; the Prisma
 * findFirst existence checks fold into the write's RETURNING
 * row-count (0 rows = P2025, service maps to its NotFound).
 *
 * Packet50-B 'notifications.send-log' (flag OFF) converts
 * sendNotification whole-op in
 * notifications-send-log-drizzle.repository.ts (both DB legs
 * under one flag, dispatch external/shared, never split).
 *
 * Write semantics matched to Prisma: id app-generated (uuid()
 * client-side); createdAt = updatedAt = (now() AT TIME ZONE 'UTC')
 * on insert, updatedAt bumped on update/upsert-update leg incl.
 * empty-data updates; undefined fields stripped (upsert provided-
 * only CASE legs, defaults enabled=true/config='{}' on insert);
 * config binds JSON text ::jsonb (null = SQL NULL = Prisma DbNull);
 * unique (tenant_id,channel,type) race 23505 rethrown as P2002.
 *
 * PII — NotificationLog rows carry recipient (email/phone), subject,
 * content and metadata (performedBy). This read returns EXACTLY the
 * columns/shape Prisma returns today: no extra column, join or
 * relation, no widening, and nothing here logs row contents. The
 * explicit tenant_id = $1 predicate plus withTenant RLS is the same
 * tenant boundary the Prisma path relies on (RLS alone there); it
 * only narrows to the same rows, so a cross-tenant log/setting is
 * invisible here exactly as there.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and it gives exact control over the shape traps
 * here: the tenant_id -> tenantId alias, TIMESTAMP(3) without time
 * zone (pg would otherwise parse in the process time zone;
 * `AT TIME ZONE 'UTC'` reproduces Prisma's wall-time-as-UTC reading
 * on any host TZ), and the JSONB config/metadata. There is no
 * database/schema/notification*.ts yet, so the row types below are
 * declared here in Prisma model order; they must be checked against
 * that schema file when the integration packet adds it (golden
 * proof, DEC-22).
 *
 * `config`/`metadata` are passed through untouched: pg already
 * parses JSONB into the same JS value Prisma returns
 * (object/array/primitive), and SQL NULL arrives as null. Never
 * stringified, re-parsed or defaulted (cms-pages precedent; DbNull
 * vs JsonNull both surface as null on the Prisma read too — the
 * golden corpus must pin that on a real DB before any flip).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (RLS FORCE + tenant_isolation policy on
 * "NotificationSetting" and "NotificationLog") AND every query
 * carries an explicit tenant_id = $1 predicate. The tenantId
 * argument must come from requireTenantId() (validated request
 * context), never from request input.
 *
 * Failure contract: errors surface to the caller. There is no silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'notifications.reads' closure flag off is the rollback. Selection
 * lives in NotificationsService via ClosureFlagsService; this
 * repository is flag-agnostic.
 */

/** NotificationSetting scalars in Prisma model order. */
export interface NotificationSettingRow {
  tenantId: string;
  id: string;
  channel: string;
  type: string;
  enabled: boolean;
  config: JsonValue | null;
  createdAt: Date;
  updatedAt: Date;
}

/** NotificationLog scalars in Prisma model order (recipient = PII). */
export interface NotificationLogRow {
  tenantId: string;
  id: string;
  channel: string;
  eventType: string;
  recipient: string;
  subject: string | null;
  content: string | null;
  status: string;
  error: string | null;
  metadata: JsonValue | null;
  sentAt: Date;
}

/**
 * Column lists in Prisma model order, aliased to Prisma field names
 * so the mapped object (and its JSON key order) matches a Prisma row
 * exactly. Only tenant_id needs an alias; the rest are already the
 * quoted camelCase column names from the baseline migration.
 */
const SETTING_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'channel',
  'type',
  'enabled',
  'config',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

export const LOG_COLUMNS = [
  'tenant_id AS "tenantId"',
  'id',
  'channel',
  '"eventType"',
  'recipient',
  'subject',
  'content',
  'status',
  'error',
  'metadata',
  `("sentAt" AT TIME ZONE 'UTC') AS "sentAt"`,
].join(', ');

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

/** Map one raw tx.query row to the exact Prisma NotificationSetting shape. */
export function mapNotificationSettingRow(
  row: Record<string, unknown>,
): NotificationSettingRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    type: row.type as string,
    enabled: row.enabled as boolean,
    // JSONB: pass through exactly as pg parsed it (null stays null).
    config:
      row.config === undefined
        ? null
        : (row.config as JsonValue | null),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Map one raw tx.query row to the exact Prisma NotificationLog shape. */
export function mapNotificationLogRow(
  row: Record<string, unknown>,
): NotificationLogRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    eventType: row.eventType as string,
    recipient: row.recipient as string,
    subject: row.subject as string | null,
    content: row.content as string | null,
    status: row.status as string,
    error: row.error as string | null,
    // JSONB: pass through exactly as pg parsed it (null stays null).
    metadata:
      row.metadata === undefined
        ? null
        : (row.metadata as JsonValue | null),
    sentAt: toDate(row.sentAt),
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

function rethrowUniqueAsP2002(err: unknown): never {
  if ((err as { code?: string })?.code === '23505') {
    throw codedError(
      'P2002',
      'Unique constraint failed (NotificationSetting tenant/channel/type)',
      err,
    );
  }
  throw err;
}

export interface NotificationSettingWriteInput {
  channel?: string;
  type?: string;
  enabled?: boolean;
  config?: Record<string, unknown> | null;
}

export class NotificationsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Full settings list in one read-only tenant transaction. Mirrors
   * the Prisma findAllSettings exactly: no filter, no pagination/meta
   * (the service returns the bare array). One deliberate deviation:
   * Prisma specifies no order, so `"createdAt" ASC, id ASC` pins a
   * deterministic one (skill: every list ordering gets a unique
   * tiebreaker) where Prisma's order is unspecified.
   */
  async findAllSettings(
    tenantId: string,
  ): Promise<NotificationSettingRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTING_COLUMNS} FROM "NotificationSetting" ` +
            `WHERE tenant_id = $1 ` +
            `ORDER BY "createdAt" ASC, id ASC`,
          [tenantId],
        );
        return rows.map(mapNotificationSettingRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Paginated log history in one read-only tenant transaction.
   * Mirrors the Prisma findAllLogs exactly: same optional
   * channel/status equality filters (falsy filter = no predicate,
   * as the service's `if (channel)` / `if (status)`), same
   * { data, meta } shape (page/perPage already normalised by the
   * service, identically on both paths), sentAt desc. Data + count
   * run in one transaction (Prisma runs them as two pooled queries;
   * one snapshot can only be more consistent). One deliberate
   * deviation: `id DESC` tiebreaker inside previously-unspecified
   * sentAt-tie order, keeping pagination stable across pages.
   * Filter values are bound parameters only; the WHERE fragments are
   * fixed strings with internally generated placeholder numbers
   * (employees/reviews precedent).
   */
  async findAllLogs(
    tenantId: string,
    page: number,
    perPage: number,
    channel?: string,
    status?: string,
  ): Promise<{
    data: NotificationLogRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (channel) where.push(`channel = ${bind(channel)}`);
        if (status) where.push(`status = ${bind(status)}`);
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${LOG_COLUMNS} FROM "NotificationLog" ` +
            `WHERE ${whereSql} ` +
            `ORDER BY "sentAt" DESC, id DESC ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, perPage, (page - 1) * perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any log count).
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "NotificationLog" ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        return {
          data: rows.map(mapNotificationLogRow),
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
   * createSetting leg: INSERT ... ON CONFLICT (tenant_id, channel,
   * type) DO UPDATE with provided-only enabled/config legs (settings
   * upsert precedent) + explicit tenant WHERE on the update leg.
   */
  async upsertSetting(
    tenantId: string,
    input: Required<Pick<NotificationSettingWriteInput, 'channel' | 'type'>> &
      NotificationSettingWriteInput,
  ): Promise<NotificationSettingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "NotificationSetting" AS ns ` +
            `(tenant_id, id, channel, type, enabled, config, ` +
            `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ` +
            `CASE WHEN $5::boolean THEN $6::boolean ELSE true END, ` +
            `CASE WHEN $7::boolean THEN $8::jsonb ELSE '{}'::jsonb END, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, channel, type) DO UPDATE SET ` +
            `enabled = CASE WHEN $5::boolean THEN EXCLUDED.enabled ` +
            `ELSE ns.enabled END, ` +
            `config = CASE WHEN $7::boolean THEN EXCLUDED.config ` +
            `ELSE ns.config END, "updatedAt" = ${NOW_UTC} ` +
            `WHERE ns.tenant_id = $1 RETURNING ${SETTING_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.channel,
            input.type,
            input.enabled !== undefined,
            input.enabled ?? null,
            input.config !== undefined,
            input.config == null ? null : JSON.stringify(input.config),
          ],
        );
        if (rows.length === 0) {
          throw codedError('P2002', 'NotificationSetting upsert conflict');
        }
        return mapNotificationSettingRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** updateSetting leg: provided fields only, updatedAt always bumps. */
  async updateSetting(
    tenantId: string,
    id: string,
    input: NotificationSettingWriteInput,
  ): Promise<NotificationSettingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const fields: Array<[keyof NotificationSettingWriteInput, string]> = [
          ['channel', 'channel'],
          ['type', 'type'],
          ['enabled', 'enabled'],
        ];
        for (const [key, column] of fields) {
          if (input[key] !== undefined) {
            params.push(input[key]);
            sets.push(`${column} = $${params.length}`);
          }
        }
        if (input.config !== undefined) {
          params.push(
            input.config === null ? null : JSON.stringify(input.config),
          );
          sets.push(`config = $${params.length}::jsonb`);
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "NotificationSetting" AS ns SET ${sets.join(', ')} ` +
              `WHERE ns.tenant_id = $1 AND ns.id = $2 ` +
              `RETURNING ${SETTING_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (NotificationSetting)',
            );
          }
          return mapNotificationSettingRow(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowUniqueAsP2002(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** removeSetting leg: DELETE ... RETURNING the Prisma-shaped row. */
  async removeSetting(
    tenantId: string,
    id: string,
  ): Promise<NotificationSettingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `DELETE FROM "NotificationSetting" AS ns ` +
            `WHERE ns.tenant_id = $1 AND ns.id = $2 ` +
            `RETURNING ${SETTING_COLUMNS}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to delete not found (NotificationSetting)',
          );
        }
        return mapNotificationSettingRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }
}
