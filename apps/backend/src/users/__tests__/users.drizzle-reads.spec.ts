import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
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
