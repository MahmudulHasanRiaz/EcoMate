import { createHash } from 'crypto';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AuthService } from '../auth.service';
import {
  AuthVerifyEmailTokenPresenceDrizzleRepository,
  selectAuthVerifyEmailTokenPresence,
} from '../auth-verify-email-token-presence-drizzle.repository';

/**
 * Packet59-C unit: 'auth.verify-email-token-presence'
 * selection + SQL shape + service parity. Flag OFF /
 * context-less = Prisma (selector null, exact pre-packet
 * verifyEmail findFirst leg); enabled-but-unwired throws
 * on the probe leg only; stored token hash never a
 * projection, presence boolean in SQL only (hash is the
 * $2 predicate); probe converts while the Prisma profile
 * update, central mirror and token-consume legs stay
 * unchanged, a missing/used/expired token still throws
 * the same BadRequest before any of them. Real-DB
 * equivalence + isolation + sentinel is the packet59c
 * golden.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const SENTINEL = 'SENTINEL-59C-TOKEN-HASH';
const REGISTRY = {
  'auth.verify-email-token-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};

function makeFlags(closures: string[]) {
  return new ClosureFlagsService({
    env: (closures.length
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: closures.join(','),
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = () => makeFlags(['auth.verify-email-token-presence']);
const OFF = () => makeFlags([]);

/** Fake withTenant: each query shifts the next queued row set. */
function makeRepo(queue: unknown[][] = []) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const options: unknown[] = [];
  const tenants: string[] = [];
  const database = {
    withTenant: async (
      tenantId: string,
      fn: (tx: {
        query: (sql: string, params?: unknown[]) => Promise<unknown[]>;
      }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      tenants.push(tenantId);
      options.push(opts);
      return fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          return queue.length > 0 ? queue.shift()! : [];
        },
      });
    },
  };
  return {
    repo: new AuthVerifyEmailTokenPresenceDrizzleRepository(
      database as never,
    ),
    database,
    calls,
    options,
    tenants,
  };
}

/** Every token-column mention must be predicate/presence-only. */
function expectSecretNeverProjected(sql: string) {
  expect(sql).toContain('AS "hasToken"');
  expect(sql).not.toContain('AS "token"');
  const stripped = sql
    .replace(
      /\(v\.token IS NOT NULL AND v\.token <> ''\) AS "hasToken"/,
      'AS "hasToken"',
    )
    .replace('v.token = $2', 'v.<predicate> = $2');
  expect(stripped).not.toContain('token');
}

const hashed = (raw: string) =>
  createHash('sha256')
    .update(raw + (process.env['JWT_SECRET'] || ''))
    .digest('hex');

describe('packet59-C verify-email-token-presence selector', () => {
  it('flag OFF = Prisma (null), even in tenant context', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAuthVerifyEmailTokenPresence(repo, OFF())).toBeNull();
      expect(selectAuthVerifyEmailTokenPresence(repo, undefined)).toBeNull();
    });
  });

  it('context-less stays Prisma even with flag ON', () => {
    const { repo } = makeRepo();
    expect(selectAuthVerifyEmailTokenPresence(repo, ON())).toBeNull();
  });

  it('flag ON + context selects; enabled-but-unwired throws', () => {
    const { repo } = makeRepo();
    runWithTenant({ tenantId: TENANT, slug: 't' }, () => {
      expect(selectAuthVerifyEmailTokenPresence(repo, ON())).toEqual({
        repository: repo,
        tenantId: TENANT,
      });
      expect(() => selectAuthVerifyEmailTokenPresence(undefined, ON())).toThrow(
        /verify-email-token-presence.*not wired/,
      );
    });
  });
});

