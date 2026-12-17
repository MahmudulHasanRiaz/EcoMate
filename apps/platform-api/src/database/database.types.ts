import type { SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Context types for the platform Drizzle facade (PLATFORM-INFRA-DESIGN
 * §2/§3, decisions D2/D8).
 *
 * There is exactly one entry point — `withPlatform(ctx, fn)` — and no
 * bare `db`/pool handle in application code. Contexts are branded and
 * minted only by context.ts from validated identity; the tx handle is
 * a branded facade hiding `$client`/pool that throws StaleTxError once
 * its transaction ends.
 *
 * No tenant dimension: the platform DB has no tenant_id/RLS today, so
 * the tx-local GUCs the facade sets are defence-in-depth + future
 * policy hooks, NOT isolation proof (design §1). Until the §7 role
 * split lands, converted code runs on the existing runtime URL
 * (superuser posture today) — explicit predicates, purpose/role checks
 * and golden negatives are the mitigation, stated plainly.
 */

/**
 * Allowlisted purposes (D8: enum, never free text). Adding a purpose
 * is a reviewed change in the closure packet that needs it.
 * Naming: `<module>.<action-class>`; export is separate because bulk
 * PII must be distinguishable in audit from ordinary reads.
 */
export const PLATFORM_PURPOSES = [
  'leads.read',
  'leads.write',
  'leads.export',
  'leads.public-capture',
  'tenants.read',
  'plans.read',
  'billing.read',
  'blog.read',
  'landing-content.read',
  'case-studies.read',
  'client-reviews.read',
  'domains.read',
  'features.read',
  'pricing.read',
  'users.read',
  'audit.read',
  'search.read',
  'media.read',
  'usage.read',
  'metrics.read',
  'retention.read',
  'plan-change-requests.read',
  'external-stores.read',
  'internal.read',
  'ad-dispatch.read',
  'settings.read',
  'config.read',
  'email-balance.read',
  'sms-balance.read',
  'blog.write',
  'case-studies.write',
  'client-reviews.write',
  'landing.write',
  'media.write',
  'external-stores.write',
  'domains.write',
  'features.write',
  'settings.write',
  'config.write',
  'plans.write',
  'plan-change-requests.write',
  'billing.write',
  'tenants.write',
  'pricing.write',
  'pricing-config.write',
  'usage.write',
  'users.write',
  'auth.write',
  'jobs.write',
  'internal.write',
  'ad-dispatch.write',
  'billing.money',
  'pricing.money',
  'pricing-config.money',
  'usage.balances',
  'email-balance.money',
  'sms-balance.money',
  'tenants.provisioning.write',
  'plan-change-requests.money',
  'signup.write',
  'provisioning.write',
  'jobs.read',
  'tenants.money',
  'signup.public-capture',
  'auth.read',
  'tenants.lifecycle.write',
  'plans.public-read',
  'audit.export',
] as const;

export type PlatformPurpose = (typeof PLATFORM_PURPOSES)[number];

/** PlatformUserRole enum values (prisma/schema.prisma). */
export const PLATFORM_ROLES = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
  'READONLY',
] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];

/**
 * Purpose -> operator roles allowed to mint it (design §2). The guard
 * (ConsoleAuthModeGuard/RolesGuard) stays the primary gate; this table
 * is defence-in-depth that catches a service called from the wrong
 * controller. `leads.public-capture` has NO operator roles: it is
 * minted only by mintPublicCaptureContext (design §3).
 */
/** Operator roles allowed to mint ordinary platform read purposes. */
export const PLATFORM_READ_ROLES: readonly PlatformRole[] = [
  'SUPERADMIN',
  'BILLING',
  'SUPPORT',
];

export const PLATFORM_PURPOSE_ROLES: Readonly<
  Record<PlatformPurpose, readonly PlatformRole[]>
