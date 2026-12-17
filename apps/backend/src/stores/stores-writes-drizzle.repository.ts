import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import type { TenantTx } from '../database/database.types';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { issueDedupeKey } from './sync/issue-message';

/**
 * Drizzle write path for stores (packet19a, dual-path flag-off,
 * departments/categories pattern). Proposed closure
 * 'stores.writes' — registry entry + env companions are
 * coordinator-owned (not touched here; the ClosureKey cast goes
 * away at integration). Until registered, production warns +
 * fails to Prisma and dev/test throw on the unknown key.
 * Flags-unwired short-circuits first in the selector below.
 *
 * Converted safe write sites (27): StoresService connect insert
 * (+ identity pre-check/raced re-read), update, webhook-ensure
 * outcome persist, testConnection providerStoreId/status flips,
 * reconnect status flip, disconnect flip, releaseIdentity
 * updateMany, ensureNativeStore create, recordHealthCheck
 * insert + store flip (11); DistributionService
 * ensureAssignment create, setOverride deleteMany + upsert,
 * bulkSet + runBulkJob assignment upserts, upsertRule (6);
 * WebhookFailuresService ignore + day-bucket record
 * update/create (3); SyncRunService resolveIssue updateMany +
 * upsertIssue update/create (3); WebhookHealthScheduler
 * recordHealed update/create (2); SyncOpsController
 * closeIssueGroup update + updateMany (2).
 *
 * PINNED on Prisma (deliberate, do not convert here):
 * - Token/credential columns: StoreCredential create
 *   (storeCredentialRow — connect/rotate/reconnect/secret
 *   ensure/Shopify token rotation all funnel there) and every
 *   credential read. No credential/token column is selected,
 *   inserted or updated by this file.
 * - Sync exactly-once: delivery-keyed webhook-failure record/
 *   resolve (deliveryKey dedupe + verified replay resolution),
 *   replay enqueue, SyncAttempt claim/retry, SyncRun
 *   begin/finish/cancel + item/attempt history, product/stock/
 *   category sync + mappings, order ingest/push/reconcile,
 *   import, webhook delivery dedupe, bridge companion leads.
 * - Stock/money writes: none in the converted set —
 *   distribution writes only the availability override/rule
 *   flags, never a stock quantity or price.
 *
 * Why parameterized pure SQL on tx.query: Boss's SQL-first
 * principle (PLAN-v3 §1.5) — $1-placeholder SQL is the shared
 * truth a future Rust/SQLx service reuses verbatim. Every
 * statement is tenant_id = $1 + RLS (withTenant tx-local GUC,
 * FORCE policy) defence-in-depth, AS-alias RETURNING lists in
 * Prisma model order, TIMESTAMP(3) read `AT TIME ZONE 'UTC'`
 * and written `(now() AT TIME ZONE 'UTC')` (Prisma wall-time-
 * as-UTC on any host TZ; @updatedAt/lastSeenAt bumped on every
 * update incl. updateMany, exactly as Prisma does). JSONB
 * binds as JSON text ::jsonb; explicit null binds NULL,
 * undefined fields are stripped. ids are app-generated
 * (Prisma uuid() is client-side). Enum values bind against
 * the enum column, so an invalid label errors in Postgres.
 *
 * Error parity: 23505 -> coded P2002, 23503 -> coded P2003,
 * missing/other-tenant update -> coded P2025 (synthesised
 * from RETURNING count 0), so existing service catch blocks
 * (connect P2002 reconnect payload, ensureAssignment
 * already-exists, closeIssueGroup not-found) behave
 * identically. Guard exceptions (404/400/409 messages) are
 * thrown with the exact Prisma-path wording.
 *
 * Atomicity: pre-check reads fold into the write tx where the
 * Prisma path did them immediately before the write
 * (departments pattern). Where the Prisma flow interleaves
 * non-DB steps (platform claim, credential row, provider
 * probe, bulk store list), the converted write keeps its
 * exact position and failure order — those flows had no
 * transaction before, so none is lost; each converted write
 * is one tx. No external call runs inside a tx.
 *
 * Failure contract: errors surface; no silent Prisma
 * fallback. Rollback is flipping 'stores.writes' off.
 * Golden embedded-PG proof: test/golden/
 * packet19a-stores-writes.golden.spec.ts (DEC-22).
 */

type Row = Record<string, unknown>;
type Tx = Pick<TenantTx, 'query'>;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

/**
 * Dual-path write selection shared by the stores services
 * (storesDrizzleRead pattern): 'stores.writes' closure flag
 * is the only enable path; anything else is Prisma. Enabled
 * but no DatabaseService wired throws (never silent
 * fallback). Registry/env companions are coordinator-owned.
 */
