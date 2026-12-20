import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SessionsService } from '../sessions.service';

/**
 * Packet23-C 'pos.session-open' / 'pos.session-close' money
 * closures (flag OFF; coordinator registers keys + env).
 * Golden embedded-PG proof:
 * courier-settlement/__tests__/packet23c-pos-courier-money.golden.spec.ts
 * POS sale create / transfer / quick-create stay Prisma-pinned
 * (stock + exactly-once + identity).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'pos.reads': { owner: 't', description: 't', expiry: 't' },
  'pos.session-open': { owner: 't', description: 't', expiry: 't' },
  'pos.session-close': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (key: string) =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key });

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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const warehouseRow = {
  tenantId: TENANT_ID, id: 'wh-1', name: 'Showroom', slug: 'showroom',
  type: 'showroom', address: null, city: null, country: 'Bangladesh',
  phone: null, email: null, logoUrl: null, hours: null, isActive: true,
  createdAt: new Date(), updatedAt: new Date(),
};
const sessionRow = {
  tenantId: TENANT_ID, id: 'sess-1', showroomId: 'wh-1', cashierId: 'u1',
  openingBalance: '1000.00', closingBalance: null, expectedBalance: null,
  status: 'open', terminalId: null, openedAt: new Date(), closedAt: null,
  notes: null, createdAt: new Date(), updatedAt: new Date(),
};

describe('packet23-C pos session money closures', () => {
  it('default off: open + close stay Prisma, db untouched', async () => {
    const prisma = {
      posSession: {
        findFirst: jest.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            ...sessionRow, openingBalance: 1000, orders: [{ total: 250 }],
          }),
        create: jest.fn().mockResolvedValue({ ...sessionRow, showroom: warehouseRow }),
        update: jest.fn().mockResolvedValue({ ...sessionRow, status: 'closed' }),
      },
      warehouse: { findFirst: jest.fn().mockResolvedValue(warehouseRow) },
    };
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new SessionsService(
      prisma as never, database as never, makeFlags({}),
    );
    await inTenant(async () => {
      await svc.open({ showroomId: 'wh-1', openingBalance: 1000 }, 'u1');
      await svc.close('sess-1', { closingBalance: 1250 }, 'u1');
    });
    expect(prisma.posSession.create).toHaveBeenCalled();
    expect(prisma.posSession.update).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('session-open on: advisory lock + guards + exact opening in one money tx', async () => {
    const prisma = { posSession: { findFirst: jest.fn(), create: jest.fn() } };
    const { database, calls, options } = makeDatabase((text) => {
      if (text.includes('pg_advisory_xact_lock')) return [{}];
      if (text.includes('FROM "PosSession"')) return [];
      if (text.includes('FROM "Warehouse"')) return [warehouseRow];
      if (text.includes('INSERT INTO "PosSession"')) return [sessionRow];
      return [];
    });
    const svc = new SessionsService(
      prisma as never, database as never, enabled('pos.session-open'),
    );
    const out = await inTenant(() =>
      svc.open({ showroomId: 'wh-1', openingBalance: 1000.005 }, 'u1'),
    );
    expect(out.showroom.id).toBe('wh-1');
    expect(String(out.openingBalance)).toBe('1000');
    const insert = calls.find((c) => c.text.includes('INSERT INTO "PosSession"'));
    // Exact HALF_UP rounding-once: 1000.005 -> 1000.01.
    expect(insert?.params?.[3]).toBe('1000.01');
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'money' },
    ]);
    expect(prisma.posSession.create).not.toHaveBeenCalled();
  });

  it('session-open on: active session rejects before insert', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('pg_advisory_xact_lock')) return [{}];
      if (text.includes('FROM "PosSession"')) return [{ id: 'sess-0' }];
      return [];
    });
    const svc = new SessionsService(
      {} as never, database as never, enabled('pos.session-open'),
    );
    await expect(
      inTenant(() => svc.open({ showroomId: 'wh-1', openingBalance: 0 }, 'u1')),
    ).rejects.toThrow('Active session already exists for this showroom');
    expect(calls.some((c) => c.text.includes('INSERT'))).toBe(false);
  });

  it('session-close on: FOR UPDATE lock + exact expected from PAID sum', async () => {
    const closedRow = {
      ...sessionRow, status: 'closed', closingBalance: '1250.01',
      expectedBalance: '1250.30', closedAt: new Date(),
    };
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('FOR UPDATE')) return [sessionRow];
      if (text.includes('SUM(o.total)')) return [{ total: '250.30' }];
      if (text.includes('UPDATE "PosSession"')) return [closedRow];
      return [];
    });
    const svc = new SessionsService(
      {} as never, database as never, enabled('pos.session-close'),
    );
    const out = await inTenant(() =>
      svc.close('sess-1', { closingBalance: 1250.005, notes: 'done' }, 'u1'),
    );
    expect(out.status).toBe('closed');
    const update = calls.find((c) => c.text.includes('UPDATE "PosSession"'));
    expect(update?.params?.[2]).toBe('1250.01'); // exact closing
    expect(update?.params?.[3]).toBe('1250.3'); // 1000.00 + 250.30 exact
    expect(update?.text).toContain("s.status::text = 'open'");
  });

  it('session-close on: missing/foreign session 404s, no update', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = new SessionsService(
      {} as never, database as never, enabled('pos.session-close'),
    );
    await expect(
      inTenant(() => svc.close('nope', { closingBalance: 0 }, 'u1')),
    ).rejects.toThrow('Active session not found');
    expect(calls.some((c) => c.text.includes('UPDATE "PosSession"'))).toBe(false);
  });
});