> = {
  'leads.read': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'leads.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'leads.export': ['SUPERADMIN', 'BILLING'],
  'leads.public-capture': [],
  'tenants.read': PLATFORM_READ_ROLES,
  'plans.read': PLATFORM_READ_ROLES,
  'billing.read': PLATFORM_READ_ROLES,
  'blog.read': PLATFORM_READ_ROLES,
  'landing-content.read': PLATFORM_READ_ROLES,
  'case-studies.read': PLATFORM_READ_ROLES,
  'client-reviews.read': PLATFORM_READ_ROLES,
  'domains.read': PLATFORM_READ_ROLES,
  'features.read': PLATFORM_READ_ROLES,
  'pricing.read': PLATFORM_READ_ROLES,
  'users.read': ['SUPERADMIN'],
  'audit.read': PLATFORM_READ_ROLES,
  'search.read': PLATFORM_READ_ROLES,
  'media.read': PLATFORM_READ_ROLES,
  'usage.read': PLATFORM_READ_ROLES,
  'metrics.read': PLATFORM_READ_ROLES,
  'retention.read': PLATFORM_READ_ROLES,
  'plan-change-requests.read': PLATFORM_READ_ROLES,
  'external-stores.read': PLATFORM_READ_ROLES,
  'internal.read': PLATFORM_READ_ROLES,
  'ad-dispatch.read': PLATFORM_READ_ROLES,
  'settings.read': PLATFORM_READ_ROLES,
  'config.read': PLATFORM_READ_ROLES,
  'email-balance.read': PLATFORM_READ_ROLES,
  'sms-balance.read': PLATFORM_READ_ROLES,
  'blog.write': ['SUPERADMIN', 'BILLING'],
  'case-studies.write': ['SUPERADMIN', 'BILLING'],
  'client-reviews.write': ['SUPERADMIN', 'BILLING'],
  'landing.write': ['SUPERADMIN', 'BILLING'],
  'media.write': ['SUPERADMIN', 'BILLING'],
  'external-stores.write': [],
  'domains.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'features.write': ['SUPERADMIN', 'BILLING'],
  'settings.write': ['SUPERADMIN'],
  'config.write': ['SUPERADMIN'],
  'plans.write': ['SUPERADMIN', 'BILLING'],
  'plan-change-requests.write': ['SUPERADMIN', 'BILLING'],
  'billing.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'tenants.write': ['SUPERADMIN', 'BILLING'],
  'pricing.write': ['SUPERADMIN', 'BILLING'],
  'pricing-config.write': ['SUPERADMIN'],
  'usage.write': ['SUPERADMIN', 'BILLING'],
  'users.write': ['SUPERADMIN'],
  'auth.write': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  'jobs.write': [],
  'internal.write': [],
  'ad-dispatch.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'billing.money': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  'pricing.money': ['SUPERADMIN', 'BILLING'],
  'pricing-config.money': ['SUPERADMIN'],
  'usage.balances': ['SUPERADMIN', 'BILLING'],
  'email-balance.money': ['SUPERADMIN', 'BILLING'],
  'sms-balance.money': ['SUPERADMIN', 'BILLING'],
  'tenants.provisioning.write': ['SUPERADMIN', 'SUPPORT'],
  'plan-change-requests.money': ['SUPERADMIN', 'BILLING'],
  'signup.write': [],
  'provisioning.write': [],
  // System-only (hourly tick / operator trigger already guarded).
  'jobs.read': [],
  'tenants.money': ['SUPERADMIN', 'BILLING'],
  // Public-capture only (mintPublicCaptureContext), like leads.
  'signup.public-capture': [],
  // Own-profile self-read for every role (same set as auth.write).
  'auth.read': ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'],
  // updateStatus controller roles; SYSTEM job identity for sweeps.
  'tenants.lifecycle.write': ['SUPERADMIN', 'BILLING', 'SUPPORT'],
  // SYSTEM-only public catalogue identity, no operator roles.
  'plans.public-read': [],
  // Bulk PII export: SUPERADMIN/BILLING only (leads.export rule).
  'audit.export': ['SUPERADMIN', 'BILLING'],
};

export type OperationClass = 'read' | 'write' | 'money';

/** Default operationClass per purpose; minters may narrow/override
 *  within the combinations context.ts validates. `leads.export`
 *  defaults to 'read'; the audited export path overrides to 'write'
 *  so the AuditLog row lands in the same read-write tx (design §4). */
export const PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS: Readonly<
  Record<PlatformPurpose, OperationClass>
> = {
  'leads.read': 'read',
  'leads.write': 'write',
  'leads.export': 'read',
  'leads.public-capture': 'write',
  'tenants.read': 'read',
  'plans.read': 'read',
  'billing.read': 'read',
  'blog.read': 'read',
  'landing-content.read': 'read',
  'case-studies.read': 'read',
  'client-reviews.read': 'read',
  'domains.read': 'read',
  'features.read': 'read',
  'pricing.read': 'read',
  'users.read': 'read',
  'audit.read': 'read',
  'search.read': 'read',
  'media.read': 'read',
  'usage.read': 'read',
  'metrics.read': 'read',
  'retention.read': 'read',
  'plan-change-requests.read': 'read',
  'external-stores.read': 'read',
  'internal.read': 'read',
  'ad-dispatch.read': 'read',
  'settings.read': 'read',
  'config.read': 'read',
  'email-balance.read': 'read',
  'sms-balance.read': 'read',
  'blog.write': 'write',
  'case-studies.write': 'write',
  'client-reviews.write': 'write',
  'landing.write': 'write',
  'media.write': 'write',
  'external-stores.write': 'write',
  'domains.write': 'write',
  'features.write': 'write',
  'settings.write': 'write',
  'config.write': 'write',
  'plans.write': 'write',
  'plan-change-requests.write': 'write',
  'billing.write': 'write',
  'tenants.write': 'write',
  'pricing.write': 'write',
  'pricing-config.write': 'write',
  'usage.write': 'write',
  'users.write': 'write',
  'auth.write': 'write',
  'jobs.write': 'write',
  'internal.write': 'write',
  'ad-dispatch.write': 'write',
  'billing.money': 'money',
  'pricing.money': 'money',
  'pricing-config.money': 'money',
  'usage.balances': 'money',
  'email-balance.money': 'money',
  'sms-balance.money': 'money',
  'tenants.provisioning.write': 'write',
  'plan-change-requests.money': 'money',
  'signup.write': 'write',
  'provisioning.write': 'write',
  'jobs.read': 'read',
  'tenants.money': 'money',
  'signup.public-capture': 'write',
  'auth.read': 'read',
  'tenants.lifecycle.write': 'write',
  'plans.public-read': 'read',
  'audit.export': 'read',
};

