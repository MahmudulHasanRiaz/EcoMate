import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { BlockedEntriesService } from '../blocked-entries.service';
import { mapBlockedIpRow } from '../blocked-entries-drizzle.repository';

/**
 * Dual-path CRUD tests (packet9 batch D, 'blocked-entries.crud').
 * Selection goes through the real ClosureFlagsService built from env
 * objects with a test registry containing the closure (the shipped
 * registry entry lands in the packet9 integration packet). Fakes
 * only for Prisma/DatabaseService: these prove flag selection,
 * SQL/parameter shape and row mapping — NOT golden/equivalence
 * proof against a real DB (DEC-22), which must pass on staging
 * before the flag is turned on anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const ipRow = {
  tenantId: TENANT_ID,
  id: 'ip-1',
  ip: '1.2.3.4',
  blockType: 'order',
  reason: 'spam',
  blockedAt: new Date('2026-12-01T10:00:00.000Z'),
  blockedBy: 'admin',
  isActive: true,
  whitelisted: false,
  autoBlocked: false,
  expiresAt: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

const phoneRow = {
  tenantId: TENANT_ID,
  id: 'ph-1',
  phone: '+8801712345678',
  reason: null,
  blockedAt: new Date('2026-12-01T10:00:00.000Z'),
  blockedBy: 'admin',
  isActive: true,
  whitelisted: false,
  autoBlocked: false,
  expiresAt: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
};

const REGISTRY = {
  'blocked-entries.crud': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'blocked-entries.crud',
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];

/** Fake DatabaseService: records withTenant/query, serves handler rows. */
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}

