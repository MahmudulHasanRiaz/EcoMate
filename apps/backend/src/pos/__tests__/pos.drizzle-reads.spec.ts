import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SessionsService } from '../sessions.service';
import { PosDrizzleRepository } from '../pos-drizzle.repository';

/**
 * Packet11-E dual-path tests, 'pos.reads' (stock pattern): flag
 * selection, SQL tenant predicate/params, Decimal-exact mapping.
 * Fakes only — golden proof is test/golden/packet11e*.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const REGISTERED = {
  'pos.reads': {
    owner: 'drizzle-migration',
    description: 'POS read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the POS Prisma read path at L3.',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'pos.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const sessionRow = {
  tenantId: TENANT_ID,
  id: 'ses-1',
  showroomId: 'wh-1',
  cashierId: 'cash-1',
  openingBalance: '1000.50',
  closingBalance: null,
  expectedBalance: null,
  status: 'open',
  terminalId: null,
  openedAt: CREATED,
  closedAt: null,
  notes: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  wh__tenantId: TENANT_ID,
  wh__id: 'wh-1',
  wh__name: 'শোরুম',
  wh__slug: 'showroom',
  wh__type: 'showroom',
  wh__address: null,
  wh__city: 'Dhaka',
  wh__country: 'Bangladesh',
  wh__phone: null,
  wh__email: null,
  wh__logoUrl: null,
  wh__hours: null,
  wh__isActive: true,
  wh__createdAt: CREATED,
  wh__updatedAt: CREATED,
};

describe('pos.reads selection', () => {
  it('flag off: Prisma serves, database untouched', async () => {
    const prisma = {
      posSession: { findFirst: jest.fn().mockResolvedValue({ id: 'ses-1' }) },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new SessionsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.getActive('cash-1', 'wh-1'));
    expect(prisma.posSession.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: SQL path, tenant_id=$1, Decimal exact, nested showroom', async () => {
    const prisma = { posSession: { findFirst: jest.fn() } };
    const { database, query } = makeDatabase([[sessionRow]]);
    const svc = new SessionsService(
      prisma as never,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() => svc.getActive('cash-1', 'wh-1'));
    expect(prisma.posSession.findFirst).not.toHaveBeenCalled();
    expect(query.mock.calls[0][0]).toContain('s.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('w.tenant_id = $1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'cash-1', 'wh-1']);
    expect(result.openingBalance).toBeInstanceOf(Prisma.Decimal);
    expect(result.openingBalance.toString()).toBe('1000.5');
    expect(result.closingBalance).toBeNull();
    expect(result.showroom.name).toBe('শোরুম');
    expect(Object.keys(result)).not.toContain('wh__id');
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new SessionsService({} as never, undefined, enabled());
    await expect(inTenant(() => svc.getActive('c', 'w'))).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('PosDrizzleRepository SQL shapes', () => {
  it('descendantCategoryIds: recursive CTE, tenant-scoped', async () => {
    const { database, query } = makeDatabase([[{ id: 'c2' }, { id: 'c3' }]]);
    const repo = new PosDrizzleRepository(database as never);
    await expect(repo.descendantCategoryIds(TENANT_ID, 'c1')).resolves.toEqual([
      'c2',
      'c3',
    ]);
    expect(query.mock.calls[0][0]).toContain('WITH RECURSIVE');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'c1']);
  });

  it('physicalForProducts: empty id lists bound as arrays', async () => {
    const { database, query } = makeDatabase([[], []]);
    const repo = new PosDrizzleRepository(database as never);
    const r = await repo.physicalForProducts(TENANT_ID, [], [], 'wh-1');
    expect(r).toEqual({ showroomRecords: [], networkRecords: [] });
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, [], [], 'wh-1']);
    expect(query.mock.calls[0][0]).toContain('pi.tenant_id = $1');
  });

  it('otherLocations: warehouse select nested, quantity desc', async () => {
    const row = {
      tenantId: TENANT_ID,
      id: 'pi-1',
      productId: 'p1',
      variantId: null,
      warehouseId: 'wh-2',
      binLocationId: null,
      quantity: 5,
      reservedQuantity: 1,
      createdAt: CREATED,
      updatedAt: CREATED,
      wh__id: 'wh-2',
      wh__name: 'Godown',
      wh__type: 'main',
    };
    const { database, query } = makeDatabase([[row]]);
    const repo = new PosDrizzleRepository(database as never);
    const r = await repo.otherLocations(TENANT_ID, 'p1', 'wh-1');
    expect(r[0].warehouse).toEqual({
      id: 'wh-2',
      name: 'Godown',
      type: 'main',
    });
    expect(query.mock.calls[0][0]).toContain('ORDER BY pi.quantity DESC');
  });
});