/** Pre-auth public-capture surfaces (design §3, D2). Each source has
 *  exactly one matching purpose; a public-capture identity may mint
 *  only its own purpose, never the other surface's. */
export const PLATFORM_PUBLIC_CAPTURE_PURPOSES = {
  'public-leads': 'leads.public-capture',
  'public-signup': 'signup.public-capture',
} as const satisfies Record<string, PlatformPurpose>;

export type PlatformPublicCaptureSource =
  keyof typeof PLATFORM_PUBLIC_CAPTURE_PURPOSES;

export type PlatformPublicCapturePurpose =
  (typeof PLATFORM_PUBLIC_CAPTURE_PURPOSES)[PlatformPublicCaptureSource];

export type PlatformIdentity =
  | { kind: 'operator'; operatorId: string; role: PlatformRole }
  /** Pre-auth public capture (design §3). No operatorId — never
   *  mint a fake/system operator user for it. */
  | { kind: 'public-capture'; source: PlatformPublicCaptureSource }
  /** Jobs/webhooks, re-validated payload (later packets). */
  | { kind: 'system'; job: string };

/**
 * Branded, minted-only context. Application code cannot fabricate one:
 * context.ts registers every minted instance and the service rejects
 * unregistered objects before checkout. Identity never comes from
 * request body/query/header.
 */
export interface PlatformContext {
  readonly __brand: 'PlatformContext';
  readonly identity: PlatformIdentity;
  readonly purpose: PlatformPurpose;
  readonly operationClass: OperationClass;
  /** Tenants touched, when known up front; recorded in audit. */
  readonly tenantIds?: readonly string[];
  readonly ip?: string;
  readonly userAgent?: string;
}

/**
 * One AuditLog row per operation, inserted by the facade inside the
 * same tx after the mutation, before COMMIT (D1, design §4 option B).
 * `entityId` is required-but-nullable: updates/deletes know it up
 * front, export passes null, inserts resolve it via the function form
 * of `audit` in WithPlatformOptions. actorType/actorId/ip/userAgent
 * are derived from the context, never from the descriptor.
 */
export interface PlatformAuditDescriptor {
  action: string;
  entity: string;
  entityId: string | null;
  tenantId?: string | null;
  before?: unknown;
  after?: unknown;
}

export interface WithPlatformOptions<T = unknown> {
  /**
   * Audit descriptor, or a resolver receiving the closure result (for
   * insert closures whose entityId comes from RETURNING). Required
   * for operationClass 'write'/'money' — fail-closed (D1): a write
   * that cannot be audited does not run. Forbidden for 'read' (the tx
   * is READ ONLY; audited reads like export use operationClass
   * 'write' with a read closure, design §4).
   */
  audit?:
    | PlatformAuditDescriptor
    | ((result: T) => PlatformAuditDescriptor);
  /** Tx-local overrides; lock must stay below statement. Export gets
   *  a bounded purpose-level statement override here (design §5). */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /**
   * Whole-tx retry bound for 40001/40P01 (default 3 attempts).
   * 'money' never auto-retries unless idempotencyKey is set.
   */
  maxAttempts?: number;
  idempotencyKey?: string;
}

/**
 * Tx facade surface. `query` is parameterized pure SQL ($1
 * placeholders, Rust/SQLx-shareable); `execute` takes a Drizzle `sql`
 * template only, never a raw string. Query-builder methods delegate
 * to the internal Drizzle instance bound to the checked-out client.
 * No `$client`, session, or pool accessor.
 */
export interface PlatformTx {
  readonly __brand: 'PlatformTx';
  readonly purpose: PlatformPurpose;
  readonly operationClass: OperationClass;
  readonly accessMode: 'read-only' | 'read-write';
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<T[]>;
  execute: (query: SQL) => ReturnType<NodePgDatabase['execute']>;
  select: NodePgDatabase['select'];
  insert: NodePgDatabase['insert'];
  update: NodePgDatabase['update'];
  delete: NodePgDatabase['delete'];
  with: NodePgDatabase['with'];
  $with: NodePgDatabase['$with'];
}
