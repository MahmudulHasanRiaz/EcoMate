import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '../database/database.service';

/**
 * Drizzle path for blocked-entries (packet9 batch D, dual-path
 * flag-off, settings.writes pattern). Closure 'blocked-entries.crud'
 * covers every BlockedEntriesService operation: findAll, create,
 * createAutoBlock, unblock, toggleWhitelist, findFullBlockedIp,
 * findOrderBlockedIp, findBlockedPhone, listBlockedPhones,
 * countPhoneOrders and the lazyExpire sweep legs. Selection lives in
 * BlockedEntriesService via ClosureFlagsService; this repository is
 * flag-agnostic and errors surface (no silent Prisma fallback —
 * flipping the closure flag off is the rollback).
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle query
 * builder: Boss's SQL-first principle (DECISIONS.md, PLAN-v3 §1.5) —
 * $1-placeholder SQL is the shared truth a future Rust/SQLx service
 * reuses verbatim, and the upserts need explicit, reviewed conflict
 * targets ((tenant_id, ip) / (tenant_id, phone), the live unique
 * indexes from the Prisma schema).
 *
 * Semantics matched to the Prisma calls replaced:
 * - create/createAutoBlock were findFirst + (update | upsert) across
 *   separate statements. Each is now ONE INSERT ... ON CONFLICT DO
 *   UPDATE in one read-write tenant tx: the CASE arms reproduce the
 *   branch table exactly (active row keeps its blockType unless the
 *   new block is 'full'; reason/blockedBy fall back to the stored
 *   value on the active branch via COALESCE, while the
 *   inactive/absent upsert branch strips undefined (keep stored) but
 *   honours an explicit null (clear) — the $hasReason/$hasBlockedBy
 *   flags carry that distinction, since a bound null alone cannot).
 *   The ip create never touches autoBlocked; the phone create always
 *   clears it (manual block); createAutoBlock always sets it and its
 *   DO UPDATE carries WHERE NOT whitelisted, so a whitelisted row
 *   yields 0 RETURNING rows -> null, exactly the Prisma early return.
 *   Idempotency: re-creating the same block converges on the unique
 *   (tenant_id, value) row, same as the Prisma upsert.
 * - unblock/toggleWhitelist were findFirst + update; now one UPDATE
 *   ... RETURNING (toggle flips atomically with NOT whitelisted
 *   instead of read-then-write). 0 rows = not found; the service
 *   throws the same NotFoundException messages.
 * - id is generated in app code (Prisma @default(uuid()) is
 *   client-side). createdAt/updatedAt/blockedAt are TIMESTAMP(3)
 *   wall-time-as-UTC: writes use (now() AT TIME ZONE 'UTC') (now() is
 *   the tx timestamp, so insert createdAt = updatedAt = blockedAt
 *   exactly, as the Prisma/DB defaults produced), reads cast
 *   AT TIME ZONE 'UTC' so pg returns the instant Prisma would.
 *   Date parameters bind as ISO strings compared through
 *   ($n::timestamptz AT TIME ZONE 'UTC') — wall-to-wall, host-TZ
 *   independent (job-postings pattern).
 * - List ordering keeps Prisma's blockedAt DESC and adds id as the
 *   unique tiebreaker (Prisma left ties unspecified).
 * - countPhoneOrders reads "Order" LEFT JOIN "CustomerProfile" —
 *   the same relation Prisma's customer.phone filter traversed. It
 *   is read-only, so no write closure is split.
 * - lazyExpire legs are single UPDATEs; updatedAt bumps explicitly
 *   (Prisma @updatedAt is client-side, no trigger installed yet).
 *
 * Tenant isolation is defence-in-depth: withTenant sets the tx-local
 * app.tenant_id GUC (FORCE RLS + tenant_isolation policy) AND every
 * query carries tenant_id = $1. The tenantId argument must come from
 * requireTenantId() (validated context), never request input.
 *
 * There is no database/schema/blocked-*.ts yet, so row types are
 * declared here in Prisma model order; check against the schema file
 * when the integration packet adds it (golden proof, DEC-22).
 */