export function storesDrizzleWrite(
  flags: ClosureFlagsService | undefined,
  repository: StoresWritesDrizzleRepository | undefined,
): { repository: StoresWritesDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled('stores.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!repository) {
    throw new Error(
      'Closure "stores.writes" is enabled but DatabaseService ' +
        'is not wired into StoresModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown, table: string): never {
  const code = (err as { code?: string })?.code;
  if (code === 'P2025') throw err;
  if (code === '23505') {
    throw codedError('P2002', `Unique constraint failed (${table})`, err);
  }
  if (code === '23503') {
    throw codedError('P2003', `Foreign key constraint failed (${table})`, err);
  }
  throw err;
}

function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(value as string);
}

/** Column spec, same shape as stores-drizzle.repository.ts. */
type ColKind = 'plain' | 'date';
type ColSpec = readonly [string, string, ColKind?];
const dateCol = (field: string): ColSpec => [
  field,
  `({a}."${field}" AT TIME ZONE 'UTC')`,
  'date',
];
const enumCol = (field: string): ColSpec => [field, `{a}."${field}"::text`];
const plainCol = (field: string): ColSpec => [field, `{a}."${field}"`];
const TENANT: ColSpec = ['tenantId', '{a}.tenant_id'];

function colList(alias: string, specs: readonly ColSpec[]): string {
  return specs
    .map(([field, expr]) => `${expr.replaceAll('{a}', alias)} AS "${field}"`)
    .join(', ');
}
function mapRow(row: Row, specs: readonly ColSpec[]): Row {
  const out: Row = {};
  for (const [field, , kind] of specs) {
    const value = row[field];
    out[field] =
      kind === 'date' && value !== null && value !== undefined
        ? toDate(value)
        : (value ?? null);
  }
  return out;
}

/** Store scalars in Prisma model order (no credential column exists here). */
const STORE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  enumCol('kind'),
  plainCol('name'),
  plainCol('logoUrl'),
  plainCol('domainNormalised'),
  plainCol('identityFingerprint'),
  plainCol('providerStoreId'),
  enumCol('status'),
  enumCol('healthState'),
  plainCol('autoSyncEnabled'),
  plainCol('settings'),
  plainCol('pluginVersion'),
  plainCol('capabilities'),
  dateCol('lastSyncAt'),
  dateCol('lastHealthCheckAt'),
  plainCol('lastError'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

const HEALTH_CHECK_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  enumCol('state'),
  plainCol('reason'),
  plainCol('reachable'),
  plainCol('authenticated'),
  plainCol('permissionsOk'),
  plainCol('mediaReachable'),
  plainCol('detail'),
  dateCol('checkedAt'),
];

const ASSIGNMENT_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('productId'),
  enumCol('source'),
  plainCol('available'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

const AVAILABILITY_RULE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('categoryId'),
  plainCol('available'),
  plainCol('inheritFromParent'),
  dateCol('createdAt'),
  dateCol('updatedAt'),
];

/** StoreWebhookFailure scalars (payload is the J-11 sanitized allowlist). */
const WEBHOOK_FAILURE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('deliveryKey'),
  plainCol('topic'),
  plainCol('reason'),
  enumCol('status'),
  plainCol('payload'),
  plainCol('occurrences'),
  dateCol('firstSeenAt'),
  dateCol('lastSeenAt'),
  dateCol('resolvedAt'),
];

const STORE_SYNC_ISSUE_COLS: readonly ColSpec[] = [
  TENANT,
  plainCol('id'),
  plainCol('storeId'),
  plainCol('code'),
  enumCol('objectType'),
  plainCol('objectKey'),
  plainCol('productId'),
  plainCol('field'),
  plainCol('message'),
  enumCol('status'),
  plainCol('occurrences'),
  dateCol('firstSeenAt'),
  dateCol('lastSeenAt'),
  dateCol('resolvedAt'),
  plainCol('resolveNote'),
];

export interface CreateStoreInput {
  id: string;
  kind: string;
  name: string;
  domainNormalised: string | null;
  identityFingerprint: string;
  providerStoreId?: string;
}
export interface UpdateStoreInput {
  name?: string;
  settings?: Record<string, unknown>;
  autoSyncEnabled?: boolean;
  logoUrl?: string | null;
}
export interface HealthCheckInput {
  state: string;
  reason?: string;
  reachable: boolean;
  authenticated: boolean;
  permissionsOk: boolean;
  mediaReachable?: boolean;
  detail?: Record<string, unknown>;
}
export interface FailureDayBucketInput {
  storeId?: string | null;
  topic?: string | null;
  reason: string;
  payload?: Record<string, unknown> | null;
}
export interface SyncIssueInput {
  storeId: string;
  code: string;
  objectType: string;
  objectKey: string;
  productId?: string;
  field?: string;
  message: string;
}

