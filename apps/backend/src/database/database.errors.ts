/**
 * Typed errors for the Drizzle database facade (PLAN-v3 §3).
 * Every context misuse fails closed with one of these before any query runs.
 */

export class DatabaseDisabledError extends Error {
  constructor() {
    super(
      'Drizzle database facade is disabled (DRIZZLE_DATABASE_ENABLED is not "true")',
    );
    this.name = 'DatabaseDisabledError';
  }
}

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super(
      'TENANT_DATABASE_URL (or DATABASE_URL) is required for the Drizzle database facade',
    );
    this.name = 'DatabaseNotConfiguredError';
  }
}

/** Missing, non-UUID, nil, or banned fallback tenant id (PLAN-v3 §3.2). */
export class InvalidTenantIdError extends Error {
  constructor(tenantId: unknown) {
    super(
      `withTenant requires a valid tenant UUID, got ${JSON.stringify(tenantId)}`,
    );
    this.name = 'InvalidTenantIdError';
  }
}

/** A tx facade used after COMMIT/ROLLBACK/error (PLAN-v3 §3.4 generation poison). */
export class StaleTxError extends Error {
  constructor() {
    super(
      'Transaction handle used after its transaction ended; tx handles must not escape withTenant/withPlatform/withSystemLookup',
    );
    this.name = 'StaleTxError';
  }
}

/** Nested context of a different kind, or a different tenant (PLAN-v3 §3.3). */
export class NestedContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NestedContextError';
  }
}

/** Read-write work attempted inside a read-only transaction (PLAN-v3 §3.3). */
export class ContextModeUpgradeError extends Error {
  constructor() {
    super(
      'Cannot run read-write work inside a read-only transaction; open a new top-level context',
    );
    this.name = 'ContextModeUpgradeError';
  }
}

export class InvalidPlatformContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPlatformContextError';
  }
}

/** withPlatform called without an audit sink: fail closed (PLAN-v3 §3.11). */
export class PlatformAuditNotConfiguredError extends Error {
  constructor() {
    super(
      'withPlatform requires a platform audit sink; refusing to run unaudited cross-tenant work',
    );
    this.name = 'PlatformAuditNotConfiguredError';
  }
}

export class PlatformAuditError extends Error {
  constructor(phase: 'intent' | 'completion', cause: unknown) {
    super(
      `Platform audit ${phase} write failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'PlatformAuditError';
    this.cause = cause;
  }
}

/** Impersonation expired or beyond the 30-minute ceiling (DEC-10, PLAN-v3 §3.11). */
export class ImpersonationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImpersonationError';
  }
}

/** Money actions are completely banned while impersonating (DEC-10). */
export class ImpersonationMoneyBanError extends Error {
  constructor() {
    super('Money actions (payment/refund class) are banned while impersonating');
    this.name = 'ImpersonationMoneyBanError';
  }
}

export class InvalidLookupPurposeError extends Error {
  constructor(purpose: unknown) {
    super(
      `withSystemLookup requires an allowlisted purpose, got ${JSON.stringify(purpose)}`,
    );
    this.name = 'InvalidLookupPurposeError';
  }
}