function makePrisma() {
  return {
    blockedIp: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    blockedPhone: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    order: { count: jest.fn().mockResolvedValue(0) },
    isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
  };
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

describe('mapBlockedIpRow', () => {
  it('returns Prisma shape: key order and Date objects', () => {
    const mapped = mapBlockedIpRow({
      ...ipRow,
      blockedAt: '2026-12-01T10:00:00.000Z',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(Object.keys(mapped)).toEqual(Object.keys(ipRow));
    expect(mapped).toEqual(ipRow);
    expect(mapped.expiresAt).toBeNull();
  });
});

describe('BlockedEntriesService closure selection', () => {
  it('default off: create stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    prisma.blockedIp.upsert.mockResolvedValue(ipRow);
    const { database, withTenant } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      database as never,
      makeFlags({}),
    );
    const result = await inTenant(() =>
      service.create({ type: 'ip', value: '1.2.3.4', blockedBy: 'admin' }),
    );
    expect(result).toEqual(ipRow);
    expect(prisma.blockedIp.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off: closure listed but still Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'blocked-entries.crud' }),
    );
    await inTenant(() => service.findFullBlockedIp('1.2.3.4'));
    expect(prisma.blockedIp.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [ipRow]);
    const flags = makeFlags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'blocked-entries.crud',
      DRIZZLE_CLOSURE_BLOCKED_ENTRIES_CRUD_TENANTS: OTHER_TENANT_ID,
    });
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      database as never,
      flags,
    );
    await inTenant(() => service.findFullBlockedIp('1.2.3.4'));
    expect(prisma.blockedIp.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    await inTenant(() => service.findFullBlockedIp('1.2.3.4'), OTHER_TENANT_ID);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled but DatabaseService unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      undefined,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.findFullBlockedIp('1.2.3.4')),
    ).rejects.toThrow(/blocked-entries\.crud.*DatabaseService is not wired/);
    expect(prisma.blockedIp.findFirst).not.toHaveBeenCalled();
  });

  it('flags unwired: Prisma even with a database present', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      database as never,
      undefined,
    );
    await service.findFullBlockedIp('1.2.3.4');
    expect(prisma.blockedIp.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('BlockedEntriesService Drizzle CRUD legs', () => {
  it('create ip: one upsert on (tenant_id, ip), tenant bound first', async () => {
    const prisma = makePrisma();
    const { database, withTenant, calls } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      prisma as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.create({
        type: 'ip',
        value: '1.2.3.4',
        reason: 'spam',
        blockedBy: 'admin',
      }),
    );
    expect(result).toEqual(ipRow);
    expect(prisma.blockedIp.upsert).not.toHaveBeenCalled();
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, ip)');
    expect(calls[0].text).toContain('CASE WHEN b."isActive"');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[0].params?.slice(2)).toEqual([
      '1.2.3.4',
      'order',
      'spam',
      'admin',
      true,
      true,
    ]);
  });

  it('create ip with omitted reason/blockedBy: has-flags false', async () => {
    const { database, calls } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    await inTenant(() => service.create({ type: 'ip', value: '1.2.3.4' }));
    expect(calls[0].params?.slice(4)).toEqual([null, null, false, false]);
  });

  it('create phone: normalises and upserts on (tenant_id, phone)', async () => {
    const { database, calls } = makeDatabase(() => [phoneRow]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.create({ type: 'phone', value: '01712345678' }),
    );
    expect(result).toEqual(phoneRow);
    expect(calls[0].text).toContain('ON CONFLICT (tenant_id, phone)');
    expect(calls[0].text).toContain('"autoBlocked" = false');
    expect(calls[0].params?.[2]).toBe('+8801712345678');
  });

  it('create invalid type: BadRequest before any query', async () => {
    const { database, calls } = makeDatabase(() => [ipRow]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.create({ type: 'mac' as never, value: 'x' })),
    ).rejects.toThrow("Invalid block type: mac. Must be 'ip' or 'phone'");
    expect(calls).toHaveLength(0);
  });

  it('createAutoBlock whitelisted: 0 rows -> null', async () => {
    const { database, calls } = makeDatabase(() => []);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.createAutoBlock('ip', '1.2.3.4', 'full', 60),
    );
    expect(result).toBeNull();
    expect(calls[0].text).toContain('WHERE NOT b.whitelisted');
    expect(calls[0].params?.[3]).toBe('full');
  });

  it('unblock missing row: exact NotFound message', async () => {
    const { database } = makeDatabase(() => []);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.unblock('phone', 'ph-9')),
    ).rejects.toThrow('Blocked phone ph-9 not found');
  });

  it('toggleWhitelist flips atomically with NOT whitelisted', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'ip-1' }]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    await inTenant(() => service.toggleWhitelist('ip', 'ip-1'));
    expect(calls[0].text).toContain('whitelisted = NOT whitelisted');
    expect(calls[0].params).toEqual([TENANT_ID, 'ip-1']);
  });

  it('findAll type=ip queries only BlockedIp; search filter shared', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.includes('"BlockedIp"') ? [ipRow] : [phoneRow],
    );
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const all = await inTenant(() => service.findAll('ip'));
    expect(calls).toHaveLength(1);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ entryType: 'ip', value: '1.2.3.4' });
    const searched = await inTenant(() => service.findAll('all', '0171'));
    expect(searched).toHaveLength(1);
    expect(searched[0]).toMatchObject({ entryType: 'phone' });
  });

  it('findBlockedPhone: junk number returns null without querying', async () => {
    const { database, calls } = makeDatabase(() => [phoneRow]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    await expect(
      inTenant(() => service.findBlockedPhone('not-a-phone')),
    ).resolves.toBeNull();
    expect(calls).toHaveLength(0);
    const hit = await inTenant(() => service.findBlockedPhone('01712345678'));
    expect(hit).toEqual(phoneRow);
    expect(calls[0].text).toContain('b.whitelisted = false');
    expect(calls[0].params?.[1]).toBe('+8801712345678');
  });

  it('listBlockedPhones pages through the SQL leg', async () => {
    const pages = [
      [{ phone: '01712345678' }, { phone: '+8801712345678' }],
      [{ phone: '01812345678' }],
    ];
    let call = 0;
    const { database, calls } = makeDatabase(() => pages[call++] ?? []);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => service.listBlockedPhones(2));
    expect(result).toEqual(['+8801712345678', '+8801812345678']);
    expect(calls[0].text).toContain('"autoBlocked" = false');
    expect(calls[0].text).toContain('ORDER BY b.phone ASC');
  });

  it('countPhoneOrders joins CustomerProfile and returns int count', async () => {
    const { database, calls } = makeDatabase(() => [{ count: 7 }]);
    const service = new BlockedEntriesService(
      makePrisma() as never,
      undefined,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() =>
      service.countPhoneOrders('01712345678', 60),
    );
    expect(result).toBe(7);
    expect(calls[0].text).toContain('LEFT JOIN "CustomerProfile"');
    expect(calls[0].text).toContain("o.kind = 'SALE'");
    expect(calls[0].params?.[2]).toBe('+8801712345678');
  });
});