export interface BlockedIpRow {
  tenantId: string;
  id: string;
  ip: string;
  blockType: string;
  reason: string | null;
  blockedAt: Date;
  blockedBy: string | null;
  isActive: boolean;
  whitelisted: boolean;
  autoBlocked: boolean;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BlockedPhoneRow {
  tenantId: string;
  id: string;
  phone: string;
  reason: string | null;
  blockedAt: Date;
  blockedBy: string | null;
  isActive: boolean;
  whitelisted: boolean;
  autoBlocked: boolean;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function ts(alias: string, column: string): string {
  return `(${alias}."${column}" AT TIME ZONE 'UTC') AS "${column}"`;
}

const IP_COLUMNS = [
  'b.tenant_id AS "tenantId"',
  'b.id',
  'b.ip',
  'b."blockType"',
  'b.reason',
  ts('b', 'blockedAt'),
  'b."blockedBy"',
  'b."isActive"',
  'b.whitelisted',
  'b."autoBlocked"',
  ts('b', 'expiresAt'),
  ts('b', 'createdAt'),
  ts('b', 'updatedAt'),
].join(', ');

const PHONE_COLUMNS = [
  'b.tenant_id AS "tenantId"',
  'b.id',
  'b.phone',
  'b.reason',
  ts('b', 'blockedAt'),
  'b."blockedBy"',
  'b."isActive"',
  'b.whitelisted',
  'b."autoBlocked"',
  ts('b', 'expiresAt'),
  ts('b', 'createdAt'),
  ts('b', 'updatedAt'),
].join(', ');

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

export function mapBlockedIpRow(row: Record<string, unknown>): BlockedIpRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    ip: row.ip as string,
    blockType: row.blockType as string,
    reason: row.reason as string | null,
    blockedAt: toDate(row.blockedAt),
    blockedBy: row.blockedBy as string | null,
    isActive: row.isActive as boolean,
    whitelisted: row.whitelisted as boolean,
    autoBlocked: row.autoBlocked as boolean,
    expiresAt: toDateOrNull(row.expiresAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export function mapBlockedPhoneRow(
  row: Record<string, unknown>,
): BlockedPhoneRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    phone: row.phone as string,
    reason: row.reason as string | null,
    blockedAt: toDate(row.blockedAt),
    blockedBy: row.blockedBy as string | null,
    isActive: row.isActive as boolean,
    whitelisted: row.whitelisted as boolean,
    autoBlocked: row.autoBlocked as boolean,
    expiresAt: toDateOrNull(row.expiresAt),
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

/** Wall-time-as-UTC comparison for a bound ISO instant parameter. */
function wallParam(index: number): string {
  return `($${index}::timestamptz AT TIME ZONE 'UTC')`;
}

export class BlockedEntriesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /** findAll's two lists in one read-only tx (either may be excluded). */
  async listEntries(
    tenantId: string,
    includeIp: boolean,
    includePhone: boolean,
    search?: string,
  ): Promise<{ ipBlocks: BlockedIpRow[]; phoneBlocks: BlockedPhoneRow[] }> {
    // Audit round2-B: search pushed into SQL (ILIKE, wildcards
    // escaped — same substring semantics as the service filter) and
    // each leg capped at BLOCKED_ENTRIES_LIST_CAP + 1 (the +1 lets
    // the service detect + log truncation). Keep the literal in
    // sync with blocked-entries.service.ts.
    const pattern = search
      ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      : null;
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const ipBlocks = includeIp
          ? (
              await tx.query(
                `SELECT ${IP_COLUMNS} FROM "BlockedIp" b ` +
                  `WHERE b.tenant_id = $1 ` +
                  (pattern ? `AND b.ip ILIKE $2 ` : ``) +
                  `ORDER BY b."blockedAt" DESC, b.id DESC LIMIT 1001`,
                pattern ? [tenantId, pattern] : [tenantId],
              )
            ).map(mapBlockedIpRow)
          : [];
        const phoneBlocks = includePhone
          ? (
              await tx.query(
                `SELECT ${PHONE_COLUMNS} FROM "BlockedPhone" b ` +
                  `WHERE b.tenant_id = $1 ` +
                  (pattern ? `AND b.phone ILIKE $2 ` : ``) +
                  `ORDER BY b."blockedAt" DESC, b.id DESC LIMIT 1001`,
                pattern ? [tenantId, pattern] : [tenantId],
              )
            ).map(mapBlockedPhoneRow)
          : [];
        return { ipBlocks, phoneBlocks };
      },
      READ_OPTIONS,
    );
  }

