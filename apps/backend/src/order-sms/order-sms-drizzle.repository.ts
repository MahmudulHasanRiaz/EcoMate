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
 * EXCLUSIONS — stay on Prisma pinned (never split a write closure
 * across pools): updateSetting/updateStatusSettings pre-reads +
 * upserts (incl. the trailing getStatusSettings, forced Prisma),
 * enqueueInner reads (setting rows, order incl. money total,
 * latest transition, store_name) + log create/update, processor
 * log/transition reads + updates + relay send. getBalance is an
 * HTTP proxy (secret-bearing), no DB read.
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
}
