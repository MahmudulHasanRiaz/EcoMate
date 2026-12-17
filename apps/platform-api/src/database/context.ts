import {
  InvalidPlatformContextError,
  PlatformPurposeMismatchError,
} from './database.errors';
import {
  PLATFORM_PUBLIC_CAPTURE_PURPOSES,
  PLATFORM_PURPOSES,
  PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS,
  PLATFORM_PURPOSE_ROLES,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PLATFORM_ROLES,
  type OperationClass,
  type PlatformContext,
  type PlatformIdentity,
  type PlatformPublicCapturePurpose,
  type PlatformPublicCaptureSource,
  type PlatformPurpose,
  type PlatformRole,
} from './database.types';

/**
 * Context minters (PLATFORM-INFRA-DESIGN §2/§3). The ONLY way to obtain
 * a PlatformContext: from guard-authenticated operator identity, the
 * public-capture controller path, or a job's re-validated payload.
 * Never from request body/query/header.
 *
 * Every minted instance is registered in a module-private WeakSet and
 * frozen; PlatformDatabaseService rejects anything not registered, so
 * a fabricated `{ operatorId }` object literal fails before checkout
 * even if it is cast past the brand.
 */

const minted = new WeakSet<PlatformContext>();

// Operator ids are PlatformUser UUIDs; anything else is rejected
// before checkout. Existence is FK-proven by the audit row on writes.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export interface MintOperatorContextInput {
  /** Guard-authenticated PlatformUser.id (request.platformUser). */
  operatorId: string;
  role: PlatformRole;
  purpose: PlatformPurpose;
  operationClass?: OperationClass;
  tenantIds?: readonly string[];
  ip?: string;
  userAgent?: string;
}

export interface MintPublicCaptureContextInput {
  /** Capture surface; defaults to 'public-leads' (the original
   *  fixed behaviour) when neither source nor purpose is given. */
  source?: PlatformPublicCaptureSource;
  /** Must match the source's one purpose; derived from source when
   *  omitted, and source derived from it when only purpose given. */
  purpose?: PlatformPublicCapturePurpose;
  operationClass?: OperationClass;
  ip?: string;
  userAgent?: string;
}

export interface MintSystemContextInput {
  /** Job/webhook name, e.g. 'retention-sweep'. Recorded, never empty. */
  job: string;
  purpose: PlatformPurpose;
  operationClass?: OperationClass;
  tenantIds?: readonly string[];
  /** Audit attribution only (Packet36-C): ip/userAgent ride the
   * minted ctx into the facade AuditLog insert, exactly as the
   * operator/public-capture minters already carry them. They are
   * never identity — job + purpose allowlist still gate the mint. */
  ip?: string;
  userAgent?: string;
}

function mint(
  identity: PlatformIdentity,
  purpose: PlatformPurpose,
  operationClass: OperationClass,
  extra: { tenantIds?: readonly string[]; ip?: string; userAgent?: string },
): PlatformContext {
  const ctx: PlatformContext = Object.freeze({
    __brand: 'PlatformContext' as const,
    identity: Object.freeze(identity),
    purpose,
    operationClass,
    tenantIds: extra.tenantIds
      ? Object.freeze([...extra.tenantIds])
      : undefined,
    ip: extra.ip,
    userAgent: extra.userAgent,
  });
  assertValidPlatformContext(ctx);
  minted.add(ctx);
  return ctx;
}

/**
 * Operator context. Validates UUID shape, role membership, and the
 * purpose->roles table: a role/purpose mismatch (e.g. SUPPORT +
 * leads.export, any operator + leads.public-capture) throws
 * PlatformPurposeMismatchError at mint time, before any checkout.
 */
export function mintOperatorContext(
  input: MintOperatorContextInput,
): PlatformContext {
  if (!input || typeof input.operatorId !== 'string') {
    throw new InvalidPlatformContextError(
      'mintOperatorContext requires an operatorId from authenticated identity',
    );
  }
  return mint(
    { kind: 'operator', operatorId: input.operatorId, role: input.role },
    input.purpose,
    input.operationClass ??
      PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS[input.purpose],
    input,
  );
}

/**
 * Public-capture context (design §3): one purpose per capture
 * surface (`leads.public-capture` / `signup.public-capture`), no
 * operatorId. Defaults to the original leads surface, operationClass
 * 'write'. Only the matching public controller path may call this;
 * the repository surface it reaches stays narrow per purpose. Abuse
 * controls (rate limit, Turnstile) stay outside the tx, unchanged.
 * A source/purpose mismatch throws at mint time (fail-closed).
 */
export function mintPublicCaptureContext(
  input: MintPublicCaptureContextInput = {},
): PlatformContext {
  const source =
    input.source ??
    (input.purpose === 'signup.public-capture'
      ? 'public-signup'
      : 'public-leads');
  const purpose = input.purpose ?? PLATFORM_PUBLIC_CAPTURE_PURPOSES[source];
  return mint(
    { kind: 'public-capture', source },
    purpose,
    input.operationClass ??
      PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS[purpose],
    input,
  );
}