describe('packet59-C verify-email-token-presence SQL shape', () => {
  it('one read-only tx, tenant_id=$1, id+email+presence only', async () => {
    const now = new Date('2026-12-18T00:00:00.000Z');
    const { repo, calls, options, tenants } = makeRepo([
      [{ id: 'vt-1', email: 'test@example.com', hasToken: true }],
    ]);
    const row = await repo.findLiveVerificationToken(TENANT, SENTINEL, now);
    expect(row).toEqual({
      id: 'vt-1',
      email: 'test@example.com',
      hasToken: true,
    });
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expect(tenants).toEqual([TENANT]);
    expect(options).toEqual([
      { accessMode: 'read-only', operationClass: 'read' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('SELECT v.id, v.email,');
    expect(calls[0].sql).toContain('FROM "VerificationToken" v');
    expect(calls[0].sql).toContain('WHERE v.tenant_id = $1 AND v.token = $2');
    expect(calls[0].sql).toContain(`v.type = 'EMAIL_VERIFICATION'`);
    expect(calls[0].sql).toContain('v."usedAt" IS NULL');
    expect(calls[0].sql).toContain('v."expiresAt" > $3');
    expect(calls[0].params).toEqual([TENANT, SENTINEL, now]);
    expectSecretNeverProjected(calls[0].sql);
  });

  it('missing/used/expired token = null', async () => {
    const { repo } = makeRepo([[]]);
    await expect(
      repo.findLiveVerificationToken(TENANT, SENTINEL, new Date()),
    ).resolves.toBeNull();
  });
});

describe('packet59-C service parity', () => {
  function service(prisma: unknown, database: unknown, flags: unknown) {
    return new AuthService(
      prisma as never,
      { sendVerificationEmail: async () => undefined } as never,
      { updateCentralUser: jest.fn(async () => undefined) } as never,
      database as never,
      flags as never,
    );
  }
  const inTenant = <T>(fn: () => Promise<T>) =>
    runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

  it('flag OFF verifyEmail = exact Prisma legs', async () => {
    const findFirst = jest.fn(async () => ({
      id: 'vt-1',
      email: 'test@example.com',
      token: SENTINEL,
    }));
    const profileUpdate = jest.fn(async () => ({
      id: 'user-1',
      betterAuthUserId: null,
    }));
    const tokenUpdate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo();
    const svc = service(
      {
        verificationToken: { findFirst, update: tokenUpdate },
        userProfile: { update: profileUpdate },
      },
      database,
      OFF(),
    );
    const out = await inTenant(() => svc.verifyEmail('123456'));
    expect(findFirst).toHaveBeenCalledWith({
      select: { id: true, email: true },
      where: {
        token: hashed('123456'),
        type: 'EMAIL_VERIFICATION',
        usedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
    });
    expect(profileUpdate).toHaveBeenCalledWith({
      where: { tenantId_email: { tenantId: TENANT, email: 'test@example.com' } },
      data: { emailVerified: true },
    });
    expect(tokenUpdate).toHaveBeenCalledWith({
      where: { id: 'vt-1' },
      data: { usedAt: expect.any(Date) },
    });
    expect(out).toEqual({ message: 'Email verified successfully' });
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
    expect(calls).toHaveLength(0);
  });

  it('flag ON verifyEmail: probe SQL, Prisma token read untouched, write legs unchanged', async () => {
    const findFirst = jest.fn(async () => {
      throw new Error('Prisma token read must not run on probe path');
    });
    const profileUpdate = jest.fn(async () => ({
      id: 'user-1',
      betterAuthUserId: null,
    }));
    const tokenUpdate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([
      [{ id: 'vt-1', email: 'test@example.com', hasToken: true }],
    ]);
    const svc = service(
      {
        verificationToken: { findFirst, update: tokenUpdate },
        userProfile: { update: profileUpdate },
      },
      database,
      ON(),
    );
    const out = await inTenant(() => svc.verifyEmail('123456'));
    expect(findFirst).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].params?.[0]).toBe(TENANT);
    expect(calls[0].params?.[1]).toBe(hashed('123456'));
    expect(calls[0].params?.[2]).toBeInstanceOf(Date);
    expectSecretNeverProjected(calls[0].sql);
    expect(profileUpdate).toHaveBeenCalledWith({
      where: { tenantId_email: { tenantId: TENANT, email: 'test@example.com' } },
      data: { emailVerified: true },
    });
    expect(tokenUpdate).toHaveBeenCalledWith({
      where: { id: 'vt-1' },
      data: { usedAt: expect.any(Date) },
    });
    expect(out).toEqual({ message: 'Email verified successfully' });
  });

  it('flag ON missing token = same BadRequest before profile/consume legs', async () => {
    const profileUpdate = jest.fn(async () => ({}));
    const tokenUpdate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo([[]]);
    const svc = service(
      {
        verificationToken: {
          findFirst: jest.fn(async () => {
            throw new Error('Prisma token read must not run on probe path');
          }),
          update: tokenUpdate,
        },
        userProfile: { update: profileUpdate },
      },
      database,
      ON(),
    );
    await expect(inTenant(() => svc.verifyEmail('000000'))).rejects.toThrow(
      'Invalid or expired verification token',
    );
    expect(calls).toHaveLength(1);
    expect(profileUpdate).not.toHaveBeenCalled();
    expect(tokenUpdate).not.toHaveBeenCalled();
  });

  it('flag OFF missing token = same BadRequest, probe never consulted', async () => {
    const profileUpdate = jest.fn(async () => ({}));
    const tokenUpdate = jest.fn(async () => ({}));
    const { database, calls } = makeRepo();
    const svc = service(
      {
        verificationToken: {
          findFirst: jest.fn(async () => null),
          update: tokenUpdate,
        },
        userProfile: { update: profileUpdate },
      },
      database,
      OFF(),
    );
    await expect(inTenant(() => svc.verifyEmail('000000'))).rejects.toThrow(
      'Invalid or expired verification token',
    );
    expect(calls).toHaveLength(0);
    expect(profileUpdate).not.toHaveBeenCalled();
    expect(tokenUpdate).not.toHaveBeenCalled();
  });

  it('context-less flag ON stays Prisma (exact pre-packet leg)', async () => {
    const findFirst = jest.fn(async () => null);
    const { database, calls } = makeRepo();
    const svc = service(
      {
        verificationToken: { findFirst, update: jest.fn(async () => ({})) },
        userProfile: { update: jest.fn(async () => ({})) },
      },
      database,
      ON(),
    );
    await expect(svc.verifyEmail('000000')).rejects.toThrow(
      'Invalid or expired verification token',
    );
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });
});