  /**
   * Manual IP block (create, ip leg). See header for the branch table;
   * autoBlocked is deliberately untouched, as on the Prisma path.
   */
  async createIpBlock(
    tenantId: string,
    input: {
      ip: string;
      blockType: string;
      reason?: string | null;
      blockedBy?: string | null;
    },
  ): Promise<BlockedIpRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "BlockedIp" AS b ` +
            `(tenant_id, id, ip, "blockType", reason, "blockedAt", ` +
            `"blockedBy", "isActive", whitelisted, "autoBlocked", ` +
            `"expiresAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, (now() AT TIME ZONE 'UTC'), ` +
            `$6, true, false, false, NULL, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, ip) DO UPDATE SET ` +
            `"blockType" = CASE WHEN b."isActive" ` +
            `THEN (CASE WHEN $4 = 'full' THEN 'full' ELSE b."blockType" END) ` +
            `ELSE $4 END, ` +
            `reason = CASE WHEN b."isActive" THEN COALESCE($5, b.reason) ` +
            `WHEN $7 THEN $5 ELSE b.reason END, ` +
            `"blockedBy" = CASE WHEN b."isActive" ` +
            `THEN COALESCE($6, b."blockedBy") ` +
            `WHEN $8 THEN $6 ELSE b."blockedBy" END, ` +
            `"blockedAt" = (now() AT TIME ZONE 'UTC'), ` +
            `"expiresAt" = NULL, "isActive" = true, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `RETURNING ${IP_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.ip,
            input.blockType,
            input.reason ?? null,
            input.blockedBy ?? null,
            input.reason !== undefined,
            input.blockedBy !== undefined,
          ],
        );
        return mapBlockedIpRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** Manual phone block (create, phone leg); clears autoBlocked. */
  async createPhoneBlock(
    tenantId: string,
    input: {
      phone: string;
      reason?: string | null;
      blockedBy?: string | null;
    },
  ): Promise<BlockedPhoneRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "BlockedPhone" AS b ` +
            `(tenant_id, id, phone, reason, "blockedAt", "blockedBy", ` +
            `"isActive", whitelisted, "autoBlocked", "expiresAt", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, (now() AT TIME ZONE 'UTC'), $5, ` +
            `true, false, false, NULL, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, phone) DO UPDATE SET ` +
            `reason = CASE WHEN b."isActive" THEN COALESCE($4, b.reason) ` +
            `WHEN $6 THEN $4 ELSE b.reason END, ` +
            `"blockedBy" = CASE WHEN b."isActive" ` +
            `THEN COALESCE($5, b."blockedBy") ` +
            `WHEN $7 THEN $5 ELSE b."blockedBy" END, ` +
            `"blockedAt" = (now() AT TIME ZONE 'UTC'), ` +
            `"expiresAt" = NULL, "isActive" = true, ` +
            `"autoBlocked" = false, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `RETURNING ${PHONE_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.phone,
            input.reason ?? null,
            input.blockedBy ?? null,
            input.reason !== undefined,
            input.blockedBy !== undefined,
          ],
        );
        return mapBlockedPhoneRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Auto IP block (createAutoBlock, ip leg). Null when the existing
   * row is whitelisted (DO UPDATE ... WHERE NOT whitelisted).
   */
  async createAutoIpBlock(
    tenantId: string,
    input: { ip: string; blockType: string; expiresAt: Date },
  ): Promise<BlockedIpRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "BlockedIp" AS b ` +
            `(tenant_id, id, ip, "blockType", reason, "blockedAt", ` +
            `"blockedBy", "isActive", whitelisted, "autoBlocked", ` +
            `"expiresAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, NULL, (now() AT TIME ZONE 'UTC'), ` +
            `NULL, true, false, true, ${wallParam(5)}, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, ip) DO UPDATE SET ` +
            `"blockType" = CASE WHEN b."isActive" ` +
            `THEN (CASE WHEN $4 = 'full' THEN 'full' ELSE b."blockType" END) ` +
            `ELSE $4 END, ` +
            `"autoBlocked" = true, "expiresAt" = ${wallParam(5)}, ` +
            `"blockedAt" = (now() AT TIME ZONE 'UTC'), ` +
            `"isActive" = true, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE NOT b.whitelisted ` +
            `RETURNING ${IP_COLUMNS}`,
          [
            tenantId,
            randomUUID(),
            input.ip,
            input.blockType,
            input.expiresAt.toISOString(),
          ],
        );
        return rows.length > 0 ? mapBlockedIpRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** Auto phone block; null when whitelisted. Reason/blockedBy kept. */
  async createAutoPhoneBlock(
    tenantId: string,
    input: { phone: string; expiresAt: Date },
  ): Promise<BlockedPhoneRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `INSERT INTO "BlockedPhone" AS b ` +
            `(tenant_id, id, phone, reason, "blockedAt", "blockedBy", ` +
            `"isActive", whitelisted, "autoBlocked", "expiresAt", ` +
            `"createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, NULL, (now() AT TIME ZONE 'UTC'), NULL, ` +
            `true, false, true, ${wallParam(4)}, ` +
            `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
            `ON CONFLICT (tenant_id, phone) DO UPDATE SET ` +
            `"autoBlocked" = true, "expiresAt" = ${wallParam(4)}, ` +
            `"blockedAt" = (now() AT TIME ZONE 'UTC'), ` +
            `"isActive" = true, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE NOT b.whitelisted ` +
            `RETURNING ${PHONE_COLUMNS}`,
          [tenantId, randomUUID(), input.phone, input.expiresAt.toISOString()],
        );
        return rows.length > 0 ? mapBlockedPhoneRow(rows[0]) : null;
      },
      WRITE_OPTIONS,
    );
  }

  /** unblock leg; false = no such row (service throws NotFound). */
  async unblock(
    tenantId: string,
    type: 'ip' | 'phone',
    id: string,
  ): Promise<boolean> {
    const table = type === 'ip' ? '"BlockedIp"' : '"BlockedPhone"';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE ${table} SET "isActive" = false, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, id],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** toggleWhitelist leg (atomic NOT); false = no such row. */
  async toggleWhitelist(
    tenantId: string,
    type: 'ip' | 'phone',
    id: string,
  ): Promise<boolean> {
    const table = type === 'ip' ? '"BlockedIp"' : '"BlockedPhone"';
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE ${table} SET whitelisted = NOT whitelisted, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [tenantId, id],
        );
        return rows.length > 0;
      },
      WRITE_OPTIONS,
    );
  }

  /** findFullBlockedIp / findOrderBlockedIp shared leg. */
  async findLiveBlockedIp(
    tenantId: string,
    ip: string,
    blockType: 'full' | 'order',
    now: Date,
  ): Promise<BlockedIpRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${IP_COLUMNS} FROM "BlockedIp" b ` +
            `WHERE b.tenant_id = $1 AND b.ip = $2 ` +
            `AND b."isActive" = true AND b.whitelisted = false ` +
            `AND b."blockType" = $3 ` +
            `AND (b."expiresAt" IS NULL OR b."expiresAt" > ${wallParam(4)}) ` +
            `LIMIT 1`,
          [tenantId, ip, blockType, now.toISOString()],
        );
        return rows.length > 0 ? mapBlockedIpRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** findBlockedPhone leg (phone already normalised by the service). */
  async findLiveBlockedPhone(
    tenantId: string,
    phone: string,
    now: Date,
  ): Promise<BlockedPhoneRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${PHONE_COLUMNS} FROM "BlockedPhone" b ` +
            `WHERE b.tenant_id = $1 AND b.phone = $2 ` +
            `AND b."isActive" = true AND b.whitelisted = false ` +
            `AND (b."expiresAt" IS NULL OR b."expiresAt" > ${wallParam(3)}) ` +
            `LIMIT 1`,
          [tenantId, phone, now.toISOString()],
        );
        return rows.length > 0 ? mapBlockedPhoneRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** One listBlockedPhones page (service owns canonicalise/dedupe). */
  async listBlockedPhonePage(
    tenantId: string,
    now: Date,
    skip: number,
    take: number,
  ): Promise<Array<{ phone: string }>> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT b.phone FROM "BlockedPhone" b ` +
            `WHERE b.tenant_id = $1 AND b."isActive" = true ` +
            `AND b.whitelisted = false AND b."autoBlocked" = false ` +
            `AND (b."expiresAt" IS NULL OR b."expiresAt" > ${wallParam(2)}) ` +
            `ORDER BY b.phone ASC LIMIT $3 OFFSET $4`,
          [tenantId, now.toISOString(), take, skip],
        );
        return rows.map((row) => ({ phone: row.phone as string }));
      },
      READ_OPTIONS,
    );
  }

  /** countPhoneOrders leg (read-only cross-table count). */
  async countPhoneOrders(
    tenantId: string,
    phone: string,
    since: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT count(*)::int AS count FROM "Order" o ` +
            `LEFT JOIN "CustomerProfile" c ` +
            `ON c.id = o."customerId" AND c.tenant_id = $1 ` +
            `WHERE o.tenant_id = $1 ` +
            `AND o."createdAt" >= ${wallParam(2)} ` +
            `AND o.kind = 'SALE' ` +
            `AND (c.phone = $3 OR o."guestPhone" = $3)`,
          [tenantId, since.toISOString(), phone],
        );
        return rows[0].count as number;
      },
      READ_OPTIONS,
    );
  }

  /** lazyExpire ip leg; returns expired row count. */
  async expireIps(tenantId: string, now: Date): Promise<number> {
    return this.expire(tenantId, '"BlockedIp"', now);
  }

  /** lazyExpire phone leg; returns expired row count. */
  async expirePhones(tenantId: string, now: Date): Promise<number> {
    return this.expire(tenantId, '"BlockedPhone"', now);
  }

  private async expire(
    tenantId: string,
    table: string,
    now: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE ${table} SET "isActive" = false, ` +
            `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
            `WHERE tenant_id = $1 AND "isActive" = true ` +
            `AND "expiresAt" <= ${wallParam(2)} RETURNING id`,
          [tenantId, now.toISOString()],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }
}