/**
 * System context for jobs/webhooks with a re-validated payload.
 * Cannot mint either public-capture purpose (that identity class is
 * public-controller-only) — each pre-auth surface gets its own
 * purpose, never a generic public/system write. P12-D: the job
 * name must be allowlisted verbatim for the purpose in
 * PLATFORM_PURPOSE_SYSTEM_JOBS (fail-closed at mint time).
 */
export function mintSystemContext(
  input: MintSystemContextInput,
): PlatformContext {
  if (!input || typeof input.job !== 'string' || !input.job.trim()) {
    throw new InvalidPlatformContextError(
      'mintSystemContext requires a non-empty job name',
    );
  }
  return mint(
    { kind: 'system', job: input.job },
    input.purpose,
    input.operationClass ??
      PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS[input.purpose],
    input,
  );
}

/** True only for instances produced by the minters above. */
export function isMintedPlatformContext(
  ctx: unknown,
): ctx is PlatformContext {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    minted.has(ctx as PlatformContext)
  );
}

/**
 * Full context validation, run at mint time and again by the service
 * before checkout (defence in depth). Throws typed errors only.
 */
export function assertValidPlatformContext(
  ctx: PlatformContext,
): asserts ctx is PlatformContext {
  if (!ctx || typeof ctx !== 'object') {
    throw new InvalidPlatformContextError(
      'withPlatform requires a minted PlatformContext (see context.ts)',
    );
  }
  if (!PLATFORM_PURPOSES.includes(ctx.purpose)) {
    throw new InvalidPlatformContextError(
      `Unknown platform purpose ${JSON.stringify(ctx.purpose)}; ` +
        'purposes are an allowlisted enum (PLATFORM_PURPOSES)',
    );
  }
  assertOperationClass(ctx.purpose, ctx.operationClass);
  for (const tenantId of ctx.tenantIds ?? []) {
    if (!UUID_RE.test(tenantId) || tenantId.toLowerCase() === NIL_UUID) {
      throw new InvalidPlatformContextError(
        `tenantIds must be valid UUIDs, got ${JSON.stringify(tenantId)}`,
      );
    }
  }

  const identity = ctx.identity;
  if (!identity || typeof identity !== 'object') {
    throw new InvalidPlatformContextError('PlatformContext has no identity');
  }
  switch (identity.kind) {
    case 'operator': {
      if (
        typeof identity.operatorId !== 'string' ||
        !UUID_RE.test(identity.operatorId) ||
        identity.operatorId.toLowerCase() === NIL_UUID
      ) {
        throw new InvalidPlatformContextError(
          'operatorId must be a valid PlatformUser UUID, got ' +
            JSON.stringify(identity.operatorId),
        );
      }
      if (!PLATFORM_ROLES.includes(identity.role)) {
        throw new InvalidPlatformContextError(
          `Unknown platform role ${JSON.stringify(identity.role)}`,
        );
      }
      const allowed = PLATFORM_PURPOSE_ROLES[ctx.purpose];
      if (!allowed.includes(identity.role)) {
        throw new PlatformPurposeMismatchError(
          `Role ${identity.role} may not mint purpose "${ctx.purpose}" ` +
            `(allowed: ${allowed.length ? allowed.join(', ') : 'no operator roles'})`,
        );
      }
      return;
    }
    case 'public-capture': {
      const expected = PLATFORM_PUBLIC_CAPTURE_PURPOSES[identity.source];
      if (!expected || ctx.purpose !== expected) {
        throw new PlatformPurposeMismatchError(
          `public-capture source ${JSON.stringify(identity.source)} ` +
            `may only mint ${JSON.stringify(expected)}, ` +
            `got "${ctx.purpose}"`,
        );
      }
      return;
    }
    case 'system': {
      if (typeof identity.job !== 'string' || !identity.job.trim()) {
        throw new InvalidPlatformContextError(
          'system identity requires a non-empty job name',
        );
      }
      if (
        (Object.values(PLATFORM_PUBLIC_CAPTURE_PURPOSES) as string[]).includes(
          ctx.purpose,
        )
      ) {
        throw new PlatformPurposeMismatchError(
          `system identity may not mint "${ctx.purpose}"; that ` +
            'purpose is public-controller-only (mintPublicCaptureContext)',
        );
      }
      // P12-D fail-closed per-purpose system-job allowlist: exact
      // job name only, no wildcards. An unlisted job (incl. a job
      // allowlisted for a different purpose, and any job for an
      // operator-only purpose) throws before checkout.
      const allowedJobs = PLATFORM_PURPOSE_SYSTEM_JOBS[ctx.purpose];
      if (!allowedJobs.includes(identity.job)) {
        throw new PlatformPurposeMismatchError(
          `System job ${JSON.stringify(identity.job)} may not mint ` +
            `purpose "${ctx.purpose}" (allowed: ` +
            `${allowedJobs.length ? allowedJobs.join(', ') : 'no system jobs'})`,
        );
      }
      return;
    }
    default:
      throw new InvalidPlatformContextError(
        `Unknown platform identity kind ${JSON.stringify(
          (identity as { kind?: unknown }).kind,
        )}`,
      );
  }
}

