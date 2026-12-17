import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { UsersService } from '../users.service';
import { mapUserProfileRow } from '../users-drizzle.repository';

/**
 * Dual-path read tests (packet15-H, 'users.reads'). Real
 * ClosureFlagsService + shipped registry; fakes only for
 * Prisma/DatabaseService/central-auth. NOT golden proof
 * (DEC-22) — real-DB equivalence (incl. customer notIn NULL
 * semantics) must pass on staging before flag-on.
 * Auth boundary asserted: generated SQL never names a
 * password/MFA/credential column.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const rawRow = {
  id: 'user-1',
  firstName: 'Ayesha',
  lastName: 'Rahman',
  username: 'ayesha',
  email: 'ayesha@example.com',
  phoneNumber: '01700000000',
  status: 'active',
  betterAuthUserId: 'central-1',
  moduleAccess: ['pos'],
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

function makeDatabase(rows: unknown[] = [rawRow]) {
  const query = jest.fn(async (text: string) =>
    text.includes('count(*)') ? [{ count: '1' }] : rows,
  );
  const withTenant = jest.fn(async (_t: string, fn: any) => fn({ query }));
  return { database: { withTenant }, withTenant, query };
}

function flags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = flags({
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'users.reads',
});
const OFF = flags({ DRIZZLE_DATABASE_ENABLED: 'true' });

function makeService(flagSvc: ClosureFlagsService, db?: unknown) {
  const prisma = {
    userProfile: {
      findMany: jest.fn().mockResolvedValue([rawRow]),
      findFirst: jest.fn().mockResolvedValue(rawRow),
      count: jest.fn().mockResolvedValue(1),
    },
    userSettings: {
      findFirst: jest.fn().mockResolvedValue({ id: 'settings-1' }),
      create: jest.fn().mockResolvedValue({ id: 'settings-new' }),
    },
  };
  const centralAuth = {
    resolveTenantIdForOrg: () => TENANT_ID,
    listOrganizationMembersInternal: jest
      .fn()
      .mockResolvedValue([{ userId: 'central-1', role: 'admin' }]),
    getMemberRoleInternal: jest.fn().mockResolvedValue('admin'),
  };
  const service = new UsersService(
    prisma as never,
    centralAuth as never,
    undefined,
    db as never,
    flagSvc,
  );
  return { service, prisma };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('users.reads dual path', () => {
  it('flag off: Prisma serves findAll/findOne/getSettings', async () => {
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService(OFF, database);
    await inTenant(() => service.findAll({}));
    await inTenant(() => service.findOne('user-1'));
    await inTenant(() => service.getSettings('user-1'));
    expect(prisma.userProfile.findMany).toHaveBeenCalled();
    expect(prisma.userProfile.findFirst).toHaveBeenCalled();
    expect(prisma.userSettings.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: Drizzle serves, Prisma untouched, no credential columns', async () => {
    const { database, query } = makeDatabase();
    const { service, prisma } = makeService(ON, database);
    const list = await inTenant(() =>
      service.findAll({ search: 'a%b', role: 'customer', sort: 'email' }),
    );
    expect(list.meta.total).toBe(1);
    expect(list.data[0].id).toBe('user-1');
    expect(list.data[0]).not.toHaveProperty('betterAuthUserId');
    const one = await inTenant(() => service.findOne('user-1'));
    expect(one.email).toBe(rawRow.email);
    expect(prisma.userProfile.findMany).not.toHaveBeenCalled();
    expect(prisma.userProfile.findFirst).not.toHaveBeenCalled();
    const sql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain('FROM "User"');
    expect(sql).toContain('tenant_id = $1');
    expect(sql).not.toMatch(/password|mfa|totp|secret|credential/i);
    // search needle escaped + bound, never interpolated
    expect(sql).not.toContain('a%b');
  });

  it('flag on: getSettings read leg Drizzle, create stays Prisma', async () => {
    const { database } = makeDatabase([]);
    const { service, prisma } = makeService(ON, database);
    const settings = await inTenant(() => service.getSettings('user-1'));
    expect(settings.id).toBe('settings-new');
    expect(prisma.userSettings.findFirst).not.toHaveBeenCalled();
    expect(prisma.userSettings.create).toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma path', async () => {
    const cohort = flags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'users.reads',
      DRIZZLE_CLOSURE_USERS_READS_TENANTS:
        '99999999-8888-4777-a666-555555555555',
    });
    const { database, withTenant } = makeDatabase();
    const { service, prisma } = makeService(cohort, database);
    await inTenant(() => service.findOne('user-1'));
    expect(prisma.userProfile.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws; Drizzle error surfaces', async () => {
    const { service } = makeService(ON, undefined);
    await expect(inTenant(() => service.findOne('user-1'))).rejects.toThrow(
      /not wired into UsersModule/,
    );
    const failing = {
      withTenant: jest.fn(async () => {
        throw new Error('db down');
      }),
    };
    const { service: svc2, prisma } = makeService(ON, failing);
    await expect(inTenant(() => svc2.findOne('user-1'))).rejects.toThrow(
      'db down',
    );
    expect(prisma.userProfile.findFirst).not.toHaveBeenCalled();
  });

  it('mapUserProfileRow preserves shape/nulls', () => {
    expect(
      mapUserProfileRow({ ...rawRow, betterAuthUserId: null }),
    ).toEqual({ ...rawRow, betterAuthUserId: null });
  });
});
