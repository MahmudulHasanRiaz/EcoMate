// Packet 35 batch D unit proof (no DB): internal-ops dispatch.
// Reads ride auth.direct-reads; writes are guarded behind the
// proposed auth.internal-writes closure — unregistered, so they
// stay Prisma even if its env names are set. OFF = exact Prisma
// delegate args/sequences the handlers issued before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTH_INTERNAL_WRITES_CLOSURE,
  deleteInternalUser,
  findAccountId,
  findMembershipRole,
  findUserIdById,
  listMemberships,
  listUserSessions,
  resetUserMfa,
  revokeAllUserSessions,
  revokeUserSession,
  searchInternalUsers,
  syncUserRole,
  type InternalOpsPrisma,
} from '../src/database/internal-ops.js';
import { AUTH_DRIZZLE_CLOSURES } from '../src/database/flags.js';

function fakePrisma(calls: unknown[]): InternalOpsPrisma {
  const rec =
    (name: string, result: unknown) =>
    async (args: unknown): Promise<unknown> => {
      calls.push([name, args]);
      return result;
    };
  return {
    user: {
      findUnique: rec('user.findUnique', { id: 'u1' }),
      findMany: rec('user.findMany', []),
      update: rec('user.update', {}),
      delete: rec('user.delete', {}),
    },
    session: {
      findMany: rec('session.findMany', []),
      findFirst: rec('session.findFirst', { id: 's1' }),
      delete: rec('session.delete', {}),
      deleteMany: rec('session.deleteMany', { count: 3 }),
    },
    member: {
      findFirst: rec('member.findFirst', { role: 'cashier' }),
      findMany: rec('member.findMany', []),
    },
    account: { findFirst: rec('account.findFirst', { accountId: 'fb-1' }) },
    twoFactor: { deleteMany: rec('twoFactor.deleteMany', { count: 1 }) },
  } as unknown as InternalOpsPrisma;
}

test('OFF: exact Prisma args for internal reads', async () => {
  const calls: unknown[] = [];
  const deps = { prisma: fakePrisma(calls), authDb: null, env: {} };
  await findUserIdById(deps, 'u1');
  await searchInternalUsers(deps, 'q', 20);
  await listUserSessions(deps, 'u1');
  await findMembershipRole(deps, 'o1', 'u1');
  await listMemberships(deps, 'o1');
  await findAccountId(deps, 'u1', 'facebook');
  assert.deepEqual(calls, [
    ['user.findUnique', { where: { id: 'u1' }, select: { id: true } }],
    [
      'user.findMany',
      {
        where: {
          OR: [
            { email: { contains: 'q', mode: 'insensitive' } },
            { name: { contains: 'q', mode: 'insensitive' } },
          ],
        },
        select: { id: true, name: true, email: true },
        orderBy: { email: 'asc' },
        take: 20,
      },
    ],
    [
      'session.findMany',
      {
        where: { userId: 'u1' },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          userAgent: true,
          ipAddress: true,
          createdAt: true,
          updatedAt: true,
          expiresAt: true,
        },
      },
    ],
    [
      'member.findFirst',
      { where: { organizationId: 'o1', userId: 'u1' }, select: { role: true } },
    ],
    [
      'member.findMany',
      {
        where: { organizationId: 'o1' },
        select: { userId: true, role: true },
        orderBy: { createdAt: 'asc' },
      },
    ],
    [
      'account.findFirst',
      {
        where: { userId: 'u1', providerId: 'facebook' },
        select: { accountId: true },
      },
    ],
  ]);
});

test('registered write closure OFF: exact Prisma sequences', async () => {
  assert.equal(
    (AUTH_DRIZZLE_CLOSURES as readonly string[]).includes(
      AUTH_INTERNAL_WRITES_CLOSURE,
    ),
    true,
    'auth.internal-writes registered at packet35 integration',
  );
  const calls: unknown[] = [];
  const deps = {
    prisma: fakePrisma(calls),
    authDb: null,
    env: {},
  };
  assert.equal(await syncUserRole(deps, 'u1', 'SUPPORT', 'operator'), true);
  assert.equal(await deleteInternalUser(deps, 'u1'), true);
  assert.equal(await resetUserMfa(deps, 'u1'), true);
  assert.equal(await revokeAllUserSessions(deps, 'u1'), 3);
  assert.equal(await revokeUserSession(deps, 'u1', 's1'), 'ok');
  assert.deepEqual(calls, [
    ['user.findUnique', { where: { id: 'u1' } }],
    [
      'user.update',
      { where: { id: 'u1' }, data: { platformRole: 'SUPPORT', role: 'operator' } },
    ],
    ['user.findUnique', { where: { id: 'u1' }, select: { id: true } }],
    ['user.delete', { where: { id: 'u1' } }],
    ['user.findUnique', { where: { id: 'u1' }, select: { id: true } }],
    ['twoFactor.deleteMany', { where: { userId: 'u1' } }],
    ['user.update', { where: { id: 'u1' }, data: { twoFactorEnabled: false } }],
    ['user.findUnique', { where: { id: 'u1' }, select: { id: true } }],
    ['session.deleteMany', { where: { userId: 'u1' } }],
    ['user.findUnique', { where: { id: 'u1' }, select: { id: true } }],
    [
      'session.findFirst',
      { where: { id: 's1', userId: 'u1' }, select: { id: true } },
    ],
    ['session.delete', { where: { id: 's1' } }],
  ]);
});

test('reads ON without AuthDrizzleDb throws, never silent Prisma', async () => {
  const calls: unknown[] = [];
  await assert.rejects(
    () =>
      searchInternalUsers(
        {
          prisma: fakePrisma(calls),
          authDb: null,
          env: {
            AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
            AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS: 'true',
          },
        },
        'q',
        20,
      ),
    /auth\.direct-reads flag is ON/,
  );
  assert.equal(calls.length, 0);
});
