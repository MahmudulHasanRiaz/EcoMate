import type { SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Context-mode types for the Drizzle database facade (PLAN-v3 §3.1).
 *
 * There are exactly three entry points — withTenant, withPlatform,
 * withSystemLookup — and no bare `db`/pool handle in application code
 * (§3.4). Tx handles below are branded facades: they expose the Drizzle
 * query-builder surface plus parameterized pure SQL, hide `$client`/pool,
 * and throw StaleTxError once their transaction ends.
 */

export type AccessMode = 'read-only' | 'read-write';

export type IsolationLevel =
  | 'read committed'
  | 'repeatable read'
  | 'serializable';

/** DEC-10: impersonation ceiling is 30 minutes, then re-authorization. */
export const IMPERSONATION_MAX_MS = 30 * 60_000;

export interface ImpersonationMeta {
  /** Platform operator identity performing the impersonation. */
  operatorId: string;
  /** Reason is mandatory; recorded in audit (PLAN-v3 §3.11). */
  reason: string;
  /** Must be in the future and at most IMPERSONATION_MAX_MS from now. */
  expiresAt: Date | string;
}

export type OperationClass = 'read' | 'write' | 'money';

export interface TenantTxOptions {
  /** Default 'read-write'. Read paths must declare 'read-only' (§3.1). */
  accessMode?: AccessMode;
  /** Default 'read committed' (§3.1 pinned default). */
  isolationLevel?: IsolationLevel;
  /** Tx-local overrides; lock must stay below statement (§3.9 hierarchy). */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /**
   * Set when an operator is impersonating this tenant. Validated against
   * the 30-minute ceiling; operationClass 'money' is then banned (DEC-10).
   */
  impersonation?: ImpersonationMeta;
  operationClass?: OperationClass;
}

/**
 * Single fixed-shape read for DatabaseService.readTenantPipelined:
 * BEGIN/GUC/SELECT/COMMIT are queued in one tick and pipelined
 * (pg >= 8.23 `pipeline: true`); the server still executes them in
 * submission order, so the tx-local tenant GUC is set before the
 * SELECT runs. Parameterized pure SQL only — no literal interpolation.
 */
export interface PipelinedReadQuery {
  text: string;
  params?: readonly unknown[];
  preparedName?: string;
}

export interface PipelinedReadOptions {
  isolationLevel?: IsolationLevel;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  impersonation?: ImpersonationMeta;
}

export interface PlatformAuditMeta {
  operatorId: string;
  /** Purpose enum/string required for every cross-tenant operation (§3.11). */
  purpose: string;
  /** Default 'read' (read-only tx). 'write'/'money' open a read-write tx. */
  operationClass?: OperationClass;
  /** Tenants touched, when known up front; recorded in audit. */
  tenantIds?: string[];
  impersonation?: ImpersonationMeta;
  isolationLevel?: IsolationLevel;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
}

/** Allowlisted pre-tenant resolution purposes (§3.1/§3.10). */
export const SYSTEM_LOOKUP_PURPOSES = [
  'domain-resolution',
  'webhook-tenant-resolution',
  'session-tenant-claim',
  'tenant-status-check',
  // Prisma-removal STEP2: platform-global read-only probes that used
  // to ride the Prisma nil-tenant client (rawSystemQuery). Catalog /
  // control-plane reads only — no tenant GUC is set, so tenant tables
  // stay fail-closed under RLS.
  'health-check',
  'restore-probe',
  'rls-coverage',
] as const;

export type SystemLookupPurpose = (typeof SYSTEM_LOOKUP_PURPOSES)[number];

export interface PlatformAuditEvent {
  phase: 'intent' | 'completion';
  operatorId: string;
  purpose: string;
  operationClass: OperationClass;
  tenantIds: string[];
  impersonation?: { operatorId: string; reason: string; expiresAt: string };
  /** Completion only. */
  outcome?: 'success' | 'failure';
  at: Date;
}

/**
 * Audit seam. The append-only audit table + in-tx write (§3.11) land with
 * the schema workstream; until then withPlatform fails closed unless a
 * sink is injected. Intent is recorded before the operation runs
 * (fail-closed pre-audit); completion after COMMIT/ROLLBACK.
 */
export type PlatformAuditSink = (event: PlatformAuditEvent) => Promise<void>;

/**
 * Shared tx facade surface. `query` is parameterized pure SQL
 * ($1 placeholders, Rust/SQLx-shareable — Boss principle §1.5.9);
 * `execute` takes a Drizzle `sql` template only, never a raw string.
 * Query-builder methods delegate to the internal Drizzle instance bound
 * to the checked-out client. No `$client`, session, or pool accessor.
 */
export interface TxFacade {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
    options?: {
      /**
       * Opt-in pg named prepared statement: parse/plan cached per
       * pooled connection. Only for fixed-shape hot SQL; the name
       * must be unique per distinct text (version it on change).
       */
      preparedName?: string;
    },
  ): Promise<T[]>;
  execute: (query: SQL) => ReturnType<NodePgDatabase['execute']>;
  select: NodePgDatabase['select'];
  selectDistinct: NodePgDatabase['selectDistinct'];
  insert: NodePgDatabase['insert'];
  update: NodePgDatabase['update'];
  delete: NodePgDatabase['delete'];
  with: NodePgDatabase['with'];
  $with: NodePgDatabase['$with'];
}

export interface TenantTx extends TxFacade {
  readonly __brand: 'TenantTx';
  readonly tenantId: string;
  readonly accessMode: AccessMode;
}

export interface PlatformTx extends TxFacade {
  readonly __brand: 'PlatformTx';
  readonly accessMode: AccessMode;
}

export interface LookupTx extends TxFacade {
  readonly __brand: 'LookupTx';
  readonly accessMode: 'read-only';
  readonly purpose: SystemLookupPurpose;
}