export class StoresWritesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn, WRITE_OPTIONS);
  }

  // ── StoresService ────────────────────────────────────────────

  /**
   * Connect duplicate pre-check (read leg of the write closure):
   * identity fingerprint OR (kind, domain) within the tenant.
   * domainNormalised null binds NULL — `= NULL` never matches,
   * exactly Prisma's OR leg with a null domain (the fingerprint
   * leg still arbitrates). Returns the full row or null.
   */
  async findStoreIdentityConflict(
    tenantId: string,
    fingerprint: string,
    kind: string,
    domainNormalised: string | null,
  ): Promise<Row | null> {
    return this.write(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${colList('s', STORE_COLS)} FROM "Store" AS s ` +
          `WHERE s.tenant_id = $1 AND (s."identityFingerprint" = $2 ` +
          `OR (s.kind = $3 AND s."domainNormalised" = $4)) LIMIT 1`,
        [tenantId, fingerprint, kind, domainNormalised],
      );
      return rows.length > 0 ? mapRow(rows[0], STORE_COLS) : null;
    });
  }

  /** Connect insert: PENDING/DISCONNECTED, DB defaults for the rest. */
  async createStore(tenantId: string, input: CreateStoreInput): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "Store" AS s ` +
            `(tenant_id, id, kind, name, "domainNormalised", ` +
            `"identityFingerprint", "providerStoreId", status, ` +
            `"healthState", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', ` +
            `'DISCONNECTED', ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${colList('s', STORE_COLS)}`,
          [
            tenantId,
            input.id,
            input.kind,
            input.name,
            input.domainNormalised,
            input.identityFingerprint,
            input.providerStoreId ?? null,
          ],
        );
        return mapRow(rows[0], STORE_COLS);
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /** update(): name/settings/autoSyncEnabled/logoUrl only. */
  async updateStore(
    tenantId: string,
    id: string,
    input: UpdateStoreInput,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      const sets: string[] = [];
      const params: unknown[] = [tenantId, id];
      if (input.name !== undefined) {
        params.push(input.name);
        sets.push(`name = $${params.length}`);
      }
      if (input.settings !== undefined) {
        params.push(JSON.stringify(input.settings));
        sets.push(`settings = $${params.length}::jsonb`);
      }
      if (input.autoSyncEnabled !== undefined) {
        params.push(input.autoSyncEnabled);
        sets.push(`"autoSyncEnabled" = $${params.length}`);
      }
      if (input.logoUrl !== undefined) {
        params.push(input.logoUrl);
        sets.push(`"logoUrl" = $${params.length}`);
      }
      sets.push(`"updatedAt" = ${NOW_UTC}`);
      try {
        const rows = await tx.query(
          `UPDATE "Store" AS s SET ${sets.join(', ')} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `RETURNING ${colList('s', STORE_COLS)}`,
          params,
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Store)');
        }
        return mapRow(rows[0], STORE_COLS);
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /**
   * persistWebhookEnsureOutcome: settings read-merge-write in
   * one tx (Prisma path: requireStore + update). Missing store
   * -> P2025, caught by the service's best-effort warn exactly
   * as the Prisma NotFound was.
   */
  async mergeStoreSettingsKey(
    tenantId: string,
    storeId: string,
    key: string,
    value: unknown,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT s.settings FROM "Store" AS s ` +
          `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
        [tenantId, storeId],
      );
      if (current.length === 0) {
        throw codedError('P2025', 'Record to update not found (Store)');
      }
      const prev =
        (current[0].settings as Record<string, unknown> | null) ?? {};
      const next = { ...prev, [key]: value };
      try {
        await tx.query(
          `UPDATE "Store" AS s SET settings = $3::jsonb, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
          [tenantId, storeId, JSON.stringify(next)],
        );
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /**
   * testConnection post-probe flips, in Prisma order, one tx:
   * providerStoreId backfill, then PENDING -> CONNECTED. Each
   * leg runs only when the service's condition held; a missing
   * row mid-flight is P2025 as on the Prisma path.
   */
  async applyProbeStoreUpdates(
    tenantId: string,
    id: string,
    input: { providerStoreId?: string; markConnected?: boolean },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        if (input.providerStoreId !== undefined) {
          const rows = await tx.query(
            `UPDATE "Store" AS s SET "providerStoreId" = $3, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
            [tenantId, id, input.providerStoreId],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Store)');
          }
        }
        if (input.markConnected) {
          const rows = await tx.query(
            `UPDATE "Store" AS s SET status = 'CONNECTED', ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
            [tenantId, id],
          );
          if (rows.length === 0) {
            throw codedError('P2025', 'Record to update not found (Store)');
          }
        }
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /** reconnect(): status PENDING + lastError cleared, full row. */
  async reconnectStore(tenantId: string, id: string): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "Store" AS s SET status = 'PENDING', ` +
            `"lastError" = NULL, "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `RETURNING ${colList('s', STORE_COLS)}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Store)');
        }
        return mapRow(rows[0], STORE_COLS);
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /** disconnect(): status + healthState DISCONNECTED, full row. */
  async disconnectStore(tenantId: string, id: string): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "Store" AS s SET status = 'DISCONNECTED', ` +
            `"healthState" = 'DISCONNECTED', "updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `RETURNING ${colList('s', STORE_COLS)}`,
          [tenantId, id],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Store)');
        }
        return mapRow(rows[0], STORE_COLS);
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /**
   * releaseIdentity updateMany: clear the two globally-unique
   * identity columns + DISCONNECTED, NATIVE never touched.
   * Returns the affected count (0 = unknown/NATIVE/other
   * tenant, idempotent re-release still matches).
   */
  async releaseStoreIdentity(
    tenantId: string,
    storeId: string,
  ): Promise<number> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "Store" AS s SET "identityFingerprint" = NULL, ` +
            `"domainNormalised" = NULL, status = 'DISCONNECTED', ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 ` +
            `AND s.kind <> 'NATIVE' RETURNING s.id`,
          [tenantId, storeId],
        );
        return rows.length;
      } catch (err) {
        rethrowMapped(err, 'Store');
      }
    });
  }

  /**
   * ensureNativeStore: existing NATIVE row wins; else insert
   * CONNECTED/HEALTHY. A P2002 race loser re-reads the
   * winner in a fresh tx (the aborted tx cannot be reused) —
   * the service's Prisma catch/re-read, folded in.
   */
  async ensureNativeStore(tenantId: string): Promise<Row> {
    try {
      return await this.write(tenantId, async (tx) => {
        const existing = await tx.query(
          `SELECT ${colList('s', STORE_COLS)} FROM "Store" AS s ` +
            `WHERE s.tenant_id = $1 AND s.kind = 'NATIVE' LIMIT 1`,
          [tenantId],
        );
        if (existing.length > 0) return mapRow(existing[0], STORE_COLS);
        try {
          const rows = await tx.query(
            `INSERT INTO "Store" AS s ` +
              `(tenant_id, id, kind, name, status, "healthState", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, 'NATIVE', 'Native Website', ` +
              `'CONNECTED', 'HEALTHY', ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${colList('s', STORE_COLS)}`,
            [tenantId, randomUUID()],
          );
          return mapRow(rows[0], STORE_COLS);
        } catch (err) {
          rethrowMapped(err, 'Store');
        }
      });
    } catch (err) {
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      const raced = await this.write(tenantId, async (tx) => {
        const rows = await tx.query(
          `SELECT ${colList('s', STORE_COLS)} FROM "Store" AS s ` +
            `WHERE s.tenant_id = $1 AND s.kind = 'NATIVE' LIMIT 1`,
          [tenantId],
        );
        return rows.length > 0 ? mapRow(rows[0], STORE_COLS) : null;
      });
      if (raced) return raced;
      throw err;
    }
  }

  /**
   * recordHealthCheck: health row insert + store healthState/
   * lastHealthCheckAt flip, one tx, Prisma order (FK failure
   * on a missing store is P2003 before any store write).
   */
  async recordHealthCheck(
    tenantId: string,
    storeId: string,
    check: HealthCheckInput,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          `INSERT INTO "StoreHealthCheck" AS h ` +
            `(tenant_id, id, "storeId", state, reason, reachable, ` +
            `authenticated, "permissionsOk", "mediaReachable", ` +
            `detail, "checkedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
            `$10::jsonb, ${NOW_UTC}) RETURNING h.id`,
          [
            tenantId,
            randomUUID(),
            storeId,
            check.state,
            check.reason ?? null,
            check.reachable,
            check.authenticated,
            check.permissionsOk,
            check.mediaReachable ?? null,
            check.detail === undefined ? null : JSON.stringify(check.detail),
          ],
        );
        const rows = await tx.query(
          `UPDATE "Store" AS s SET "healthState" = $3, ` +
            `"lastHealthCheckAt" = ${NOW_UTC}, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE s.tenant_id = $1 AND s.id = $2 RETURNING s.id`,
          [tenantId, storeId, check.state],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (Store)');
        }
      } catch (err) {
        rethrowMapped(err, 'StoreHealthCheck');
      }
    });
  }

  // ── DistributionService ──────────────────────────────────────

  /** requireExternalStore leg: 404 missing, 400 NATIVE (BR-20). */
  private async requireExternalStoreKind(
    tx: Tx,
    tenantId: string,
    storeId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT s.kind::text AS kind FROM "Store" AS s ` +
        `WHERE s.tenant_id = $1 AND s.id = $2 LIMIT 1`,
      [tenantId, storeId],
    );
    if (rows.length === 0) throw new NotFoundException('Store not found');
    if (rows[0].kind === 'NATIVE') {
      throw new BadRequestException(
        'NATIVE store is never a distribution target (BR-20)',
      );
    }
  }

  private async requireProductExists(
    tx: Tx,
    tenantId: string,
    productId: string,
  ): Promise<void> {
    const rows = await tx.query(
      `SELECT p.id FROM "Product" AS p ` +
        `WHERE p.tenant_id = $1 AND p.id = $2 LIMIT 1`,
      [tenantId, productId],
    );
    if (rows.length === 0) throw new NotFoundException('Product not found');
  }

  /**
   * ensureAssignment: guards + existing check + create, one
   * tx. Existing row (even available=false) untouched; a
   * P2002 race surfaces coded for the service's
   * already-exists catch, exactly as Prisma.
   */
  async ensureAssignment(
    tenantId: string,
    productId: string,
    storeId: string,
  ): Promise<{ created: boolean }> {
    return this.write(tenantId, async (tx) => {
      await this.requireExternalStoreKind(tx, tenantId, storeId);
      await this.requireProductExists(tx, tenantId, productId);
      const existing = await tx.query(
        `SELECT a.id FROM "ProductStoreAssignment" AS a ` +
          `WHERE a.tenant_id = $1 AND a."storeId" = $2 ` +
          `AND a."productId" = $3 LIMIT 1`,
        [tenantId, storeId, productId],
      );
      if (existing.length > 0) return { created: false };
      try {
        await tx.query(
          `INSERT INTO "ProductStoreAssignment" AS a ` +
            `(tenant_id, id, "storeId", "productId", source, ` +
            `available, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, 'MANUAL', true, ` +
            `${NOW_UTC}, ${NOW_UTC}) RETURNING a.id`,
          [tenantId, randomUUID(), storeId, productId],
        );
        return { created: true };
      } catch (err) {
        rethrowMapped(err, 'ProductStoreAssignment');
      }
    });
  }

  /** setOverride available=null leg: guards + deleteMany. */
  async clearAssignment(
    tenantId: string,
    productId: string,
    storeId: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      await this.requireExternalStoreKind(tx, tenantId, storeId);
      await this.requireProductExists(tx, tenantId, productId);
      try {
        await tx.query(
          `DELETE FROM "ProductStoreAssignment" AS a ` +
            `WHERE a.tenant_id = $1 AND a."productId" = $2 ` +
            `AND a."storeId" = $3 RETURNING a.id`,
          [tenantId, productId, storeId],
        );
      } catch (err) {
        rethrowMapped(err, 'ProductStoreAssignment');
      }
    });
  }

  /**
   * Assignment upsert on the (storeId, productId) unique —
   * setOverride (with guards folded) and the bulk loops
   * (per-row tx, preserving bulk partial-progress semantics;
   * the bulk store/product pre-reads stay in the service).
   */
  async upsertAssignment(
    tenantId: string,
    productId: string,
    storeId: string,
    available: boolean,
    opts?: { guard?: boolean },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      if (opts?.guard) {
        await this.requireExternalStoreKind(tx, tenantId, storeId);
        await this.requireProductExists(tx, tenantId, productId);
      }
      try {
        const rows = await tx.query(
          `INSERT INTO "ProductStoreAssignment" AS a ` +
            `(tenant_id, id, "storeId", "productId", source, ` +
            `available, "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, 'MANUAL', $5, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", "productId") DO UPDATE SET ` +
            `source = 'MANUAL', available = EXCLUDED.available, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `RETURNING ${colList('a', ASSIGNMENT_COLS)}`,
          [tenantId, randomUUID(), storeId, productId, available],
        );
        return mapRow(rows[0], ASSIGNMENT_COLS);
      } catch (err) {
        rethrowMapped(err, 'ProductStoreAssignment');
      }
    });
  }

  /**
   * upsertRule: guards + existing inheritFromParent read +
   * upsert on (storeId, categoryId), one tx. An update
   * without the flag preserves the stored inherit value.
   */
  async upsertAvailabilityRule(
    tenantId: string,
    storeId: string,
    categoryId: string,
    input: { available: boolean; inheritFromParent?: boolean },
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      await this.requireExternalStoreKind(tx, tenantId, storeId);
      const category = await tx.query(
        `SELECT c.id FROM "Category" AS c ` +
          `WHERE c.tenant_id = $1 AND c.id = $2 LIMIT 1`,
        [tenantId, categoryId],
      );
      if (category.length === 0) {
        throw new NotFoundException('Category not found');
      }
      const existing = await tx.query(
        `SELECT r."inheritFromParent" FROM "StoreAvailabilityRule" AS r ` +
          `WHERE r.tenant_id = $1 AND r."storeId" = $2 ` +
          `AND r."categoryId" = $3 LIMIT 1`,
        [tenantId, storeId, categoryId],
      );
      const inheritFromParent =
        input.inheritFromParent ??
        (existing[0]?.inheritFromParent as boolean | undefined) ??
        false;
      try {
        const rows = await tx.query(
          `INSERT INTO "StoreAvailabilityRule" AS r ` +
            `(tenant_id, id, "storeId", "categoryId", available, ` +
            `"inheritFromParent", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, ${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT ("storeId", "categoryId") DO UPDATE SET ` +
            `available = EXCLUDED.available, ` +
            `"inheritFromParent" = EXCLUDED."inheritFromParent", ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `RETURNING ${colList('r', AVAILABILITY_RULE_COLS)}`,
          [
            tenantId,
            randomUUID(),
            storeId,
            categoryId,
            input.available,
            inheritFromParent,
          ],
        );
        return mapRow(rows[0], AVAILABILITY_RULE_COLS);
      } catch (err) {
        rethrowMapped(err, 'StoreAvailabilityRule');
      }
    });
  }

  // ── WebhookFailuresService ───────────────────────────────────

  /**
   * ignore(): existence/store/status guards + OPEN -> IGNORED
   * in one tx, exact Prisma-path messages. (Delivery-keyed
   * record/resolve stay Prisma — exactly-once, see header.)
   */
  async ignoreWebhookFailure(
    tenantId: string,
    failureId: string,
    storeId: string,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      const current = await tx.query(
        `SELECT f."storeId", f.status::text AS status ` +
          `FROM "StoreWebhookFailure" AS f ` +
          `WHERE f.tenant_id = $1 AND f.id = $2 LIMIT 1`,
        [tenantId, failureId],
      );
      if (current.length === 0 || current[0].storeId !== storeId) {
        throw new NotFoundException('Webhook failure not found');
      }
      if (current[0].status !== 'OPEN') {
        throw new ConflictException(
          `Webhook failure is ${current[0].status as string}`,
        );
      }
      try {
        const rows = await tx.query(
          `UPDATE "StoreWebhookFailure" AS f ` +
            `SET status = 'IGNORED', "resolvedAt" = ${NOW_UTC}, ` +
            `"lastSeenAt" = ${NOW_UTC} ` +
            `WHERE f.tenant_id = $1 AND f.id = $2 ` +
            `RETURNING ${colList('f', WEBHOOK_FAILURE_COLS)}`,
          [tenantId, failureId],
        );
        if (rows.length === 0) {
          throw codedError(
            'P2025',
            'Record to update not found (StoreWebhookFailure)',
          );
        }
        return mapRow(rows[0], WEBHOOK_FAILURE_COLS);
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookFailure');
      }
    });
  }

  /**
   * recordByDayBucket: today's OPEN (store, reason) bucket
   * bump (occurrences +1, topic/payload refresh only when
   * supplied) or create. Find-then-create stays non-atomic
   * across concurrent txs, exactly as the Prisma path
   * documents (benign split occurrences; the delivery-keyed
   * path is the exact one and stays Prisma). storeId null
   * matches `IS NULL`, as Prisma's null where does.
   */
  async recordFailureDayBucket(
    tenantId: string,
    input: FailureDayBucketInput,
    dayStart: Date,
  ): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT f.id FROM "StoreWebhookFailure" AS f ` +
          `WHERE f.tenant_id = $1 ` +
          `AND f."storeId" IS NOT DISTINCT FROM $2 ` +
          `AND f.reason = $3 AND f.status = 'OPEN' ` +
          `AND f."firstSeenAt" >= ($4::timestamptz AT TIME ZONE 'UTC') ` +
          `ORDER BY f."firstSeenAt" DESC, f.id DESC LIMIT 1`,
        [tenantId, input.storeId ?? null, input.reason, dayStart.toISOString()],
      );
      try {
        if (existing.length > 0) {
          const sets = [
            'occurrences = f.occurrences + 1',
            `"lastSeenAt" = ${NOW_UTC}`,
          ];
          const params: unknown[] = [tenantId, existing[0].id];
          if (input.topic) {
            params.push(input.topic);
            sets.push(`topic = $${params.length}`);
          }
          if (input.payload) {
            params.push(JSON.stringify(input.payload));
            sets.push(`payload = $${params.length}::jsonb`);
          }
          const rows = await tx.query(
            `UPDATE "StoreWebhookFailure" AS f SET ${sets.join(', ')} ` +
              `WHERE f.tenant_id = $1 AND f.id = $2 ` +
              `RETURNING ${colList('f', WEBHOOK_FAILURE_COLS)}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (StoreWebhookFailure)',
            );
          }
          return mapRow(rows[0], WEBHOOK_FAILURE_COLS);
        }
        const rows = await tx.query(
          `INSERT INTO "StoreWebhookFailure" AS f ` +
            `(tenant_id, id, "storeId", topic, reason, status, ` +
            `payload, occurrences, "firstSeenAt", "lastSeenAt") ` +
            `VALUES ($1, $2, $3, $4, $5, 'OPEN', $6::jsonb, 1, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${colList('f', WEBHOOK_FAILURE_COLS)}`,
          [
            tenantId,
            randomUUID(),
            input.storeId ?? null,
            input.topic ?? null,
            input.reason,
            input.payload ? JSON.stringify(input.payload) : null,
          ],
        );
        return mapRow(rows[0], WEBHOOK_FAILURE_COLS);
      } catch (err) {
        rethrowMapped(err, 'StoreWebhookFailure');
      }
    });
  }

  // ── StoreSyncIssue (sync-run / health scheduler / sync-ops) ──

  /** resolveIssue updateMany: OPEN -> RESOLVED + note. */
  async resolveSyncIssue(
    tenantId: string,
    storeId: string,
    code: string,
    objectKey: string,
    note: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        await tx.query(
          `UPDATE "StoreSyncIssue" AS i SET status = 'RESOLVED', ` +
            `"resolvedAt" = ${NOW_UTC}, "resolveNote" = $5, ` +
            `"lastSeenAt" = ${NOW_UTC} ` +
            `WHERE i.tenant_id = $1 AND i."storeId" = $2 ` +
            `AND i.code = $3 AND i."objectKey" = $4 ` +
            `AND i.status = 'OPEN' RETURNING i.id`,
          [tenantId, storeId, code, objectKey, note],
        );
      } catch (err) {
        rethrowMapped(err, 'StoreSyncIssue');
      }
    });
  }

  /**
   * upsertIssue: compact-state branch preserved — existing
   * row bumps occurrences/message (RESOLVED reopens, IGNORED
   * stays), else create OPEN. A create race surfaces P2002
   * uncaught, exactly as the Prisma path.
   */
  async upsertSyncIssue(tenantId: string, issue: SyncIssueInput): Promise<Row> {
    return this.write(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT i.id, i.status::text AS status ` +
          `FROM "StoreSyncIssue" AS i ` +
          `WHERE i.tenant_id = $1 AND i."storeId" = $2 ` +
          `AND i.code = $3 AND i."objectKey" = $4 LIMIT 1`,
        [tenantId, issue.storeId, issue.code, issue.objectKey],
      );
      try {
        if (existing.length > 0) {
          const reopen = existing[0].status === 'RESOLVED';
          const rows = await tx.query(
            `UPDATE "StoreSyncIssue" AS i ` +
              `SET occurrences = i.occurrences + 1, message = $3, ` +
              `"productId" = $4, field = $5, ` +
              (reopen
                ? `status = 'OPEN', "resolvedAt" = NULL, ` +
                  `"resolveNote" = NULL, `
                : '') +
              `"lastSeenAt" = ${NOW_UTC} ` +
              `WHERE i.tenant_id = $1 AND i.id = $2 ` +
              `RETURNING ${colList('i', STORE_SYNC_ISSUE_COLS)}`,
            [
              tenantId,
              existing[0].id,
              issue.message,
              issue.productId ?? null,
              issue.field ?? null,
            ],
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (StoreSyncIssue)',
            );
          }
          return mapRow(rows[0], STORE_SYNC_ISSUE_COLS);
        }
        const rows = await tx.query(
          `INSERT INTO "StoreSyncIssue" AS i ` +
            `(tenant_id, id, "storeId", code, "objectType", ` +
            `"objectKey", "productId", field, message, status, ` +
            `occurrences, "firstSeenAt", "lastSeenAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ` +
            `'OPEN', 1, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${colList('i', STORE_SYNC_ISSUE_COLS)}`,
          [
            tenantId,
            randomUUID(),
            issue.storeId,
            issue.code,
            issue.objectType,
            issue.objectKey,
            issue.productId ?? null,
            issue.field ?? null,
            issue.message,
          ],
        );
        return mapRow(rows[0], STORE_SYNC_ISSUE_COLS);
      } catch (err) {
        rethrowMapped(err, 'StoreSyncIssue');
      }
    });
  }

  /**
   * recordHealed (webhook health sweep): compact-state
   * RESOLVED row, occurrences bump on recurrence. Message/
   * note wording stays in the scheduler.
   */
  async recordHealedIssue(
    tenantId: string,
    storeId: string,
    code: string,
    message: string,
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const existing = await tx.query(
        `SELECT i.id FROM "StoreSyncIssue" AS i ` +
          `WHERE i.tenant_id = $1 AND i."storeId" = $2 ` +
          `AND i.code = $3 AND i."objectKey" = 'webhook-heal' LIMIT 1`,
        [tenantId, storeId, code],
      );
      try {
        if (existing.length > 0) {
          await tx.query(
            `UPDATE "StoreSyncIssue" AS i ` +
              `SET occurrences = i.occurrences + 1, message = $3, ` +
              `status = 'RESOLVED', "resolvedAt" = ${NOW_UTC}, ` +
              `"resolveNote" = ` +
              `'Auto-healed by the hourly webhook health check.', ` +
              `"lastSeenAt" = ${NOW_UTC} ` +
              `WHERE i.tenant_id = $1 AND i.id = $2 RETURNING i.id`,
            [tenantId, existing[0].id, message],
          );
        } else {
          await tx.query(
            `INSERT INTO "StoreSyncIssue" AS i ` +
              `(tenant_id, id, "storeId", code, "objectType", ` +
              `"objectKey", message, status, occurrences, ` +
              `"firstSeenAt", "lastSeenAt", "resolvedAt", ` +
              `"resolveNote") ` +
              `VALUES ($1, $2, $3, $4, 'ORDER', 'webhook-heal', ` +
              `$5, 'RESOLVED', 1, ${NOW_UTC}, ${NOW_UTC}, ` +
              `${NOW_UTC}, ` +
              `'Auto-healed by the hourly webhook health check.') ` +
              `RETURNING i.id`,
            [tenantId, randomUUID(), storeId, code, message],
          );
        }
      } catch (err) {
        rethrowMapped(err, 'StoreSyncIssue');
      }
    });
  }

  /**
   * closeIssueGroup: target + same-(store,code,status)
   * candidates + dedupe-key group updateMany in one tx.
   * Missing target preserves the Prisma update() not-found
   * behaviour (P2025). Returns the target as read (the
   * controller spreads it — resolvedAt stays the pre-close
   * value, exactly as the Prisma path returned) + group size.
   */
  async closeSyncIssueGroup(
    tenantId: string,
    id: string,
    status: 'RESOLVED' | 'IGNORED',
    note: string,
  ): Promise<{ target: Row; closedCount: number }> {
    return this.write(tenantId, async (tx) => {
      const targets = await tx.query(
        `SELECT ${colList('i', STORE_SYNC_ISSUE_COLS)} ` +
          `FROM "StoreSyncIssue" AS i ` +
          `WHERE i.tenant_id = $1 AND i.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (targets.length === 0) {
        // Preserve the old not-found behaviour of update() on a bad id.
        throw codedError(
          'P2025',
          'Record to update not found (StoreSyncIssue)',
        );
      }
      const target = mapRow(targets[0], STORE_SYNC_ISSUE_COLS);
      const candidates = await tx.query(
        `SELECT ${colList('i', STORE_SYNC_ISSUE_COLS)} ` +
          `FROM "StoreSyncIssue" AS i ` +
          `WHERE i.tenant_id = $1 AND i."storeId" = $2 ` +
          `AND i.code = $3 AND i.status = $4`,
        [tenantId, target.storeId, target.code, target.status],
      );
      const key = issueDedupeKey(target);
      const ids = candidates
        .map((r) => mapRow(r, STORE_SYNC_ISSUE_COLS))
        .filter((r) => issueDedupeKey(r) === key)
        .map((r) => r.id as string);
      const groupIds = ids.length ? ids : [id];
      try {
        await tx.query(
          `UPDATE "StoreSyncIssue" AS i SET status = $3, ` +
            `"resolvedAt" = ${NOW_UTC}, "resolveNote" = $4, ` +
            `"lastSeenAt" = ${NOW_UTC} ` +
            `WHERE i.tenant_id = $1 AND i.id = ANY($2::text[]) ` +
            `RETURNING i.id`,
          [tenantId, groupIds, status, note],
        );
      } catch (err) {
        rethrowMapped(err, 'StoreSyncIssue');
      }
      return { target, closedCount: groupIds.length };
    });
  }
}
