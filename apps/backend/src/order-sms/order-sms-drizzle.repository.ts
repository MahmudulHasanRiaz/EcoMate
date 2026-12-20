import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle read path for order-sms (packet14 worker D, dual-path
 * flag-off, feed/tags pattern). Parameterized pure SQL on tx.query
 * (SQL-first, DEC-1), explicit tenant_id = $1 + withTenant RLS GUC,
 * read-only. All tables tenant-scoped (NotificationSetting,
 * OrderStatus, OrderSmsLog).
 *
 * Converted pure-read sites (5): getSettings setting rows,
 * getStatusSettings setting rows + custom status names, listLogs
 * findMany + count (one read-only tx — stricter snapshot than the
 * Prisma Promise.all pair, same rows/total semantics).
 *
 * Writes (packet20d, 'order-sms.writes', flag-off): ONLY the
 * NotificationSetting template-settings closures —
 * updateSetting (prev-config pre-read + upsert, one read-write
 * tx) and updateStatusSettings (prev-config pre-read + the
 * order_status upsert + optional order_confirmed mirror upsert,
 * one tx; Prisma ran them as separate statements, so a mid-save
 * failure now rolls back whole instead of leaving the first row
 * saved — stricter, no success-path diff). Config JSON is
 * template/status text only, no credential. The trailing
 * getStatusSettingsInternal(true) stays forced-Prisma exactly as
 * before (post-commit read, no tx spans it).
 *
 * EXCLUSIONS — enqueue/processor DB legs: packet29-E
 * 'order-sms.exactly-once' (order-sms-exactly-once-drizzle.
 * repository.ts); relay/queue external. Formerly pinned: enqueueInner reads
 * (setting rows, order incl. money total, latest transition,
 * store_name) + OrderSmsLog create (dedupeKey unique = one SMS
 * per transition) + enqueue-failed update, processor log/
 * transition reads + sent/attempt/failed settling updates +
 * relay send. getBalance is an HTTP proxy (secret-bearing), no
 * DB read.
 *
 * Shape traps: config/providerResponse Json passes through parsed
 * (DbNull vs JsonNull preserved by pg jsonb parsing); TIMESTAMP(3)
 * via AT TIME ZONE 'UTC'; listLogs recipient search is Prisma
 * `contains` WITHOUT insensitive mode = case-sensitive LIKE, so
 * % _ \ are escaped and no ILIKE; ordering createdAt DESC + id DESC
 * tiebreaker (Prisma left ties unspecified).
 */

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}
function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export interface NotificationSettingRow {
  tenantId: string;
  id: string;
  channel: string;
  type: string;
  enabled: boolean;
  config: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export function mapNotificationSettingRow(
  row: Record<string, unknown>,
): NotificationSettingRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    channel: row.channel as string,
    type: row.type as string,
    enabled: row.enabled as boolean,
    config: row.config ?? null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export interface OrderSmsLogRow {
  tenantId: string;
  id: string;
  orderId: string;
  displayId: string | null;
  eventType: string;
  fromStatus: string | null;
  toStatus: string;
  transitionId: string | null;
  recipient: string;
  message: string;
  status: string;
  segments: number;
  costUnits: number;
  attempts: number;
  providerMessageId: string | null;
  providerResponse: unknown;
  remainingBalanceAfter: number | null;
  error: string | null;
  dedupeKey: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
  failedAt: Date | null;
}

export function mapOrderSmsLogRow(
  row: Record<string, unknown>,
): OrderSmsLogRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    orderId: row.orderId as string,
    displayId: (row.displayId as string) ?? null,
    eventType: row.eventType as string,
    fromStatus: (row.fromStatus as string) ?? null,
    toStatus: row.toStatus as string,
    transitionId: (row.transitionId as string) ?? null,
    recipient: row.recipient as string,
    message: row.message as string,
    status: row.status as string,
    segments: row.segments as number,
    costUnits: row.costUnits as number,
    attempts: row.attempts as number,
    providerMessageId: (row.providerMessageId as string) ?? null,
    providerResponse: row.providerResponse ?? null,
    remainingBalanceAfter: (row.remainingBalanceAfter as number) ?? null,
    error: (row.error as string) ?? null,
    dedupeKey: row.dedupeKey as string,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    sentAt: toDateOrNull(row.sentAt),
    failedAt: toDateOrNull(row.failedAt),
  };
}

const SETTING_COLUMNS =
  'tenant_id AS "tenantId", id, channel, type, enabled, config, ' +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

const LOG_COLUMNS =
  'tenant_id AS "tenantId", id, "orderId", "displayId", "eventType", ' +
  '"fromStatus", "toStatus", "transitionId", recipient, message, status, ' +
  'segments, "costUnits", attempts, "providerMessageId", ' +
  '"providerResponse", "remainingBalanceAfter", error, "dedupeKey", ' +
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
  `("sentAt" AT TIME ZONE 'UTC') AS "sentAt", ` +
  `("failedAt" AT TIME ZONE 'UTC') AS "failedAt"`;

export interface OrderSmsLogFilter {
  status?: string;
  orderId?: string;
  eventType?: string;
  search?: string;
}

