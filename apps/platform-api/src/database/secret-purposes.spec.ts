import {
  mintOperatorContext,
  mintSystemContext,
} from './context';
import type { DatabaseConfig } from './database.config';
import {
  InvalidPlatformContextError,
  PlatformPurposeMismatchError,
} from './database.errors';
import {
  PlatformDatabaseService,
  type PgClientLike,
  type PgPoolLike,
} from './database.service';
import {
  PLATFORM_PURPOSES,
  PLATFORM_PURPOSE_ROLES,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PLATFORM_SECRET_PURPOSES,
  type PlatformPurpose,
} from './database.types';

/**
 * P12-D proof: per-purpose system-job allowlist fail-closed,
 * secret-purpose registration, gated audit actorId override.
 * Existing production minters keep working = every allowlisted
 * (purpose, job) pair mints; anything else throws before checkout.
 */

const OPERATOR = '11111111-1111-4111-8111-111111111111';

describe('PLATFORM_PURPOSE_SYSTEM_JOBS (P12-D)', () => {
  it('covers every purpose exactly (extensible: new purpose needs an entry)', () => {
    expect(Object.keys(PLATFORM_PURPOSE_SYSTEM_JOBS).sort()).toEqual(
      [...PLATFORM_PURPOSES].sort(),
    );
  });

  it('every allowlisted production (purpose, job) pair still mints', () => {
    let pairs = 0;
    for (const purpose of PLATFORM_PURPOSES) {
      for (const job of PLATFORM_PURPOSE_SYSTEM_JOBS[purpose]) {
        const ctx = mintSystemContext({ job, purpose });
        expect(ctx.purpose).toBe(purpose);
        pairs += 1;
      }
    }
    expect(pairs).toBeGreaterThan(100);
  });

  it('fail-closed: unlisted job, cross-purpose job, operator-only purpose', () => {
    // Arbitrary job for a system purpose.
    expect(() =>
      mintSystemContext({ job: 'evil-job', purpose: 'jobs.write' }),
    ).toThrow(PlatformPurposeMismatchError);
    // Job allowlisted elsewhere does not transfer.
    expect(() =>
      mintSystemContext({ job: 'tls-health', purpose: 'billing.money' }),
    ).toThrow(PlatformPurposeMismatchError);
    // Operator-only purpose: no system job at all.
    expect(() =>
      mintSystemContext({ job: 'internal-service', purpose: 'users.write' }),
    ).toThrow(PlatformPurposeMismatchError);
    // Golden stand-in names are not a backdoor.
    expect(() =>
      mintSystemContext({ job: 'p6d-golden', purpose: 'internal.write' }),
    ).toThrow(PlatformPurposeMismatchError);
    // Prefix/composed variants do not sneak past exact match.
    expect(() =>
      mintSystemContext({
        job: 'billing.read:evil',
        purpose: 'billing.read',
      }),
    ).toThrow(PlatformPurposeMismatchError);
  });

  it('secret purposes: only design jobs mint; cross-secret job fails', () => {
    expect(() =>
      mintSystemContext({ job: 'auth-login', purpose: 'auth.session.write' }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(() =>
      mintSystemContext({
        job: 'auth-guard-legacy',
        purpose: 'auth.credential.read',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(() =>
      mintSystemContext({ job: 'invite-accept', purpose: 'users.invite.write' }),
    ).toThrow(PlatformPurposeMismatchError);
    // settings.secret.write: operator + exact settings-migrate job (P12-C lazy re-encryption).
    expect(PLATFORM_PURPOSE_SYSTEM_JOBS['settings.secret.write']).toEqual(['settings-migrate']);
    // Other operator-secret purposes have no system jobs at all.
    for (const purpose of [
      'auth.password.write',
      'auth.mfa.secret.write',
      'users.password.write',
      'users.mfa.write',
      'users.create.write',
      'users.invite.write',
    ] as PlatformPurpose[]) {
      expect(PLATFORM_PURPOSE_SYSTEM_JOBS[purpose]).toEqual([]);
      expect(() =>
        mintSystemContext({ job: 'auth-login', purpose }),
      ).toThrow(PlatformPurposeMismatchError);
    }
  });

  it('secret purpose roles: system-only vs operator sets per design', () => {
    for (const purpose of [
      'auth.identity.read',
      'auth.credential.read',
      'auth.login.write',
      'auth.session.write',
      'users.invite.accept',
      'signup.secret.write',
      'provisioning.secret.read',
      'provisioning.secret.write',
      'domains.secret.read',
    ] as PlatformPurpose[]) {
      expect(PLATFORM_PURPOSE_ROLES[purpose]).toEqual([]);
      expect(() =>
        mintOperatorContext({
          operatorId: OPERATOR,
          role: 'SUPERADMIN',
          purpose,
        }),
      ).toThrow(PlatformPurposeMismatchError);
    }
    // Self-service: every role; admin secret writes: SUPERADMIN only.
    for (const role of ['SUPERADMIN', 'BILLING', 'SUPPORT', 'READONLY'] as const) {
      expect(
        mintOperatorContext({
          operatorId: OPERATOR,
          role,
          purpose: 'auth.password.write',
        }).purpose,
      ).toBe('auth.password.write');
    }
    expect(() =>
      mintOperatorContext({
        operatorId: OPERATOR,
        role: 'SUPPORT',
        purpose: 'users.password.write',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(PLATFORM_SECRET_PURPOSES.size).toBe(19); // +auth.mfa.challenge.read packet27
  });

  it('secret operation classes are strict single-class', () => {
    expect(() =>
      mintSystemContext({
        job: 'auth-login',
        purpose: 'auth.credential.read',
        operationClass: 'write',
      }),
    ).toThrow(PlatformPurposeMismatchError);
    expect(() =>
      mintSystemContext({
        job: 'auth-login',
        purpose: 'auth.login.write',
        operationClass: 'read',
      }),
    ).toThrow(PlatformPurposeMismatchError);
  });
});

describe('gated audit actorId override (P12-D)', () => {
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: 'postgresql://app:x@localhost:5432/ecomate_platform',
    poolMax: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'test',
  };

  function makeService() {
    const queries: { text: string; params?: readonly unknown[] }[] = [];
    const client: PgClientLike = {
      async query(text, params) {
        queries.push({ text, params });
        return { rows: [{ ok: 1 }] };
      },
      release() {},
    };
    const pool: PgPoolLike = {
      async connect() {
        return client;
      },
      async end() {},
    };
    const service = new PlatformDatabaseService({
      config,
      pool,
      retryBaseDelayMs: 0,
      drizzleFactory: () =>
        ({
          execute: () => Promise.resolve({ rows: [] }),
          select: () => ({}),
          insert: () => ({}),
          update: () => ({}),
          delete: () => ({}),
          with: () => ({}),
          $with: () => ({}),
        }) as never,
    });
    return { service, queries };
  }

  it('secret system purpose: actorId override -> PLATFORM attribution', async () => {
    const { service, queries } = makeService();
    await service.withPlatform(
      mintSystemContext({ job: 'auth-login', purpose: 'auth.login.write' }),
      async () => 'ok',
      {
        audit: {
          actorId: OPERATOR,
          action: 'auth.login.failed',
          entity: 'PlatformUser',
          entityId: OPERATOR,
          after: { failedLoginCount: 1 },
        },
      },
    );
    const audit = queries.find((q) => q.text.startsWith('INSERT INTO "AuditLog"'));
    expect(audit?.params?.[1]).toBe('PLATFORM');
    expect(audit?.params?.[2]).toBe(OPERATOR);
  });

  it('secret system purpose without override stays SYSTEM/NULL', async () => {
    const { service, queries } = makeService();
    await service.withPlatform(
      mintSystemContext({ job: 'invite-accept', purpose: 'users.invite.accept' }),
      async () => 'ok',
      {
        audit: {
          action: 'users.invite.accepted',
          entity: 'PlatformUser',
          entityId: OPERATOR,
        },
      },
    );
    const audit = queries.find((q) => q.text.startsWith('INSERT INTO "AuditLog"'));
    expect(audit?.params?.[1]).toBe('SYSTEM');
    expect(audit?.params?.[2]).toBeNull();
  });

  it('override rejected for non-secret system and operator purposes', async () => {
    const { service } = makeService();
    await expect(
      service.withPlatform(
        mintSystemContext({ job: 'tls-health', purpose: 'jobs.write' }),
        async () => 'ok',
        {
          audit: {
            actorId: OPERATOR,
            action: 'jobs.tls',
            entity: 'TenantDomain',
            entityId: null,
          },
        },
      ),
    ).rejects.toThrow(InvalidPlatformContextError);
    await expect(
      service.withPlatform(
        mintOperatorContext({
          operatorId: OPERATOR,
          role: 'SUPERADMIN',
          purpose: 'users.password.write',
        }),
        async () => 'ok',
        {
          audit: {
            actorId: OPERATOR,
            action: 'users.password.reset',
            entity: 'PlatformUser',
            entityId: OPERATOR,
          },
        },
      ),
    ).rejects.toThrow(InvalidPlatformContextError);
    // Non-UUID override rejected even for secret purposes.
    await expect(
      service.withPlatform(
        mintSystemContext({ job: 'auth-login', purpose: 'auth.login.write' }),
        async () => 'ok',
        {
          audit: {
            actorId: 'not-a-uuid',
            action: 'auth.login.failed',
            entity: 'PlatformUser',
            entityId: null,
          },
        },
      ),
    ).rejects.toThrow(InvalidPlatformContextError);
  });
});
