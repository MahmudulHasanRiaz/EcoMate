import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  SearchDrizzleRepository,
  selectSearchReads,
} from '../search-drizzle.repository';
import { SearchService } from '../search.service';

/**
 * Packet12-C dual-path tests, 'search.reads': flag selection,
 * tenant predicate on all 3 branches (Prisma raw had none),
 * escaped ILIKE, Number mapping preserved.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant } as any, withTenant, query };
}

const REGISTERED = {
  'search.reads': {
    owner: 'drizzle-migration',
    description: 'Search read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the search Prisma read path at L3.',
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'search.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('search.reads selection', () => {
  it('flag off -> null; flag on without repo -> throws', async () => {
    const { database } = makeDatabase();
    await inTenant(async () => {
      expect(
        selectSearchReads(makeFlags({}), new SearchDrizzleRepository(database)),
      ).toBeNull();
      expect(() => selectSearchReads(enabled(), undefined)).toThrow(
        /search\.reads.*not wired/,
      );
    });
  });
});

describe('SearchService on Drizzle path', () => {
  it('all 3 branches tenant-scoped, Prisma raw untouched', async () => {
    const prisma: any = { $queryRawUnsafe: jest.fn() };
    // Branches run concurrently; queue order = call order.
    const { database, query } = makeDatabase([
      [
        {
          id: 'ord-1',
          displayId: 'ORD-1',
          total: '999.50',
          status: 'Confirmed',
          customerName: 'A',
          phone: '01',
        },
      ],
      [{ id: 'prod-1', name: 'Panjabi', sku: 'P-1', price: '500.00' }],
      [{ id: 'cust-1', name: 'A', phone: '01', email: '' }],
    ]);
    const service = new SearchService(prisma, database, enabled());
    const result = await inTenant(() => service.search('panjabi', 5));
    expect(result.orders[0].total).toBe(999.5);
    expect(result.products[0].price).toBe(500);
    expect(result.customers[0].id).toBe('cust-1');
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    expect(query.mock.calls).toHaveLength(3);
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[0]).toContain("ESCAPE '\\'");
      expect(call[1]).toEqual([TENANT_ID, '%panjabi%', 5, 'panjabi%']);
    }
    // Variant subqueries carry the tenant predicate too.
    expect(query.mock.calls[1][0]).toContain('pv.tenant_id = $1');
  });

  it('flag off: Prisma raw path unchanged', async () => {
    const prisma: any = {
      $queryRawUnsafe: jest.fn(async () => []),
    };
    const { database, query } = makeDatabase();
    const service = new SearchService(prisma, database, makeFlags({}));
    await inTenant(() => service.search('panjabi', 5));
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(3);
    expect(query).not.toHaveBeenCalled();
  });
});
