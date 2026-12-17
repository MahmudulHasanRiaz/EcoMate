// Packet 36 batch D unit proof (no DB): org-limits + internal
// create/update whole-op dispatch. OFF = exact Prisma delegate
// args/sequences the handlers/org-limits issued before; ON without
// AuthDrizzleDb throws, never silent Prisma. SQL legs are proven
// in auth-drizzle-golden.test.ts (embedded PG, both TZ).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countUserOrganizationsOp,
  provisionOrganizationOp,
  type OrgOpsPrisma,
} from '../src/database/org-ops.js';
import {
  createInternalUser,
  updateInternalUser,
  type InternalOpsPrisma,
} from '../src/database/internal-ops.js';

const ON_ORG = {
  AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
  AUTH_DRIZZLE_CLOSURE_AUTH_ORG_LIMITS: 'true',
};
const ON_WRITES = {
  AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
  AUTH_DRIZZLE_CLOSURE_AUTH_INTERNAL_WRITES: 'true',
};

test('org-limits OFF: count + provision-create exact Prisma sequence', async () => {
  const calls: unknown[] = [];
  const prisma = {
    user: {
      findUnique: async (a: unknown) => {
        calls.push(['user.findUnique', a]);
        return { id: 'u1' };
      },
    },
    organization: {
      findUnique: async (a: unknown) => {
        calls.push(['organization.findUnique', a]);
        return null;
      },
      create: async (a: { data: Record<string, unknown> }) => {
        calls.push(['organization.create', a]);
        return { id: a.data.id, name: a.data.name, slug: a.data.slug };
      },
    },
    member: {
      count: async (a: unknown) => {
        calls.push(['member.count', a]);
        return 1;
      },
      findFirst: async (a: unknown) => {
        calls.push(['member.findFirst', a]);
        return null;
      },
      create: async (a: unknown) => {
        calls.push(['member.create', a]);
        return {};
      },
      update: async (a: unknown) => {
        calls.push(['member.update', a]);
        return {};
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push(['$transaction']);
      return fn(prisma);
    },
  } as unknown as OrgOpsPrisma;
  const deps = { prisma, authDb: null, env: {} };
  assert.equal(await countUserOrganizationsOp(deps, 'u1'), 1);
  let limitCalls = 0;
  const org = await provisionOrganizationOp(
    deps,
    { userId: 'u1', name: 'Org', slug: 'org', organizationId: 'org1' },
    async () => {
      limitCalls += 1;
      return 5;
    },
    () => new Error('limit'),
  );
  assert.deepEqual(org, { id: 'org1', name: 'Org', slug: 'org' });
  assert.equal(limitCalls, 1);
  assert.deepEqual(
    calls.map((c) => (c as unknown[])[0]),
    [
      'member.count',
      'user.findUnique',
      'organization.findUnique',
      'organization.findUnique',
      'member.count',
      '$transaction',
      'organization.create',
      'member.create',
    ],
  );
  assert.deepEqual(calls[1], ['user.findUnique', { where: { id: 'u1' } }]);
  assert.deepEqual(calls[2], [
    'organization.findUnique',
    { where: { id: 'org1' } },
  ]);
  assert.deepEqual(calls[3], [
    'organization.findUnique',
    { where: { slug: 'org' } },
  ]);
});

test('org-limits OFF: repair path never consults limit; slug conflict 409-code', async () => {
  const existing = { id: 'org1', name: 'Org', slug: 'org' };
  const prisma = {
    user: { findUnique: async () => ({ id: 'u1' }) },
    organization: {
      findUnique: async (a: { where: Record<string, string> }) =>
        a.where.id === 'org1' || a.where.slug === 'org' ? existing : null,
      create: async () => existing,
    },
    member: {
      count: async () => 99,
      findFirst: async () => ({ id: 'm1', role: 'owner' }),
      create: async () => ({}),
      update: async () => ({}),
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  } as unknown as OrgOpsPrisma;
  let limitCalls = 0;
  const org = await provisionOrganizationOp(
    { prisma, authDb: null, env: {} },
    { userId: 'u1', name: 'Org', slug: 'org', organizationId: 'org1' },
    async () => {
      limitCalls += 1;
      return 1;
    },
    () => new Error('limit'),
  );
  assert.deepEqual(org, existing);
  assert.equal(limitCalls, 0, 'OFF repair must not resolve limit');
  await assert.rejects(
    provisionOrganizationOp(
      { prisma, authDb: null, env: {} },
      { userId: 'u1', name: 'Other', slug: 'org' },
      async () => 5,
      () => new Error('limit'),
    ),
    (err: Error & { code?: string }) =>
      err.code === 'ORGANIZATION_ALREADY_EXISTS',
  );
});

test('org-limits ON without AuthDrizzleDb throws, never silent Prisma', async () => {
  const prisma = {} as OrgOpsPrisma;
  await assert.rejects(
    countUserOrganizationsOp({ prisma, authDb: null, env: ON_ORG }, 'u1'),
    /refusing silent Prisma fallback/,
  );
});

function fakeInternalPrisma(calls: unknown[]): InternalOpsPrisma {
  const userRow = {
    id: 'u1',
    name: 'Old',
    email: 'old@example.com',
    emailVerified: true,
    role: 'user',
    platformRole: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
  const rec =
    (name: string, result: unknown) =>
    async (args: unknown): Promise<unknown> => {
      calls.push([name, args]);
      return result;
    };
  const prisma = {
    user: {
      findUnique: rec('user.findUnique', userRow),
      findMany: rec('user.findMany', []),
      create: async (a: { data: Record<string, unknown> }) => {
        calls.push(['user.create', a]);
        return { ...userRow, ...a.data };
      },
      update: rec('user.update', userRow),
      delete: rec('user.delete', {}),
    },
    session: {
      findMany: rec('session.findMany', []),
      findFirst: rec('session.findFirst', null),
      delete: rec('session.delete', {}),
      deleteMany: rec('session.deleteMany', { count: 0 }),
    },
    member: {
      count: rec('member.count', 1),
      findFirst: rec('member.findFirst', null),
      findMany: rec('member.findMany', []),
      create: rec('member.create', {}),
      update: rec('member.update', {}),
      deleteMany: rec('member.deleteMany', { count: 1 }),
    },
    account: {
      findFirst: rec('account.findFirst', null),
      create: rec('account.create', {}),
      update: rec('account.update', {}),
    },
    organization: {
      findUnique: rec('organization.findUnique', { id: 'org1' }),
    },
    twoFactor: { deleteMany: rec('twoFactor.deleteMany', { count: 0 }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push(['$transaction']);
      return fn(prisma);
    },
  };
  return prisma as unknown as InternalOpsPrisma;
}

test('internal create OFF: exact Prisma sequence, hash inside tx', async () => {
  const calls: unknown[] = [];
  const order: string[] = [];
  const result = await createInternalUser(
    { prisma: fakeInternalPrisma(calls), authDb: null, env: {} },
    {
      name: 'New',
      email: 'new@example.com',
      emailVerified: true,
      password: 'secret123',
      organizationId: 'org1',
      orgRole: 'cashier',
      membershipLimit: 100,
      hashPassword: async () => {
        order.push('hash');
        return 'hashed';
      },
    },
  );
  assert.equal(result.kind, 'created');
  assert.deepEqual(
    calls.map((c) => (c as unknown[])[0]),
    [
      'organization.findUnique',
      'member.count',
      '$transaction',
      'user.create',
      'account.create',
      'member.create',
    ],
  );
  assert.deepEqual(calls[0], [
    'organization.findUnique',
    { where: { id: 'org1' }, select: { id: true } },
  ]);
  assert.deepEqual(order, ['hash']);
  const accountCreate = calls[4] as [string, { data: Record<string, unknown> }];
  assert.equal(accountCreate[1].data.providerId, 'credential');
  assert.equal(accountCreate[1].data.password, 'hashed');
});

test('internal update OFF: exact Prisma sequence incl. member create', async () => {
  const calls: unknown[] = [];
  const result = await updateInternalUser(
    { prisma: fakeInternalPrisma(calls), authDb: null, env: {} },
    {
      userId: 'u1',
      name: 'Renamed',
      password: 'secret123',
      organizationId: 'org1',
      orgRole: 'admin',
      membershipLimit: 100,
      hashPassword: async () => 'hashed2',
    },
  );
  assert.equal(result.kind, 'updated');
  assert.deepEqual(
    calls.map((c) => (c as unknown[])[0]),
    [
      'user.findUnique',
      'organization.findUnique',
      '$transaction',
      'user.update',
      'account.findFirst',
      'account.create',
      'member.findFirst',
      'member.count',
      'member.create',
    ],
  );
  assert.deepEqual(calls[3], [
    'user.update',
    { where: { id: 'u1' }, data: { name: 'Renamed' } },
  ]);
});

test('internal create/update ON without AuthDrizzleDb throws', async () => {
  const deps = {
    prisma: fakeInternalPrisma([]),
    authDb: null,
    env: ON_WRITES,
  };
  await assert.rejects(
    createInternalUser(deps, {
      name: 'N',
      email: 'n@example.com',
      emailVerified: true,
      membershipLimit: 100,
      hashPassword: async () => 'h',
    }),
    /refusing silent Prisma fallback/,
  );
  await assert.rejects(
    updateInternalUser(deps, {
      userId: 'u1',
      membershipLimit: 100,
      hashPassword: async () => 'h',
    }),
    /refusing silent Prisma fallback/,
  );
});
