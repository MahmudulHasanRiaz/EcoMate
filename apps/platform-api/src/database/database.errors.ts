/**
 * Typed errors for the platform Drizzle facade (PLATFORM-INFRA-DESIGN
 * §1-§4). Every context misuse fails closed with one of these before
 * any query runs. Names mirror the backend facade where the concept is
 * shared, so a later shared-package extraction stays mechanical (D4).
 */

export class DatabaseDisabledError extends Error {
  constructor() {
    super(
      'Platform Drizzle database facade is disabled ' +
        '(PLATFORM_DRIZZLE_DATABASE_ENABLED is not "true")',
    );
    this.name = 'DatabaseDisabledError';
  }
}

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super(
      'PLATFORM_APP_DATABASE_URL (or PLATFORM_DATABASE_URL) is required ' +
        'for the platform Drizzle database facade',
    );
    this.name = 'DatabaseNotConfiguredError';
  }
}

/**
 * Context was not minted by context.ts, or its identity / purpose /
 * operationClass combination is invalid (design §2/§3). Thrown before
 * any pool checkout.
 */
export class InvalidPlatformContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPlatformContextError';
  }
}

/**
 * Identity kind or operator role does not match the purpose's
 * purpose->roles table (design §2/§3, D8): e.g. a public-capture
 * identity reaching an operator purpose, an operator minting
 * `leads.public-capture`, or SUPPORT minting `leads.export`.
 */
export class PlatformPurposeMismatchError extends InvalidPlatformContextError {
  constructor(message: string) {
    super(message);
    this.name = 'PlatformPurposeMismatchError';
  }
}

/** A tx facade used after COMMIT/ROLLBACK/error (generation poison). */
export class StaleTxError extends Error {
  constructor() {
    super(
      'Transaction handle used after its transaction ended; tx handles ' +
        'must not escape withPlatform',
    );
    this.name = 'StaleTxError';
  }
}

/** withPlatform nested inside withPlatform: hard-throw (design §1). */
export class NestedContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NestedContextError';
  }
}

/**
 * In-tx AuditLog insert failed (D1, design §4 option B). The whole
 * transaction — mutation included — is rolled back: fail-closed, the
 * operation does not succeed unaudited.
 */
export class PlatformAuditError extends Error {
  constructor(cause: unknown) {
    super(
      'In-transaction AuditLog insert failed; rolling back the whole ' +
        `operation (fail-closed, D1): ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
    );
    this.name = 'PlatformAuditError';
    this.cause = cause;
  }
}

/**
 * COMMIT outcome unknown (connection lost mid-commit). The client is
 * destroyed, never returned to the pool, and the operation is never
 * auto-retried: reconcile by idempotency/audit lookup instead.
 */
export class CommitUnknownError extends Error {
  constructor(cause: unknown) {
    super(
      'COMMIT outcome unknown; reconcile before retrying: ' +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'CommitUnknownError';
    this.cause = cause;
  }
}