export class OrderSmsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async settingRows(
    tenantId: string,
    channel: string,
  ): Promise<NotificationSettingRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${SETTING_COLUMNS} FROM "NotificationSetting" ` +
            `WHERE tenant_id = $1 AND channel = $2 ORDER BY type ASC, id ASC`,
          [tenantId, channel],
        );
        return rows.map(mapNotificationSettingRow);
      },
      READ_OPTIONS,
    );
  }

  async statusNames(tenantId: string): Promise<{ name: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT name FROM "OrderStatus" WHERE tenant_id = $1 ` +
            `ORDER BY "sortOrder" ASC, id ASC`,
          [tenantId],
        );
        return rows.map((r) => ({ name: r.name as string }));
      },
      READ_OPTIONS,
    );
  }

  async listLogs(
    tenantId: string,
    filter: OrderSmsLogFilter,
    skip: number,
    take: number,
  ): Promise<{ data: OrderSmsLogRow[]; total: number }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['tenant_id = $1'];
        if (filter.status) {
          params.push(filter.status);
          where.push(`status = $${params.length}`);
        }
        if (filter.orderId) {
          params.push(filter.orderId);
          where.push(`"orderId" = $${params.length}`);
        }
        if (filter.eventType) {
          params.push(filter.eventType);
          where.push(`"eventType" = $${params.length}`);
        }
        const search = filter.search?.trim();
        if (search) {
          params.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
          where.push(`recipient LIKE $${params.length} ESCAPE '\\'`);
        }
        const whereSql = where.join(' AND ');
        const countRows = await tx.query(
          `SELECT count(*)::text AS count FROM "OrderSmsLog" WHERE ${whereSql}`,
          params,
        );
        const dataParams = [...params, take, skip];
        const rows = await tx.query(
          `SELECT ${LOG_COLUMNS} FROM "OrderSmsLog" WHERE ${whereSql} ` +
            `ORDER BY "createdAt" DESC, id DESC ` +
            `LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
          dataParams,
        );
        return {
          data: rows.map(mapOrderSmsLogRow),
          total: Number(countRows[0]?.count ?? 0),
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * packet20d write leg: prev-config pre-read + upsert in ONE
   * read-write tx (brands pattern). `build` is pure JS over the
   * previous config (service-owned merge rules, exact Prisma-path
   * logic); it runs inside the tx so the merge cannot race a
   * concurrent save on this pool. ON CONFLICT target is the
   * tenant-scoped unique (tenant_id, channel, type) — a racing
   * insert settles as the update leg, as Prisma upsert does; no
   * P2002 surface. id app-generated (Prisma uuid() client-side);
   * createdAt preserved on conflict, updatedAt bumped
   * (@updatedAt parity). config binds as ::jsonb text.
   */
  async upsertSetting(
    tenantId: string,
    channel: string,
    type: string,
    build: (prevConfig: unknown) => {
      enabled: boolean;
      config: Record<string, unknown>;
    },
  ): Promise<NotificationSettingRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const prev = await tx.query(
          `SELECT config FROM "NotificationSetting" ` +
            `WHERE tenant_id = $1 AND channel = $2 AND type = $3 LIMIT 1`,
          [tenantId, channel, type],
        );
        const { enabled, config } = build(prev[0]?.config ?? {});
        const rows = await tx.query(
          `INSERT INTO "NotificationSetting" AS ns ` +
            `(tenant_id, id, channel, type, enabled, config, ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, channel, type) DO UPDATE SET ` +
            `enabled = EXCLUDED.enabled, config = EXCLUDED.config, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `RETURNING ns.tenant_id AS "tenantId", ns.id, ns.channel, ` +
            `ns.type, ns.enabled, ns.config, ` +
            `(ns."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `(ns."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
          [tenantId, randomUUID(), channel, type, enabled, JSON.stringify(config)],
        );
        return mapNotificationSettingRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * packet20d write leg: updateStatusSettings whole save in ONE
   * tx — prev-config pre-read (order_status row), its upsert,
   * then the optional order_confirmed mirror upsert. Same
   * upsert shape/parity as upsertSetting; the two rows commit
   * or roll back together (see header divergence note).
   */
  async saveStatusSettings(
    tenantId: string,
    channel: string,
    build: (prevConfig: unknown) => {
      statusRow: { enabled: boolean; config: Record<string, unknown> };
      confirmedRow: {
        enabled: boolean;
        config: Record<string, unknown>;
      } | null;
    },
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const prev = await tx.query(
          `SELECT config FROM "NotificationSetting" ` +
            `WHERE tenant_id = $1 AND channel = $2 AND type = $3 LIMIT 1`,
          [tenantId, channel, 'order_status'],
        );
        const { statusRow, confirmedRow } = build(prev[0]?.config ?? {});
        const upsert = async (
          type: string,
          row: { enabled: boolean; config: Record<string, unknown> },
        ) => {
          await tx.query(
            `INSERT INTO "NotificationSetting" AS ns ` +
              `(tenant_id, id, channel, type, enabled, config, ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6::jsonb, ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT (tenant_id, channel, type) DO UPDATE SET ` +
              `enabled = EXCLUDED.enabled, config = EXCLUDED.config, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `RETURNING ns.id`,
            [
              tenantId,
              randomUUID(),
              channel,
              type,
              row.enabled,
              JSON.stringify(row.config),
            ],
          );
        };
        await upsert('order_status', statusRow);
        if (confirmedRow) await upsert('order_confirmed', confirmedRow);
      },
      WRITE_OPTIONS,
    );
  }
}
