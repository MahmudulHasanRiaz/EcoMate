import { BadRequestException } from '@nestjs/common';
import type { PlatformTx } from '../database';
import {
  listPendingInvites,
  listPlatformUsers,
  listRefreshTokenRows,
  platformUserById,
  platformUserExists,
} from './users.drizzle';
import { UsersService } from './users.service';

// The 'users.read' purpose is registered by the coordinator with
// the closure registry (P3 integration); until then the real minter
// rejects it, so wiring tests stub the mint + DI tokens only. The
// SQL functions under test import no runtime database code.
jest.mock('../database', () => ({
  ClosureFlagsService: class {},
  PlatformDatabaseService: class {},
  InjectClosureFlags: () => () => undefined,
  InjectPlatformDatabase: () => () => undefined,
  mintOperatorContext: (input: unknown) => input,
}));

/**
 * Fake-tx spec for the users.reads closure (P3-A): captures SQL +
 * params and pins the secret-column ban (passwordHash / mfa* /
 * tokenHash never selected), filter semantics (role/status
 * equality, ILIKE escaping), wall-time invite cutoff, and Date
 * mapping. Real-DB shape proof is the golden script's job.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_USER: Record<string, unknown> = {
  id: 'user-1',
  email: 'a@test.com',
  name: 'A',
  role: 'SUPERADMIN',
  status: 'ACTIVE',
  avatarKey: null,
  lastLoginAt: '2026-12-17 10:00:00.000',
  createdAt: '2026-12-01 09:00:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
};

const SECRET_COLUMNS =
  /passwordHash|mfaSecret|mfaPendingSecret|mfaRecoveryCodes|tokenHash/;

describe('listPlatformUsers', () => {
  it('binds role/status/search, escapes ILIKE, data+count one tx, no secrets', async () => {
    const { tx, calls } = fakeTx([[RAW_USER], [{ total: '3' }]]);
    const result = await listPlatformUsers(tx, {
      page: 2,
      limit: 20,
      role: 'BILLING',
      status: 'ACTIVE',
      search: 'a%b_c\\d',
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain('role::text = $1');
    expect(calls[0].text).toContain('status::text = $2');
    expect(calls[0].text).toContain("email ILIKE $3 ESCAPE '\\'");
    expect(calls[0].text).toContain('ORDER BY "createdAt" DESC, id DESC');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(calls[0].params).toEqual([
      'BILLING',
      'ACTIVE',
      '%a\\%b\\_c\\\\d%',
      20,
      20,
    ]);
    // Count reuses the filter params, without limit/offset.
    expect(calls[1].params).toEqual(['BILLING', 'ACTIVE', '%a\\%b\\_c\\\\d%']);
    expect(result.total).toBe(3);
    expect(result.data[0].lastLoginAt?.toISOString()).toBe(
      '2026-12-17T10:00:00.000Z',
    );
    expect(Object.keys(result.data[0])).toEqual([
      'id',
      'email',
      'name',
      'role',
      'status',
      'avatarKey',
      'lastLoginAt',
      'createdAt',
      'updatedAt',
    ]);
  });

  it('no filters = no WHERE', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listPlatformUsers(tx, { page: 1, limit: 20 });
    expect(calls[0].text).not.toContain('WHERE');
    expect(calls[0].params).toEqual([20, 0]);
    expect(calls[1].params).toEqual([]);
  });
});

describe('platformUserById / platformUserExists', () => {
  it('detail selects the safe shape; missing = null', async () => {
    const { tx, calls } = fakeTx([[RAW_USER], []]);
    await expect(platformUserById(tx, 'user-1')).resolves.toMatchObject({
      id: 'user-1',
    });
    await expect(platformUserById(tx, 'nope')).resolves.toBeNull();
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(calls[0].params).toEqual(['user-1']);
  });

  it('exists selects id alone', async () => {
    const { tx, calls } = fakeTx([[{ id: 'user-1' }], []]);
    await expect(platformUserExists(tx, 'user-1')).resolves.toBe(true);
    await expect(platformUserExists(tx, 'nope')).resolves.toBe(false);
    expect(calls[0].text).toBe(
      'SELECT id FROM "PlatformUser" WHERE id = $1',
    );
  });
});

describe('listPendingInvites / listRefreshTokenRows', () => {
  it('invites bind a wall-time cutoff and never select tokenHash', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'inv-1',
          email: 'n@test.com',
          name: 'N',
          role: 'SUPPORT',
          expiresAt: '2026-12-20 12:00:00.000',
          createdAt: '2026-12-17 12:00:00.000',
        },
      ],
    ]);
    const rows = await listPendingInvites(
      tx,
      new Date('2026-12-17T12:00:00.000Z'),
    );
    expect(calls[0].params).toEqual(['2026-12-17T12:00:00.000']);
    expect(calls[0].text).toContain('"usedAt" IS NULL');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(rows[0].expiresAt.toISOString()).toBe('2026-12-20T12:00:00.000Z');
  });

  it('session token rows never select tokenHash, newest first', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          familyId: 'fam-1',
          userAgent: 'UA',
          ipAddress: '1.2.3.4',
          lastUsedAt: null,
          expiresAt: '2027-01-17 12:00:00.000',
          revokedAt: null,
          createdAt: '2026-12-17 12:00:00.000',
        },
      ],
    ]);
    const rows = await listRefreshTokenRows(tx, 'user-1');
    expect(calls[0].text).toContain('ORDER BY "createdAt" DESC, id DESC');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(rows[0].lastUsedAt).toBeNull();
    expect(rows[0].expiresAt).toBeInstanceOf(Date);
  });
});

describe('UsersService dual-path wiring', () => {
  const actor = { id: 'admin-1', role: 'SUPERADMIN' };

  function makeService(enabled: boolean) {
    const prisma: any = {
      platformUser: {
        findMany: jest.fn().mockResolvedValue([{ id: 'prisma-user' }]),
        count: jest.fn().mockResolvedValue(1),
      },
      $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
    };
    const { tx, calls } = fakeTx([[RAW_USER], [{ total: '1' }]]);
    const platformDb: any = {
      withPlatform: jest.fn(async (_ctx: unknown, fn: any) => fn(tx)),
    };
    const flags: any = { isEnabled: jest.fn().mockReturnValue(enabled) };
    const service = new UsersService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      platformDb,
      flags,
    );
    return { service, prisma, platformDb, calls };
  }

  it('flag ON: list runs on SQL, Prisma untouched', async () => {
    const { service, prisma, platformDb } = makeService(true);
    const result = await service.list({ role: 'SUPERADMIN' }, actor);
    expect(result.data[0].id).toBe('user-1');
    expect(platformDb.withPlatform).toHaveBeenCalledTimes(1);
    expect(prisma.platformUser.findMany).not.toHaveBeenCalled();
  });

  // list() takes raw @Query() strings (no DTO @IsEnum), so an
  // invalid enum filter is validated against the allowlists
  // before path selection (billing.service pattern) — a 400 on
  // both paths, never a Prisma/PG 500. Neither backend is hit.
  it('flag ON + invalid enum filter: BadRequest, neither path consulted', async () => {
    const { service, prisma, platformDb } = makeService(true);
    await expect(service.list({ role: 'bogus' }, actor)).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.list({ role: 'bogus' }, actor)).rejects.toThrow(
      'Unknown user role',
    );
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    expect(prisma.platformUser.findMany).not.toHaveBeenCalled();
  });

  it('flag OFF + invalid enum filter: same BadRequest (flag-independent)', async () => {
    const { service, prisma, platformDb } = makeService(false);
    await expect(service.list({ status: 'bogus' }, actor)).rejects.toThrow(
      'Unknown user status',
    );
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    expect(prisma.platformUser.findMany).not.toHaveBeenCalled();
  });

  it('flag OFF: Prisma path byte-identical', async () => {
    const { service, prisma, platformDb } = makeService(false);
    const result = await service.list({}, actor);
    expect(result.data[0].id).toBe('prisma-user');
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
  });
});
