// Packet 34 batch E unit proof (no DB): auth.direct-reads dispatch.
// OFF = exact Prisma delegate args; ON without AuthDrizzleDb throws;
// garbled flag fails to Prisma; ILIKE escape is equals, not pattern.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  escapeIlikeEquals,
  findMember,
  findMemberId,
  findOrganizationById,
  findOrganizationSlugById,
  findOwnerMember,
  findUserByEmail,
  findUserByEmailInsensitive,
  findUserById,
  findUserIdByEmailInsensitive,
  findUserIdByPhone,
  type DirectReadsPrisma,
} from '../src/database/direct-reads.js';
import { readAuthDrizzleFlags } from '../src/database/flags.js';

function fakePrisma(calls: unknown[]): DirectReadsPrisma {
  const rec =
    (name: string) =>
    async (args: unknown): Promise<null> => {
      calls.push([name, args]);
      return null;
    };
  return {
    user: {
      findUnique: rec('user.findUnique'),
      findFirst: rec('user.findFirst'),
    },
    organization: { findUnique: rec('organization.findUnique') },
    member: { findFirst: rec('member.findFirst') },
  } as unknown as DirectReadsPrisma;
}

test('OFF: exact Prisma delegate args for all 10 read shapes', async () => {
  const calls: unknown[] = [];
  const deps = { prisma: fakePrisma(calls), authDb: null, env: {} };
  await findUserById(deps, 'u1');
  await findUserByEmail(deps, 'a@example.test');
  await findUserByEmailInsensitive(deps, 'A@Example.Test');
  await findUserIdByEmailInsensitive(deps, 'A@Example.Test');
  await findUserIdByPhone(deps, '+8801700000000');
  await findOrganizationById(deps, 'o1');
  await findOrganizationSlugById(deps, 'o1');
  await findMember(deps, { organizationId: 'o1', userId: 'u1', role: 'owner' });
  await findOwnerMember(deps, 'o1');
  await findMemberId(deps, { userId: 'u1', organizationId: 'o1' });
  assert.deepEqual(calls, [
    ['user.findUnique', { where: { id: 'u1' } }],
    ['user.findUnique', { where: { email: 'a@example.test' } }],
    [
      'user.findFirst',
      { where: { email: { equals: 'A@Example.Test', mode: 'insensitive' } } },
    ],
    [
      'user.findFirst',
      {
        where: { email: { equals: 'A@Example.Test', mode: 'insensitive' } },
        select: { id: true },
      },
    ],
    [
      'user.findFirst',
      { where: { phoneNumber: '+8801700000000' }, select: { id: true } },
    ],
    ['organization.findUnique', { where: { id: 'o1' } }],
    [
      'organization.findUnique',
      { where: { id: 'o1' }, select: { slug: true } },
    ],
    [
      'member.findFirst',
      { where: { organizationId: 'o1', userId: 'u1', role: 'owner' } },
    ],
    [
      'member.findFirst',
      {
        where: { organizationId: 'o1', role: 'owner' },
        orderBy: { createdAt: 'asc' },
      },
    ],
    [
      'member.findFirst',
      {
        where: { userId: 'u1', organizationId: 'o1' },
        select: { id: true },
      },
    ],
  ]);
});

test('garbled/master-off flag fails to Prisma', async () => {
  const calls: unknown[] = [];
  await findUserById(
    {
      prisma: fakePrisma(calls),
      authDb: null,
      env: { AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS: 'yes' },
    },
    'u1',
  );
  await findUserById(
    {
      prisma: fakePrisma(calls),
      authDb: null,
      env: { AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS: 'true' },
    },
    'u1',
  );
  assert.equal(calls.length, 2);
});

test('ON without AuthDrizzleDb throws, never silent Prisma', async () => {
  const calls: unknown[] = [];
  await assert.rejects(
    () =>
      findUserById(
        {
          prisma: fakePrisma(calls),
          authDb: null,
          env: {
            AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
            AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS: 'true',
          },
        },
        'u1',
      ),
    /auth\.direct-reads flag is ON/,
  );
  assert.equal(calls.length, 0);
});

test('flag reads via closure list and env key', () => {
  const byList = readAuthDrizzleFlags({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURES: 'auth.direct-reads',
  });
  assert.equal(byList.closures['auth.direct-reads'], true);
  assert.equal(byList.closures['auth.adapter'], false);
  const byKey = readAuthDrizzleFlags({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS: 'true',
  });
  assert.equal(byKey.closures['auth.direct-reads'], true);
});

test('ILIKE escape: % _ and backslash are literal', () => {
  assert.equal(escapeIlikeEquals('a%b_c\\d@example.test'), 'a\\%b\\_c\\\\d@example.test');
  assert.equal(escapeIlikeEquals('plain@example.test'), 'plain@example.test');
});