function assertOperationClass(
  purpose: PlatformPurpose,
  operationClass: OperationClass,
): void {
  const allowed: Record<PlatformPurpose, readonly OperationClass[]> = {
    'leads.read': ['read'],
    'leads.write': ['write', 'money'],
    // 'read' = plain read-only export rows; 'write' = audited export
    // (AuditLog row in the same read-write tx, design §4).
    'leads.export': ['read', 'write'],
    'leads.public-capture': ['write'],
    'tenants.read': ['read'],
    'plans.read': ['read'],
    'billing.read': ['read'],
    'blog.read': ['read'],
    'landing-content.read': ['read'],
    'case-studies.read': ['read'],
    'client-reviews.read': ['read'],
    'domains.read': ['read'],
    'features.read': ['read'],
    'pricing.read': ['read'],
    'users.read': ['read'],
    'audit.read': ['read'],
    'search.read': ['read'],
    'media.read': ['read'],
    'usage.read': ['read'],
    'metrics.read': ['read'],
    'retention.read': ['read'],
    'plan-change-requests.read': ['read'],
    'external-stores.read': ['read'],
    'internal.read': ['read'],
    'ad-dispatch.read': ['read'],
    'settings.read': ['read'],
    'config.read': ['read'],
    'email-balance.read': ['read'],
    'sms-balance.read': ['read'],
    'blog.write': ['write'],
    'case-studies.write': ['write'],
    'client-reviews.write': ['write'],
    'landing.write': ['write'],
    'media.write': ['write'],
    'external-stores.write': ['write'],
    'domains.write': ['write'],
    'features.write': ['write'],
    'settings.write': ['write'],
    'config.write': ['write'],
    'plans.write': ['write'],
    'plan-change-requests.write': ['write'],
    'billing.write': ['write'],
    'tenants.write': ['write'],
    'pricing.write': ['write'],
    'pricing-config.write': ['write'],
    'usage.write': ['write'],
    'users.write': ['write'],
    'auth.write': ['write'],
    'jobs.write': ['write'],
    'internal.write': ['write'],
    'ad-dispatch.write': ['write'],
    'billing.money': ['money'],
    'pricing.money': ['money'],
    'pricing-config.money': ['money'],
    'usage.balances': ['money'],
    'email-balance.money': ['money'],
    'sms-balance.money': ['money', 'read'],
    'tenants.provisioning.write': ['read', 'write'],
    'plan-change-requests.money': ['money'],
    'signup.write': ['read', 'write'],
    'provisioning.write': ['read', 'write'],
    'jobs.read': ['read'],
    'tenants.money': ['money'],
    // Public signup reads run read-only; 'write' stays allowed for
    // the capture surface's own audited writes (leads precedent is
    // write-only because its closure only inserts).
    'signup.public-capture': ['read', 'write'],
    'auth.read': ['read'],
    'tenants.lifecycle.write': ['write'],
    'plans.public-read': ['read'],
    // 'read' = plain rows; 'write' = audited export (leads.export).
    'audit.export': ['read', 'write'],
    // P12-D secret purposes: strict single class each — a secret
    // read never opens a read-write tx, a secret write never runs
    // as an unaudited read.
    'auth.identity.read': ['read'],
    'auth.credential.read': ['read'],
    'auth.login.write': ['write'],
    'auth.session.write': ['read', 'write'],
    'auth.password.write': ['read', 'write'],
    'auth.mfa.secret.write': ['read', 'write'],
    'users.password.write': ['read', 'write'],
    'users.mfa.write': ['read', 'write'],
    'users.create.write': ['read', 'write'],
    'users.invite.write': ['read', 'write'],
    'users.invite.accept': ['read', 'write'],
    'signup.secret.write': ['read', 'write'],
    'provisioning.secret.read': ['read'],
    'provisioning.secret.write': ['write'],
    'settings.secret.read': ['read'],
    'settings.secret.write': ['read', 'write'],
    'domains.secret.read': ['read'],
    'domains.secret.write': ['read', 'write'],
    'console-inbox.write': ['write'],
    'auth.mfa.challenge.read': ['read'],
    'tenants.public-read': ['read'],
    'audit.write': ['write'],
  };
  if (!allowed[purpose].includes(operationClass)) {
    throw new PlatformPurposeMismatchError(
      `Purpose "${purpose}" does not allow operationClass ` +
        `"${operationClass}" (allowed: ${allowed[purpose].join(', ')})`,
    );
  }
}
