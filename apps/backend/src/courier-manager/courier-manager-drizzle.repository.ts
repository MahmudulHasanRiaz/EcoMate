import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type {
  ClosureFlagsService,
  ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle dual-path for courier-manager (packet9 batch B, flag-off,
 * customers/media pattern). ONE closure, 'courier-manager.reads',
 * covering the largest safe non-money, non-secret cluster:
 *
 * - WebhookAttemptService: logAttempt/startAttempt creates,
 *   completeAttempt update, getSummary (3 reads), getRecentAttempts,
 *   getAttemptDetail, cleanupOldAttempts deleteMany. (9 sites)
 * - CourierCustomerHistoryService cache only: report-cache
 *   findFirst + upsert, smart-scale report-cache findMany, Pathao
 *   calibration SystemSetting findFirst. (4 sites) The courier API
 *   fetch between cache read and cache save stays outside any tx,
 *   exactly as today.
 * - CourierAccountsService channel assignments only: list,
 *   create (account assert + existing check + create/replace
 *   update), update (find + account assert + update), delete
 *   (find + delete). (9 sites) Each method is ONE write tx here;
 *   the Prisma path runs the same statements untransacted, so this
 *   only tightens atomicity, never the result shape.
 * - CourierManagerController default-office-note SystemSetting
 *   findFirst + upsert. (2 sites)
 *
 * Packet11-C expansion (reads only, same closure, flag still OFF):
 * 48 further Prisma read sites dual-pathed, no writes, no secret
 * column ever selected:
 * - CourierAccountsService.listChannelOptions sources (5): Store,
 *   Warehouse(showroom), SalesChannelEntity, channel assignments
 *   (listAssignments above), account id/label ONLY (Prisma read the
 *   full credential-set row; only id+label were consumed).
 * - CourierTrackingService (3): order phones + its dispatches
 *   (courier/consignmentId/trackingCode only, createdAt DESC),
 *   report-cache reads x2 (report/status/fetchedAt/expiresAt).
 * - CourierManagerService (6): order timeline x3, live-dispatch
 *   probes x2 (orderId/status), Steadfast-bulk order id by
 *   displayId. The deep dispatch() order include (customer/items/
 *   payments, money gate) stays Prisma.
 * - CourierManagerController legacy webhook order lookup (2):
 *   by displayId, then courierConsignmentId (no trashed filter,
 *   exactly as Prisma; only id consumed).
 * - CourierWebhookService resolution/helpers (32): findSteadfast/
 *   Pathao/CarrybeeOrder chains (9), exchange-aware invoice
 *   target (4), RedX direct (1), Carrybee create-failed (2),
 *   record-only/skip/exceptional/unknown dispatch probes (4),
 *   consignment-update address+dispatch (2), cancelled-progress
 *   (1), manual-identifier backfill probes (2), upsertDispatch
 *   sticky-status probe (1), tryAdvanceOrderStatus reads (5),
 *   addTimelineEntry order read (1). Full-row Prisma order reads
 *   are narrowed to the consumed columns (id, courierStatus,
 *   courierTrackingCode, courierConsignmentId, trashedAt);
 *   every write that follows stays on Prisma, untransacted
 *   exactly as today — reads never split a write tx.
 *
 * EXCLUSIONS — deliberately NOT converted, stay on Prisma pinned:
 * - Secret/credential surfaces in THIS closure: CourierCredentials
 *   reads and writes (incl. reveal, webhook-secret generation,
 *   enabled toggle), decrypt/resolve paths, CourierAuthToken
 *   (CourierTokenService), webhook secret candidates. Masked
 *   CourierCredentialSet account/set CRUD converted packet37-D
 *   under its own 'courier-manager.secret-accounts' closure
 *   (courier-secret-accounts-drizzle.repository.ts), not here.
 *   The ONLY
 *   credential-set read here is the assignment account assert,
 *   which selects id/courier/label/enabled ONLY — no *Enc column,
 *   no credentials JSON — narrower than the Prisma full row.
 * - Money/settlement: dispatch booking writes + deep order
 *   includes (payments/COD), order/dispatch status WRITES,
 *   dispatch-log list (payloads carry COD amounts + customer
 *   data), steadfast payment reads, bulk order includes.
 * - resolveForOrder/resolveDefault/resolveForDispatchRecord and
 *   listAccounts (decrypts for fieldsPresent) stay Prisma:
 *   credential resolution needs the secret columns this closure
 *   must never select. webhook-status (webhookSecret presence)
 *   likewise stays Prisma.
 *
 * Shape pinned, never widened: every SELECT lists exactly the
 * columns the Prisma call selected (or, for full-row Prisma reads
 * consumed internally — report cache, calibration, default note,
 * smart-scale — only the columns the service actually reads).
 * WebhookAttempt recent/detail selects reproduce the Prisma select
 * key order verbatim. No Decimal column exists on any table here.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps: TIMESTAMP(3) without time zone (read via
 * `AT TIME ZONE 'UTC'`, written via `($n::timestamptz AT TIME
 * ZONE 'UTC')` / `(now() AT TIME ZONE 'UTC')`, reproducing
 * Prisma's wall-time-as-UTC on any host TZ), enum labels returned
 * as strings, JSONB report passthrough, and explicit reviewed
 * ON CONFLICT targets (tenant_id, courier, phone) /
 * (tenant_id, key). id is generated in app code (Prisma
 * @default(uuid()) is client-side; columns have no DB default);
 * @updatedAt is set explicitly on every write (client-side in
 * Prisma, no trigger installed yet).
 *
 * Error-shape parity: the webhook controller's idempotency replay
 * handling keys on Prisma code 'P2002', so a pg 23505 on
 * WebhookAttempt insert is rethrown as an error carrying
 * code 'P2002' (cause preserved). completeAttempt on a missing /
 * other-tenant id throws code 'P2025', as Prisma update does.
 * Assignment conflict/not-found/disabled errors reuse the exact
 * Nest exceptions and messages of the Prisma path.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on all five tables, migration 0002 + 20261210020000) AND every
 * query carries an explicit tenant_id = $1 predicate. The
 * tenantId argument must come from requireTenantId() (validated
 * request/job context), never request input. Note several Prisma
 * calls here have no tenant filter in the query itself — they
 * rely on RLS alone; the explicit predicate only narrows to the
 * same rows.
 *
 * Failure contract: errors surface to the caller. No silent
 * fallback to Prisma on a Drizzle error — flipping the
 * 'courier-manager.reads' closure flag off is the rollback.
 * Selection lives in the services/controller via
 * selectCourierManagerDrizzle below; this repository is
 * flag-agnostic. The registry entry + DRIZZLE_CLOSURE_COURIER_
 * MANAGER_READS (+_TENANTS) env companions land in the packet9
 * integration packet (coordinator-owned; the ClosureKey cast
 * below goes away then); defaults off (fail-to-Prisma) until then.
 */

export const COURIER_MANAGER_CLOSURE = 'courier-manager.reads' as ClosureKey;

/**
 * Dual-path selection shared by the four wired callers. The
 * cohort check uses the tenant from request/job context when one
 * is present (cohort configured + no tenant = off);
 * requireTenantId() runs only once Drizzle is selected, so the
 * Prisma path never gains a tenant-context requirement it did
 * not have. Enabled but no DatabaseService wired is a
 * misconfiguration and throws — silently serving Prisma would
 * mask it.
 */
export function selectCourierManagerDrizzle(
  repository: CourierManagerDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierManagerDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(COURIER_MANAGER_CLOSURE, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "courier-manager.reads" is enabled but DatabaseService ' +
        'is not wired into CourierManagerModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

/**
 * Packet19-D writes selection: 'courier-manager.writes' (proposed
 * closure, flag OFF until coordinator registers it + env
 * companions). Safe cluster ONLY: tracking report-cache upsert,
 * best-effort order timeline notes (name-transform / dispatch-
 * failure). PINNED Prisma: dispatch booking + exactly-once claim
 * writes, order/dispatch status writes, webhook status advance,
 * dispatch log (COD payloads), every credential/secret surface,
 * rate-limit capture middleware (no proven tenant context at
 * capture time). Same fail-to-Prisma contract as reads.
 */
export function selectCourierManagerWrites(
  repository: CourierManagerDrizzleRepository | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierManagerDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('courier-manager.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "courier-manager.writes" is enabled but DatabaseService ' +
        'is not wired into CourierManagerModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Date param -> ISO string bound as timestamptz, stored wall-UTC. */
function tsParam(value: Date | null | undefined): string | null {
  return value == null ? null : value.toISOString();
}

const TS = (placeholder: string) =>
  `(${placeholder}::timestamptz AT TIME ZONE 'UTC')`;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/** pg unique-violation -> Prisma-shaped P2002 (see header). */
function rethrowUniqueAsP2002(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    const mapped = new Error(
      'Unique constraint failed (WebhookAttempt tenant/courier/idempotencyKey)',
    ) as Error & { code: string; cause?: unknown };
    mapped.code = 'P2002';
    mapped.cause = err;
    throw mapped;
  }
  throw err;
}

function p2025(what: string): Error & { code: string } {
  const err = new Error(
    `Record to update not found (${what})`,
  ) as Error & { code: string };
  err.code = 'P2025';
  return err;
}

// ── row shapes (exact Prisma select / consumed shape, key order) ──

export interface WebhookAttemptRecentRow {
  id: string;
  receivedAt: Date;
  completedAt: Date | null;
  durationMs: number | null;
  responseStatus: number | null;
  outcome: string;
  failureStage: string | null;
  correlationId: string | null;
  notificationType: string | null;
  consignmentId: string | null;
  invoice: string | null;
  courierEvent: string | null;
  message: string | null;
  isDuplicate: boolean;
  idempotencyKey: string | null;
  authResult: string | null;
}

export interface WebhookAttemptDetailRow {
  id: string;
  courier: string;
  receivedAt: Date;
  completedAt: Date | null;
  durationMs: number | null;
  method: string;
  path: string;
  responseStatus: number | null;
  outcome: string;
  failureStage: string | null;
  correlationId: string | null;
  sourceIp: string | null;
  authResult: string | null;
  notificationType: string | null;
  consignmentId: string | null;
  invoice: string | null;
  courierEvent: string | null;
  message: string | null;
  isDuplicate: boolean;
  idempotencyKey: string | null;
}

export interface ReportCacheRow {
  report: unknown;
  courierStatus: string | null;
  fetchedAt: Date;
}

export interface ChannelAssignmentRow {
  id: string;
  courier: string;
  accountId: string;
  channelKind: string;
  channelRefId: string;
  channelName: string | null;
  separateStoreShopId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export function mapAttemptRecentRow(
  row: Record<string, unknown>,
): WebhookAttemptRecentRow {
  return {
    id: row.id as string,
    receivedAt: toDate(row.receivedAt),
    completedAt: row.completedAt == null ? null : toDate(row.completedAt),
    durationMs: row.durationMs as number | null,
    responseStatus: row.responseStatus as number | null,
    outcome: row.outcome as string,
    failureStage: row.failureStage as string | null,
    correlationId: row.correlationId as string | null,
    notificationType: row.notificationType as string | null,
    consignmentId: row.consignmentId as string | null,
    invoice: row.invoice as string | null,
    courierEvent: row.courierEvent as string | null,
    message: row.message as string | null,
    isDuplicate: row.isDuplicate as boolean,
    idempotencyKey: row.idempotencyKey as string | null,
    authResult: row.authResult as string | null,
  };
}

export function mapAttemptDetailRow(
  row: Record<string, unknown>,
): WebhookAttemptDetailRow {
  return {
    id: row.id as string,
    courier: row.courier as string,
    receivedAt: toDate(row.receivedAt),
    completedAt: row.completedAt == null ? null : toDate(row.completedAt),
    durationMs: row.durationMs as number | null,
    method: row.method as string,
    path: row.path as string,
    responseStatus: row.responseStatus as number | null,
    outcome: row.outcome as string,
    failureStage: row.failureStage as string | null,
    correlationId: row.correlationId as string | null,
    sourceIp: row.sourceIp as string | null,
    authResult: row.authResult as string | null,
    notificationType: row.notificationType as string | null,
    consignmentId: row.consignmentId as string | null,
    invoice: row.invoice as string | null,
    courierEvent: row.courierEvent as string | null,
    message: row.message as string | null,
    isDuplicate: row.isDuplicate as boolean,
    idempotencyKey: row.idempotencyKey as string | null,
  };
}

export function mapAssignmentRow(
  row: Record<string, unknown>,
): ChannelAssignmentRow {
  return {
    id: row.id as string,
    courier: row.courier as string,
    accountId: row.accountId as string,
    channelKind: row.channelKind as string,
    channelRefId: row.channelRefId as string,
    channelName: row.channelName as string | null,
    separateStoreShopId: row.separateStoreShopId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const ASSIGNMENT_COLUMNS = [
  'id',
  'courier',
  '"accountId"',
  '"channelKind"',
  '"channelRefId"',
  '"channelName"',
  '"separateStoreShopId"',
  `("createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

export interface LogAttemptInput {
  courier: string;
  method: string;
  path: string;
  responseStatus?: number;
  outcome: string;
  failureStage?: string;
  correlationId?: string;
  sourceIp?: string;
  authResult?: string;
  notificationType?: string;
  consignmentId?: string;
  invoice?: string;
  courierEvent?: string;
  message?: string;
  isDuplicate: boolean;
  idempotencyKey?: string;
  completedAt: Date;
  durationMs?: number;
}

export interface CompleteAttemptInput {
  responseStatus?: number;
  outcome: string;
  failureStage?: string;
  authResult?: string;
  notificationType?: string;
  consignmentId?: string;
  invoice?: string;
  courierEvent?: string;
  message?: string;
  isDuplicate: boolean;
  completedAt: Date;
  durationMs?: number;
}

/** Consumed columns of full-row Prisma Order reads (packet11-C). */
export interface WebhookOrderRow {
  id: string;
  courierStatus: string | null;
  courierTrackingCode: string | null;
  courierConsignmentId: string | null;
  trashedAt: Date | null;
}

const WEBHOOK_ORDER_COLUMNS = [
  'id',
  '"courierStatus"',
  '"courierTrackingCode"',
  '"courierConsignmentId"',
  `("trashedAt" AT TIME ZONE 'UTC') AS "trashedAt"`,
].join(', ');

export class CourierManagerDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  // ── WebhookAttempt ──────────────────────────────────────────────

  /** logAttempt create; returns the new id (service contract). */
  async logAttempt(tenantId: string, p: LogAttemptInput): Promise<string> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const id = randomUUID();
        try {
          await tx.query(
            'INSERT INTO "WebhookAttempt" (tenant_id, id, courier, ' +
              '"receivedAt", "completedAt", "durationMs", method, path, ' +
              '"responseStatus", outcome, "failureStage", "correlationId", ' +
              '"sourceIp", "authResult", "notificationType", ' +
              '"consignmentId", invoice, "courierEvent", message, ' +
              '"isDuplicate", "idempotencyKey") VALUES (' +
              `$1, $2, $3, ${NOW_UTC}, ${TS('$4')}, $5, $6, $7, $8, ` +
              '$9::"WebhookAttemptOutcome", $10::"WebhookAttemptStage", ' +
              '$11, $12, $13, $14, $15, $16, $17, $18, $19, $20)',
            [
              tenantId, id, p.courier, tsParam(p.completedAt),
              p.durationMs ?? null, p.method, p.path,
              p.responseStatus ?? null, p.outcome, p.failureStage ?? null,
              p.correlationId ?? null, p.sourceIp ?? null,
              p.authResult ?? null, p.notificationType ?? null,
              p.consignmentId ?? null, p.invoice ?? null,
              p.courierEvent ?? null, p.message ?? null, p.isDuplicate,
              p.idempotencyKey ?? null,
            ],
          );
        } catch (err) {
          rethrowUniqueAsP2002(err);
        }
        return id;
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * startAttempt create (outcome UNKNOWN_ERROR, method/path defaults
   * as Prisma). A replayed Idempotency-Key surfaces as code P2002,
   * exactly what the webhook controller maps to 2xx no-reprocess.
   */
  async startAttempt(
    tenantId: string,
    courier: string,
    path: string,
    correlationId?: string,
    sourceIp?: string,
    idempotencyKey?: string,
  ): Promise<{ id: string; receivedAt: Date }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        let rows: Record<string, unknown>[];
        try {
          rows = await tx.query(
            'INSERT INTO "WebhookAttempt" (tenant_id, id, courier, ' +
              `"receivedAt", method, path, outcome, "correlationId", ` +
              '"sourceIp", "isDuplicate", "idempotencyKey") VALUES (' +
              `$1, $2, $3, ${NOW_UTC}, 'POST', $4, 'UNKNOWN_ERROR', ` +
              '$5, $6, false, $7) ' +
              `RETURNING id, ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt"`,
            [
              tenantId, randomUUID(), courier, path,
              correlationId ?? null, sourceIp ?? null,
              idempotencyKey ?? null,
            ],
          );
        } catch (err) {
          rethrowUniqueAsP2002(err);
        }
        return {
          id: rows![0].id as string,
          receivedAt: toDate(rows![0].receivedAt),
        };
      },
      WRITE_OPTIONS,
    );
  }

  /** completeAttempt update; missing/other-tenant id -> P2025. */
  async completeAttempt(
    tenantId: string,
    id: string,
    p: CompleteAttemptInput,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'UPDATE "WebhookAttempt" SET "responseStatus" = $3, ' +
            'outcome = $4::"WebhookAttemptOutcome", ' +
            '"failureStage" = $5::"WebhookAttemptStage", ' +
            '"authResult" = $6, "notificationType" = $7, ' +
            '"consignmentId" = $8, invoice = $9, "courierEvent" = $10, ' +
            `message = $11, "isDuplicate" = $12, "completedAt" = ${TS('$13')}, ` +
            '"durationMs" = $14 ' +
            'WHERE tenant_id = $1 AND id = $2 RETURNING id',
          [
            tenantId, id, p.responseStatus ?? null, p.outcome,
            p.failureStage ?? null, p.authResult ?? null,
            p.notificationType ?? null, p.consignmentId ?? null,
            p.invoice ?? null, p.courierEvent ?? null, p.message ?? null,
            p.isDuplicate, tsParam(p.completedAt), p.durationMs ?? null,
          ],
        );
        if (rows.length === 0) throw p2025('WebhookAttempt');
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * getSummary's three findFirst reads in one read-only tx (Prisma
   * runs them as three pooled queries; one snapshot can only be
   * more consistent). receivedAt DESC + id DESC tiebreaker inside
   * previously-unspecified tie order. Service shapes the summary.
   */
  async attemptSummaryRows(
    tenantId: string,
    courier: string,
  ): Promise<{
    lastReceived: { receivedAt: Date; responseStatus: number | null } | null;
    lastSuccess: { receivedAt: Date } | null;
    lastFailure: {
      receivedAt: Date;
      outcome: string;
      message: string | null;
      responseStatus: number | null;
    } | null;
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const base =
          'FROM "WebhookAttempt" WHERE tenant_id = $1 AND courier = $2';
        const order = 'ORDER BY "receivedAt" DESC, id DESC LIMIT 1';
        const received = await tx.query(
          `SELECT ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt", ` +
            `"responseStatus" ${base} ${order}`,
          [tenantId, courier],
        );
        const success = await tx.query(
          `SELECT ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt" ` +
            `${base} AND outcome = 'SUCCESS' ${order}`,
          [tenantId, courier],
        );
        const failure = await tx.query(
          `SELECT ("receivedAt" AT TIME ZONE 'UTC') AS "receivedAt", ` +
            `outcome, message, "responseStatus" ` +
            `${base} AND outcome <> 'SUCCESS' ${order}`,
          [tenantId, courier],
        );
        return {
          lastReceived: received[0]
            ? {
                receivedAt: toDate(received[0].receivedAt),
                responseStatus: received[0].responseStatus as number | null,
              }
            : null,
          lastSuccess: success[0]
            ? { receivedAt: toDate(success[0].receivedAt) }
            : null,
          lastFailure: failure[0]
            ? {
                receivedAt: toDate(failure[0].receivedAt),
                outcome: failure[0].outcome as string,
                message: failure[0].message as string | null,
                responseStatus: failure[0].responseStatus as number | null,
              }
            : null,
        };
      },
      READ_OPTIONS,
    );
  }

  /** getRecentAttempts findMany, exact Prisma select + order. */
  async recentAttempts(
    tenantId: string,
    courier: string,
    outcome: string | undefined,
    limit: number,
  ): Promise<WebhookAttemptRecentRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, courier];
        let outcomeSql = '';
        if (outcome) {
          params.push(outcome);
          outcomeSql = ` AND outcome = $${params.length}::"WebhookAttemptOutcome"`;
        }
        params.push(limit);
        const rows = await tx.query(
          'SELECT id, ("receivedAt" AT TIME ZONE \'UTC\') AS "receivedAt", ' +
            '("completedAt" AT TIME ZONE \'UTC\') AS "completedAt", ' +
            '"durationMs", "responseStatus", outcome, "failureStage", ' +
            '"correlationId", "notificationType", "consignmentId", ' +
            'invoice, "courierEvent", message, "isDuplicate", ' +
            '"idempotencyKey", "authResult" FROM "WebhookAttempt" ' +
            `WHERE tenant_id = $1 AND courier = $2${outcomeSql} ` +
            `ORDER BY "receivedAt" DESC, id DESC LIMIT $${params.length}`,
          params,
        );
        return rows.map(mapAttemptRecentRow);
      },
      READ_OPTIONS,
    );
  }

  /** getAttemptDetail findFirst, exact Prisma select, or null. */
  async attemptDetail(
    tenantId: string,
    id: string,
  ): Promise<WebhookAttemptDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, courier, ' +
            '("receivedAt" AT TIME ZONE \'UTC\') AS "receivedAt", ' +
            '("completedAt" AT TIME ZONE \'UTC\') AS "completedAt", ' +
            '"durationMs", method, path, "responseStatus", outcome, ' +
            '"failureStage", "correlationId", "sourceIp", "authResult", ' +
            '"notificationType", "consignmentId", invoice, ' +
            '"courierEvent", message, "isDuplicate", "idempotencyKey" ' +
            'FROM "WebhookAttempt" WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, id],
        );
        return rows.length > 0 ? mapAttemptDetailRow(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /** cleanupOldAttempts deleteMany for ONE tenant; returns count. */
  async deleteAttemptsBefore(
    tenantId: string,
    cutoff: Date,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'DELETE FROM "WebhookAttempt" WHERE tenant_id = $1 ' +
            `AND "receivedAt" < ${TS('$2')} RETURNING id`,
          [tenantId, tsParam(cutoff)],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  // ── CourierReportCache + SystemSetting (history / default note) ──

  /** Cache findFirst: only the columns the history service reads. */
  async reportCache(
    tenantId: string,
    courier: string,
    phone: string,
  ): Promise<ReportCacheRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT report, "courierStatus", ' +
            '("fetchedAt" AT TIME ZONE \'UTC\') AS "fetchedAt" ' +
            'FROM "CourierReportCache" WHERE tenant_id = $1 ' +
            'AND courier = $2 AND phone = $3 LIMIT 1',
          [tenantId, courier, phone],
        );
        if (rows.length === 0) return null;
        return {
          report: rows[0].report ?? null,
          courierStatus: rows[0].courierStatus as string | null,
          fetchedAt: toDate(rows[0].fetchedAt),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Cache upsert on (tenant_id, courier, phone), reviewed target. */
  async upsertReportCache(
    tenantId: string,
    courier: string,
    phone: string,
    report: unknown,
    courierStatus: string | null,
    fetchedAt: Date,
    expiresAt: Date,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          'INSERT INTO "CourierReportCache" (tenant_id, id, courier, ' +
            'phone, report, "courierStatus", "fetchedAt", "expiresAt", ' +
            `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::jsonb, ` +
            `$6, ${TS('$7')}, ${TS('$8')}, ${NOW_UTC}, ${NOW_UTC}) ` +
            'ON CONFLICT (tenant_id, courier, phone) DO UPDATE SET ' +
            'report = EXCLUDED.report, ' +
            '"courierStatus" = EXCLUDED."courierStatus", ' +
            '"fetchedAt" = EXCLUDED."fetchedAt", ' +
            '"expiresAt" = EXCLUDED."expiresAt", ' +
            `"updatedAt" = ${NOW_UTC}`,
          [
            tenantId, randomUUID(), courier, phone,
            JSON.stringify(report ?? null), courierStatus,
            tsParam(fetchedAt), tsParam(expiresAt),
          ],
        );
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Smart-scale findMany: other couriers' cached reports for the
   * phone. Only `report` is read by the service; only it is
   * selected. Order unspecified in Prisma; courier ASC stabilises.
   */
  async otherCourierReports(
    tenantId: string,
    phone: string,
  ): Promise<{ report: unknown }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT report FROM "CourierReportCache" ' +
            'WHERE tenant_id = $1 AND phone = $2 AND courier <> $3 ' +
            'ORDER BY courier ASC, id ASC',
          [tenantId, phone, 'pathao'],
        );
        return rows.map((r) => ({ report: r.report ?? null }));
      },
      READ_OPTIONS,
    );
  }

  /** SystemSetting findFirst by key: value only, or null. */
  async systemSettingValue(
    tenantId: string,
    key: string,
  ): Promise<string | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT value FROM "SystemSetting" ' +
            'WHERE tenant_id = $1 AND key = $2 LIMIT 1',
          [tenantId, key],
        );
        return rows.length > 0 ? (rows[0].value as string) : null;
      },
      READ_OPTIONS,
    );
  }

  /** SystemSetting upsert on PK (tenant_id, key). */
  async upsertSystemSetting(
    tenantId: string,
    key: string,
    value: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await tx.query(
          'INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt") ' +
            `VALUES ($1, $2, $3, ${NOW_UTC}) ` +
            'ON CONFLICT (tenant_id, key) DO UPDATE SET ' +
            `value = EXCLUDED.value, "updatedAt" = ${NOW_UTC}`,
          [tenantId, key, value],
        );
      },
      WRITE_OPTIONS,
    );
  }

  // ── CourierChannelAssignment (accounts service) ─────────────────

  /** listAssignments findMany + view columns, Prisma order + tiebreak. */
  async listAssignments(
    tenantId: string,
    courier: string | undefined,
  ): Promise<ChannelAssignmentRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let courierSql = '';
        if (courier) {
          params.push(courier);
          courierSql = ` AND courier = $${params.length}`;
        }
        const rows = await tx.query(
          `SELECT ${ASSIGNMENT_COLUMNS} FROM "CourierChannelAssignment" ` +
            `WHERE tenant_id = $1${courierSql} ` +
            'ORDER BY courier ASC, "channelKind" ASC, "createdAt" ASC, id ASC',
          params,
        );
        return rows.map(mapAssignmentRow);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Account assert inside the assignment write tx. Selects ONLY
   * id/courier/label/enabled from the credential-set table — never
   * an *Enc column. Same exceptions/messages as the Prisma path.
   */
  private async assertAssignableAccountTx(
    tx: TenantTx,
    tenantId: string,
    courier: string,
    accountId: string,
  ): Promise<void> {
    const rows = await tx.query(
      'SELECT id, courier, label, enabled FROM "CourierCredentialSet" ' +
        'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
      [tenantId, accountId],
    );
    if (rows.length === 0) {
      throw new NotFoundException('Courier account not found');
    }
    const row = rows[0];
    if (row.courier !== courier) {
      throw new BadRequestException(
        `Account '${row.label}' belongs to ${row.courier}, not ${courier}.`,
      );
    }
    if (row.enabled === false) {
      throw new BadRequestException(
        `Account '${row.label}' is disabled — enable it before assigning channels to it.`,
      );
    }
  }

  /**
   * createAssignment closure in one write tx: account assert,
   * existing-channel check (conflict unless replace), create or
   * replace-update. Inputs already validated/cleaned by the
   * service (courier/kind/channelRefId/separateStoreShopId rules
   * are identical on both paths).
   */
  async createAssignment(
    tenantId: string,
    data: {
      courier: string;
      accountId: string;
      channelKind: string;
      channelRefId: string;
      channelName: string | null;
      // Lazy: invoked AFTER the account assert, preserving the
      // Prisma path's error order.
      separateStoreShopId: () => string | null;
    },
    replace: boolean,
  ): Promise<ChannelAssignmentRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await this.assertAssignableAccountTx(
          tx, tenantId, data.courier, data.accountId,
        );
        const separateStoreShopId = data.separateStoreShopId();
        const existing = await tx.query(
          'SELECT id FROM "CourierChannelAssignment" ' +
            'WHERE tenant_id = $1 AND courier = $2 ' +
            'AND "channelKind" = $3 AND "channelRefId" = $4 LIMIT 1',
          [tenantId, data.courier, data.channelKind, data.channelRefId],
        );
        if (existing.length > 0) {
          if (!replace) {
            throw new ConflictException(
              `This ${data.channelKind} channel is already assigned for ` +
                `${data.courier} (assignment ${existing[0].id}). ` +
                'Reassign it explicitly instead.',
            );
          }
          const rows = await tx.query(
            'UPDATE "CourierChannelAssignment" SET courier = $3, ' +
              '"accountId" = $4, "channelKind" = $5, "channelRefId" = $6, ' +
              `"channelName" = $7, "separateStoreShopId" = $8, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2 RETURNING ${ASSIGNMENT_COLUMNS}`,
            [
              tenantId, existing[0].id, data.courier, data.accountId,
              data.channelKind, data.channelRefId, data.channelName,
              separateStoreShopId,
            ],
          );
          return mapAssignmentRow(rows[0]);
        }
        const rows = await tx.query(
          'INSERT INTO "CourierChannelAssignment" (tenant_id, id, ' +
            'courier, "accountId", "channelKind", "channelRefId", ' +
            '"channelName", "separateStoreShopId", "createdAt", "updatedAt") ' +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${ASSIGNMENT_COLUMNS}`,
          [
            tenantId, randomUUID(), data.courier, data.accountId,
            data.channelKind, data.channelRefId, data.channelName,
            separateStoreShopId,
          ],
        );
        return mapAssignmentRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * updateAssignment closure in one write tx. `data` carries only
   * the fields the caller set (undefined = untouched, Prisma
   * strip semantics); separateStoreShopId was already cleaned /
   * Steadfast-checked by the service against the row's courier —
   * the service needs the row first for that, so it passes a
   * resolver run inside this tx after the find, keeping the
   * find+assert+update atomic without duplicating the rule.
   */
  async updateAssignment(
    tenantId: string,
    id: string,
    resolve: (row: ChannelAssignmentRow) => {
      accountId?: string;
      channelName?: string | null;
      // Lazy: invoked AFTER the account assert, preserving the
      // Prisma path's error order (account errors before the
      // Steadfast separate-ID rejection).
      separateStoreShopId?: () => string | null;
    },
  ): Promise<ChannelAssignmentRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const found = await tx.query(
          `SELECT ${ASSIGNMENT_COLUMNS} FROM "CourierChannelAssignment" ` +
            'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (found.length === 0) {
          throw new NotFoundException('Channel assignment not found');
        }
        const row = mapAssignmentRow(found[0]);
        const data = resolve(row);
        if (data.accountId !== undefined) {
          await this.assertAssignableAccountTx(
            tx, tenantId, row.courier, data.accountId,
          );
        }
        const sets: string[] = [];
        const params: unknown[] = [tenantId, id];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (data.accountId !== undefined) {
          sets.push(`"accountId" = ${bind(data.accountId)}`);
        }
        if (data.channelName !== undefined) {
          sets.push(`"channelName" = ${bind(data.channelName)}`);
        }
        if (data.separateStoreShopId !== undefined) {
          sets.push(
            `"separateStoreShopId" = ${bind(data.separateStoreShopId())}`,
          );
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        const rows = await tx.query(
          `UPDATE "CourierChannelAssignment" SET ${sets.join(', ')} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING ${ASSIGNMENT_COLUMNS}`,
          params,
        );
        if (rows.length === 0) {
          throw new NotFoundException('Channel assignment not found');
        }
        return mapAssignmentRow(rows[0]);
      },
      WRITE_OPTIONS,
    );
  }

  /** deleteAssignment closure: find (404 shape) + delete, one tx. */
  async deleteAssignment(
    tenantId: string,
    id: string,
  ): Promise<{ deleted: boolean }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const found = await tx.query(
          'SELECT id FROM "CourierChannelAssignment" ' +
            'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (found.length === 0) {
          throw new NotFoundException('Channel assignment not found');
        }
        await tx.query(
          'DELETE FROM "CourierChannelAssignment" ' +
            'WHERE tenant_id = $1 AND id = $2',
          [tenantId, id],
        );
        return { deleted: true };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Packet19-D: best-effort timeline note append in ONE write tx
   * (Prisma path reads then updates untransacted; this only
   * tightens the read-modify-write). Missing/other-tenant order:
   * Prisma update throws P2025, caught by the service's warn-skip;
   * mirror that exactly. Timeline JSON only — no status/money.
   */
  async appendOrderTimeline(
    tenantId: string,
    orderId: string,
    entry: Record<string, unknown>,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT timeline FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, orderId],
        );
        const timeline = ((rows[0]?.timeline as unknown[]) || []) as unknown[];
        timeline.push(entry);
        const updated = await tx.query(
          'UPDATE "Order" SET timeline = $3::jsonb, ' +
            `"updatedAt" = ${NOW_UTC} ` +
            'WHERE tenant_id = $1 AND id = $2 RETURNING id',
          [tenantId, orderId, JSON.stringify(timeline)],
        );
        if (updated.length === 0) throw p2025('Order');
      },
      WRITE_OPTIONS,
    );
  }

  // ── Packet11-C reads: channel options / tracking / order+dispatch
  //    resolution. Pure parameterized SQL, tenant_id = $1 + RLS,
  //    READ_OPTIONS, exact consumed shape, no secret column. ──────

  /** listChannelOptions Store source, exact Prisma select/order. */
  async channelStores(
    tenantId: string,
  ): Promise<
    { id: string; kind: string; name: string; domainNormalised: string | null }[]
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, kind, name, "domainNormalised" FROM "Store" ' +
            'WHERE tenant_id = $1 ORDER BY "createdAt" ASC, id ASC',
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          kind: r.kind as string,
          name: r.name as string,
          domainNormalised: r.domainNormalised as string | null,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** listChannelOptions showroom Warehouse source. */
  async channelShowrooms(
    tenantId: string,
  ): Promise<{ id: string; name: string; isActive: boolean }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, name, "isActive" FROM "Warehouse" ' +
            "WHERE tenant_id = $1 AND type = 'showroom'::\"WarehouseType\" " +
            'ORDER BY name ASC, id ASC',
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          isActive: r.isActive as boolean,
        }));
      },
      READ_OPTIONS,
    );
  }

  /** listChannelOptions SalesChannelEntity source. */
  async channelEntities(
    tenantId: string,
  ): Promise<
    {
      id: string;
      channel: string;
      name: string;
      isActive: boolean;
      sortOrder: number;
    }[]
  > {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, channel, name, "isActive", "sortOrder" ' +
            'FROM "SalesChannelEntity" WHERE tenant_id = $1 ' +
            "AND channel IN ('MESSAGING', 'PHONE_CALL') " +
            'ORDER BY "sortOrder" ASC, "createdAt" ASC, id ASC',
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          channel: r.channel as string,
          name: r.name as string,
          isActive: r.isActive as boolean,
          sortOrder: r.sortOrder as number,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * listChannelOptions account labels: id/label ONLY from the
   * credential-set table — never an *Enc column (Prisma read the
   * full row; only id+label were consumed).
   */
  async accountLabels(
    tenantId: string,
    courier: string,
  ): Promise<{ id: string; label: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, label FROM "CourierCredentialSet" ' +
            'WHERE tenant_id = $1 AND courier = $2 ORDER BY id ASC',
          [tenantId, courier],
        );
        return rows.map((r) => ({
          id: r.id as string,
          label: r.label as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  /**
   * CourierTrackingService.getOrderTracking source: order phones +
   * dispatches newest-first, consumed columns only (Prisma included
   * full Dispatch rows; courier/consignmentId/trackingCode read).
   */
  async trackingOrder(
    tenantId: string,
    orderId: string,
  ): Promise<{
    customerId: string | null;
    customerPhone: string | null;
    guestPhone: string | null;
    dispatches: {
      courier: string;
      consignmentId: string | null;
      trackingCode: string | null;
    }[];
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const orders = await tx.query(
          'SELECT "customerId", "customerPhone", "guestPhone" ' +
            'FROM "Order" WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, orderId],
        );
        if (orders.length === 0) return null;
        const dispatches = await tx.query(
          'SELECT courier, "consignmentId", "trackingCode" ' +
            'FROM "Dispatch" WHERE tenant_id = $1 AND "orderId" = $2 ' +
            'ORDER BY "createdAt" DESC, id DESC',
          [tenantId, orderId],
        );
        return {
          customerId: orders[0].customerId as string | null,
          customerPhone: orders[0].customerPhone as string | null,
          guestPhone: orders[0].guestPhone as string | null,
          dispatches: dispatches.map((d) => ({
            courier: d.courier as string,
            consignmentId: d.consignmentId as string | null,
            trackingCode: d.trackingCode as string | null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Tracking DB-cache read: report/status/fetchedAt/expiresAt. */
  async trackingCache(
    tenantId: string,
    courier: string,
    phone: string,
  ): Promise<{
    report: unknown;
    courierStatus: string | null;
    fetchedAt: Date;
    expiresAt: Date;
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT report, "courierStatus", ' +
            '("fetchedAt" AT TIME ZONE \'UTC\') AS "fetchedAt", ' +
            '("expiresAt" AT TIME ZONE \'UTC\') AS "expiresAt" ' +
            'FROM "CourierReportCache" WHERE tenant_id = $1 ' +
            'AND courier = $2 AND phone = $3 LIMIT 1',
          [tenantId, courier, phone],
        );
        if (rows.length === 0) return null;
        return {
          report: rows[0].report ?? null,
          courierStatus: rows[0].courierStatus as string | null,
          fetchedAt: toDate(rows[0].fetchedAt),
          expiresAt: toDate(rows[0].expiresAt),
        };
      },
      READ_OPTIONS,
    );
  }

  /** Order timeline read (manager notes / webhook timeline append). */
  async orderTimeline(
    tenantId: string,
    orderId: string,
    trashedNull: boolean,
  ): Promise<{ timeline: unknown } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT timeline FROM "Order" WHERE tenant_id = $1 AND id = $2' +
            (trashedNull ? ' AND "trashedAt" IS NULL' : '') +
            ' LIMIT 1',
          [tenantId, orderId],
        );
        return rows.length > 0 ? { timeline: rows[0].timeline ?? null } : null;
      },
      READ_OPTIONS,
    );
  }

  /** Live (non-CANCELLED) dispatches for orders+courier: id/status. */
  async liveDispatchesForOrders(
    tenantId: string,
    courier: string,
    orderIds: string[],
  ): Promise<{ orderId: string | null; status: string }[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT "orderId", status FROM "Dispatch" ' +
            'WHERE tenant_id = $1 AND "orderId" = ANY($2::text[]) ' +
            'AND courier = $3::"CourierService" ' +
            "AND status <> 'CANCELLED'::\"DispatchStatus\" ORDER BY id ASC",
          [tenantId, orderIds, courier],
        );
        return rows.map((r) => ({
          orderId: r.orderId as string | null,
          status: r.status as string,
        }));
      },
      READ_OPTIONS,
    );
  }

  private mapWebhookOrder(
    row: Record<string, unknown>,
  ): WebhookOrderRow {
    return {
      id: row.id as string,
      courierStatus: row.courierStatus as string | null,
      courierTrackingCode: row.courierTrackingCode as string | null,
      courierConsignmentId: row.courierConsignmentId as string | null,
      trashedAt: row.trashedAt == null ? null : toDate(row.trashedAt),
    };
  }

  private async webhookOrderWhere(
    tenantId: string,
    sql: string,
    params: unknown[],
  ): Promise<WebhookOrderRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(sql, params);
        return rows.length > 0 ? this.mapWebhookOrder(rows[0]) : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Order by displayId. trashedNull/courierService mirror each
   * Prisma call site exactly (controller legacy webhook passes
   * neither; bulk/create-failed/invoice-target pass both/one).
   */
  async orderByDisplayId(
    tenantId: string,
    displayId: string,
    opts: { trashedNull: boolean; courierService?: string },
  ): Promise<WebhookOrderRow | null> {
    const params: unknown[] = [tenantId, displayId];
    let extra = '';
    if (opts.courierService) {
      params.push(opts.courierService);
      extra += ` AND "courierService" = $${params.length}::"CourierService"`;
    }
    if (opts.trashedNull) extra += ' AND "trashedAt" IS NULL';
    return this.webhookOrderWhere(
      tenantId,
      `SELECT ${WEBHOOK_ORDER_COLUMNS} FROM "Order" ` +
        `WHERE tenant_id = $1 AND "displayId" = $2${extra} ` +
        'ORDER BY id ASC LIMIT 1',
      params,
    );
  }

  /** Order by courierConsignmentId (trashed filter per call site). */
  async orderByConsignmentId(
    tenantId: string,
    consignmentId: string,
    trashedNull: boolean,
  ): Promise<WebhookOrderRow | null> {
    return this.webhookOrderWhere(
      tenantId,
      `SELECT ${WEBHOOK_ORDER_COLUMNS} FROM "Order" ` +
        'WHERE tenant_id = $1 AND "courierConsignmentId" = $2' +
        (trashedNull ? ' AND "trashedAt" IS NULL' : '') +
        ' ORDER BY id ASC LIMIT 1',
      [tenantId, consignmentId],
    );
  }

  /** RedX direct order by tracking code + courierService, untrashed. */
  async orderByTrackingCode(
    tenantId: string,
    trackingCode: string,
    courierService: string,
  ): Promise<WebhookOrderRow | null> {
    return this.webhookOrderWhere(
      tenantId,
      `SELECT ${WEBHOOK_ORDER_COLUMNS} FROM "Order" ` +
        'WHERE tenant_id = $1 AND "courierTrackingCode" = $2 ' +
        'AND "courierService" = $3::"CourierService" ' +
        'AND "trashedAt" IS NULL ORDER BY id ASC LIMIT 1',
      [tenantId, trackingCode, courierService],
    );
  }

  /** Order by id, consumed columns (viaDispatch trashed check). */
  async orderById(
    tenantId: string,
    id: string,
  ): Promise<WebhookOrderRow | null> {
    return this.webhookOrderWhere(
      tenantId,
      `SELECT ${WEBHOOK_ORDER_COLUMNS} FROM "Order" ` +
        'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
      [tenantId, id],
    );
  }

  /** Consignment-update address read: shippingAddress only. */
  async orderShippingAddress(
    tenantId: string,
    id: string,
  ): Promise<{ shippingAddress: unknown } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT "shippingAddress" FROM "Order" ' +
            'WHERE tenant_id = $1 AND id = $2 LIMIT 1',
          [tenantId, id],
        );
        return rows.length > 0
          ? { shippingAddress: rows[0].shippingAddress ?? null }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** tryAdvanceOrderStatus order + status name (join, one read). */
  async orderWithStatusName(
    tenantId: string,
    id: string,
  ): Promise<{
    id: string;
    trashedAt: Date | null;
    status: { name: string };
  } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT o.id, (o."trashedAt" AT TIME ZONE \'UTC\') AS "trashedAt", ' +
            's.name AS "statusName" FROM "Order" o ' +
            'JOIN "OrderStatus" s ON s.tenant_id = o.tenant_id ' +
            'AND s.id = o."statusId" ' +
            'WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1',
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        return {
          id: rows[0].id as string,
          trashedAt:
            rows[0].trashedAt == null ? null : toDate(rows[0].trashedAt),
          status: { name: rows[0].statusName as string },
        };
      },
      READ_OPTIONS,
    );
  }

  /** OrderStatus by name: id/name (id consumed). */
  async orderStatusByName(
    tenantId: string,
    name: string,
  ): Promise<{ id: string; name: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, name FROM "OrderStatus" ' +
            'WHERE tenant_id = $1 AND name = $2 LIMIT 1',
          [tenantId, name],
        );
        return rows.length > 0
          ? { id: rows[0].id as string, name: rows[0].name as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Open (non-CLOSED) Return probe for an order: id only. */
  async openReturnForOrder(
    tenantId: string,
    orderId: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id FROM "Return" WHERE tenant_id = $1 ' +
            'AND "orderId" = $2 AND status <> \'CLOSED\'::"ReturnStatus" ' +
            'ORDER BY id ASC LIMIT 1',
          [tenantId, orderId],
        );
        return rows.length > 0 ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /**
   * Dispatch-registry order resolution: dispatch by courier+
   * consignment whose order is untrashed (Prisma relation filter;
   * NULL orderId never matches the join, as in Prisma).
   */
  async dispatchOrderId(
    tenantId: string,
    courier: string,
    consignmentId: string,
  ): Promise<{ orderId: string | null } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT d."orderId" FROM "Dispatch" d ' +
            'JOIN "Order" o ON o.tenant_id = d.tenant_id ' +
            'AND o.id = d."orderId" ' +
            'WHERE d.tenant_id = $1 AND d.courier = $2::"CourierService" ' +
            'AND d."consignmentId" = $3 AND o."trashedAt" IS NULL ' +
            'ORDER BY d.id ASC LIMIT 1',
          [tenantId, courier, consignmentId],
        );
        return rows.length > 0
          ? { orderId: rows[0].orderId as string | null }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Dispatch by courier+consignment: id/status probe. */
  async dispatchByConsignment(
    tenantId: string,
    courier: string,
    consignmentId: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, status FROM "Dispatch" WHERE tenant_id = $1 ' +
            'AND courier = $2::"CourierService" AND "consignmentId" = $3 ' +
            'ORDER BY id ASC LIMIT 1',
          [tenantId, courier, consignmentId],
        );
        return rows.length > 0
          ? { id: rows[0].id as string, status: rows[0].status as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Exceptional probe: dispatch by order+courier+consignment. */
  async dispatchByOrderConsignment(
    tenantId: string,
    orderId: string,
    courier: string,
    consignmentId: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, status FROM "Dispatch" WHERE tenant_id = $1 ' +
            'AND "orderId" = $2 AND courier = $3::"CourierService" ' +
            'AND "consignmentId" = $4 ORDER BY id ASC LIMIT 1',
          [tenantId, orderId, courier, consignmentId],
        );
        return rows.length > 0
          ? { id: rows[0].id as string, status: rows[0].status as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Oldest dispatch for order+courier (create-failed optimistic). */
  async oldestDispatchForOrder(
    tenantId: string,
    orderId: string,
    courier: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id, status FROM "Dispatch" WHERE tenant_id = $1 ' +
            'AND "orderId" = $2 AND courier = $3::"CourierService" ' +
            'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
          [tenantId, orderId, courier],
        );
        return rows.length > 0
          ? { id: rows[0].id as string, status: rows[0].status as string }
          : null;
      },
      READ_OPTIONS,
    );
  }

  /** Manual (NULL-consignment) dispatch awaiting identifiers. */
  async manualDispatchForOrder(
    tenantId: string,
    orderId: string,
    courier: string,
  ): Promise<{ id: string } | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id FROM "Dispatch" WHERE tenant_id = $1 ' +
            'AND "orderId" = $2 AND courier = $3::"CourierService" ' +
            'AND "consignmentId" IS NULL ' +
            'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
          [tenantId, orderId, courier],
        );
        return rows.length > 0 ? { id: rows[0].id as string } : null;
      },
      READ_OPTIONS,
    );
  }

  /** Cancelled-progress probe: any progressed dispatch for order. */
  async hasProgressDispatch(
    tenantId: string,
    orderId: string,
  ): Promise<boolean> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT id FROM "Dispatch" WHERE tenant_id = $1 ' +
            'AND "orderId" = $2 AND status = ANY(ARRAY[' +
            "'HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_HUB'," +
            "'ASSIGNED_TO_RIDER','DELIVERED','PARTIAL']::\"DispatchStatus\"[]) " +
            'ORDER BY id ASC LIMIT 1',
          [tenantId, orderId],
        );
        return rows.length > 0;
      },
      READ_OPTIONS,
    );
  }

  /** Count of consignment-linked dispatches (invoice-target). */
  async dispatchCountWithConsignment(
    tenantId: string,
    orderId: string,
    courier: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT count(*)::text AS n FROM "Dispatch" ' +
            'WHERE tenant_id = $1 AND "orderId" = $2 ' +
            'AND courier = $3::"CourierService" ' +
            'AND "consignmentId" IS NOT NULL',
          [tenantId, orderId, courier],
        );
        return Number(rows[0].n);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Dispatchable exchanges of an original order, newest first
   * (status name not in terminal set), consumed columns only.
   */
  async exchangeOrders(
    tenantId: string,
    originalId: string,
  ): Promise<WebhookOrderRow[]> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          'SELECT o.id, o."courierStatus", o."courierTrackingCode", ' +
            'o."courierConsignmentId", ' +
            '(o."trashedAt" AT TIME ZONE \'UTC\') AS "trashedAt" ' +
            'FROM "Order" o JOIN "OrderStatus" s ' +
            'ON s.tenant_id = o.tenant_id AND s.id = o."statusId" ' +
            'WHERE o.tenant_id = $1 AND o.kind = \'EXCHANGE\'::"OrderKind" ' +
            'AND o."exchangeOfOrderId" = $2 AND o."trashedAt" IS NULL ' +
            "AND s.name NOT IN ('Delivered','Cancelled','Returned'," +
            "'Return Pending') " +
            'ORDER BY o."createdAt" DESC, o.id DESC',
          [tenantId, originalId],
        );
        return rows.map((r) => this.mapWebhookOrder(r));
      },
      READ_OPTIONS,
    );
  }
}
