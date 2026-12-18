import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ChannelEntitiesService } from '../channel-entities.service';

/**
 * Dual-path write tests (packet18-D, 'channel-entities.writes').
 * Real flags + injected registry; fakes for Prisma/db. dayClose
 * money closure is PINNED Prisma — asserted below. Golden:
 * packet18d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'channel-entities.reads': { owner: 'd', description: 't', expiry: 't' },
  'channel-entities.writes': { owner: 'd', description: 't', expiry: 't' },
  'channel-entities.day-close': { owner: 'd', description: 't', expiry: 't' },
};
const D = new Date('2026-12-01T10:00:00.000Z');
const entityRow = {
  tenantId: TENANT_ID,
  id: 'ent-1',
  channel: 'PHONE_CALL',
  platform: null,
  name: 'Phone Call',
  username: null,
  link: null,
  phone: '01700000000',
  address: null,
  note: null,
  logoUrl: null,
  icon: null,
  isActive: true,
  sortOrder: 0,
  createdAt: D,
  updatedAt: D,
};
const warehouseRow = {
  tenantId: TENANT_ID,
  id: 'wh-1',
  name: 'Main',
  slug: 'main',
  type: 'showroom',
  address: null,
  city: null,
  country: 'Bangladesh',
  phone: null,
  email: null,
  logoUrl: null,
  hours: null,
  isActive: true,
  createdAt: D,
  updatedAt: D,
};
const terminalRow = {
  tenantId: TENANT_ID,
  id: 'term-1',
  showroomId: 'wh-1',
  name: 'T1',
  device: null,
  printer: null,
  cashDrawer: null,
  barcodeScanner: null,
  cardMachine: null,
  offlineSelling: true,
  shift: null,
  isActive: true,
  lastSeenAt: null,
  offlineQueueCount: 3,
  createdAt: D,
  updatedAt: D,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'channel-entities.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const happy: Handler = (text) =>
  text.includes('"SalesChannelEntity"')
    ? [entityRow]
    : text.includes('"PosTerminal"') && !text.includes('COUNT')
      ? [terminalRow]
      : text.includes('COUNT(*)::int FROM "PosShowroomStaff"')
        ? [{ staff: 0, terminals: 0, sessions: 0 }]
        : text.includes('"PosShowroomStaff" AS s') && text.startsWith('INSERT')
          ? [
              {
                tenantId: TENANT_ID,
                id: 'staff-1',
                showroomId: 'wh-1',
                userId: 'user-1',
                roles: ['POS_CASHIER'],
                createdAt: D,
                updatedAt: D,
              },
            ]
          : text.includes('FROM "User"')
            ? [
                {
                  id: 'user-1',
                  firstName: 'A',
                  lastName: 'B',
                  email: 'a@b.c',
                  betterAuthUserId: null,
                },
              ]
            : [warehouseRow];
function makePrisma() {
  return {
    salesChannelEntity: {
      findFirst: jest.fn().mockResolvedValue(entityRow),
      create: jest.fn().mockResolvedValue(entityRow),
      update: jest.fn().mockResolvedValue(entityRow),
      delete: jest.fn().mockResolvedValue(entityRow),
    },
    warehouse: {
      findFirst: jest.fn().mockResolvedValue(warehouseRow),
      create: jest.fn().mockResolvedValue(warehouseRow),
      update: jest.fn().mockResolvedValue(warehouseRow),
    },
    posShowroomStaff: {
      count: jest.fn().mockResolvedValue(0),
      upsert: jest.fn(),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    posTerminal: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(terminalRow),
      create: jest.fn().mockResolvedValue(terminalRow),
      update: jest.fn().mockResolvedValue(terminalRow),
      delete: jest.fn().mockResolvedValue(terminalRow),
    },
    posSession: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    userProfile: { findFirst: jest.fn().mockResolvedValue({ id: 'user-1' }) },
    systemSetting: { findFirst: jest.fn().mockResolvedValue(null) },
    order: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { total: null } }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    refund: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _count: 0, _sum: { amount: null } }),
    },
  };
}
function makeService(
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
) {
  return new ChannelEntitiesService(
    prisma as never,
    undefined,
    undefined,
    database as never,
    flags,
  );
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('channel-entities.writes closure', () => {
  it('default off: entity/showroom/terminal writes stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() =>
      svc.createEntity({
        channel: 'PHONE_CALL',
        name: 'P',
        phone: '01',
      } as never),
    );
    await inTenant(() => svc.removeEntity('ent-1'));
    await inTenant(() => svc.createTerminal('wh-1', { name: 'T1' } as never));
    expect(prisma.salesChannelEntity.create).toHaveBeenCalledTimes(1);
    expect(prisma.posTerminal.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled createEntity: INSERT AS e tenant $1, platform forced null', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const row: any = await inTenant(() =>
      svc.createEntity({
        channel: 'PHONE_CALL',
        platform: 'x',
        name: 'P',
        phone: '017',
      } as never),
    );
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "SalesChannelEntity" AS e');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params).toContain(null); // platform
    expect(row.id).toBe('ent-1');
    expect(prisma.salesChannelEntity.create).not.toHaveBeenCalled();
  });

  it('enabled updateEntity: guard+merged validation in tx; missing -> NotFound', async () => {
    const { database } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() => svc.updateEntity('ent-1', { phone: '' } as never)),
    ).rejects.toThrow('Phone number is required');
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(
      inTenant(() => svc2.updateEntity('nope', { name: 'x' } as never)),
    ).rejects.toThrow('Channel entity not found');
    await expect(inTenant(() => svc2.removeShowroom('nope'))).rejects.toThrow(
      'Showroom not found',
    );
  });

  it('enabled createShowroom slug loop + convert branch; removeShowroom counts', async () => {
    // slug 'main' clashes once, then free
    let slugChecks = 0;
    const handler: Handler = (text, params) => {
      if (text.includes('w.slug =')) {
        slugChecks++;
        return slugChecks === 1 ? [{ id: 'wh-9' }] : [];
      }
      return happy(text, params);
    };
    const { database, calls } = makeDatabase(handler);
    const svc = makeService(makePrisma(), database, enabled());
    await inTenant(() => svc.createShowroom({ name: 'Main' } as never));
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.params).toContain('main-2');
    expect(insert?.text).toContain('::"WarehouseType"');

    const open = makeDatabase((text, params) =>
      text.includes('COUNT(*)::int FROM "PosShowroomStaff"')
        ? [{ staff: 1, terminals: 0, sessions: 1 }]
        : happy(text, params),
    );
    const svc2 = makeService(makePrisma(), open.database, enabled());
    await expect(inTenant(() => svc2.removeShowroom('wh-1'))).rejects.toThrow(
      'Close open POS sessions',
    );
    const closed = makeDatabase(happy);
    const svc3 = makeService(makePrisma(), closed.database, enabled());
    await expect(inTenant(() => svc3.removeShowroom('wh-1'))).resolves.toEqual({
      message: 'Showroom deleted',
      closed: false,
      name: 'Main',
    });
  });

  it('enabled assignStaff upsert ON CONFLICT; heartbeat queue pass-through', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    const assigned: any = await inTenant(() =>
      svc.assignStaff('wh-1', {
        userId: 'user-1',
        roles: ['POS_CASHIER', 'POS_CASHIER'],
      } as never),
    );
    const upsert = calls.find((c) => c.text.includes('ON CONFLICT'));
    expect(upsert?.text).toContain('ON CONFLICT ("showroomId", "userId")');
    expect(upsert?.params).toContainEqual(['POS_CASHIER']);
    expect(assigned.user.role).toBe('employee');
    const beat: any = await inTenant(() =>
      svc.terminalHeartbeat('wh-1', 'term-1', {} as never),
    );
    const upd = calls.filter((c) => c.text.startsWith('UPDATE')).pop();
    expect(upd?.params).toEqual([TENANT_ID, 'term-1', 3]);
    expect(beat.id).toBe('term-1');
  });

  it('enabled ensureDefaultPhoneEntity fail-soft; inserts only with store_phone', async () => {
    const handler: Handler = (text) =>
      text.includes('e.channel =')
        ? []
        : text.includes('"SystemSetting"')
          ? [{ value: ' 01700000000 ' }]
          : [entityRow];
    const { database, calls } = makeDatabase(handler);
    const svc = makeService(makePrisma(), database, enabled());
    await inTenant(() => svc.ensureDefaultPhoneEntity());
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(true);
    const boom = makeDatabase(() => {
      throw new Error('db down');
    });
    const svc2 = makeService(makePrisma(), boom.database, enabled());
    await expect(
      inTenant(() => svc2.ensureDefaultPhoneEntity()),
    ).resolves.toBeUndefined();
  });

  it('23505 race -> P2002 raw; dayClose stays Prisma when writes on but day-close flag off (packet28)', async () => {
    const race = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('x'), { code: '23505' });
      return happy(text);
    });
    const svc = makeService(makePrisma(), race.database, enabled());
    await expect(
      inTenant(() =>
        svc.createEntity({
          channel: 'PHONE_CALL',
          name: 'P',
          phone: '01',
        } as never),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });

    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc2 = makeService(prisma, database, enabled());
    const result = await inTenant(() => svc2.dayClose('wh-1', {} as never));
    expect(result.closedSessions).toBe(0);
    expect(prisma.warehouse.findFirst).toHaveBeenCalled(); // mustShowroom
    expect(withTenant).not.toHaveBeenCalled();
  });
});
