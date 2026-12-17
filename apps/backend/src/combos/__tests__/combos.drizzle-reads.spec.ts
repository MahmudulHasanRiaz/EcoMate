import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CombosService } from '../combos.service';
import { CombosDrizzleRepository } from '../combos-drizzle.repository';

/**
 * Packet12-B dual-path tests, 'combos.reads' (pos pattern):
 * flag selection, SQL tenant predicate/params, Decimal-exact
 * pricing, ILIKE escaping. Fakes only — golden proof separate.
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
  'combos.reads': {
    owner: 'drizzle-migration',
    description: 'Combo reads served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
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
    DRIZZLE_CLOSURES: 'combos.reads',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const comboRow = {
  tenantId: TENANT_ID,
  id: 'combo-1',
  name: 'ঈদ কম্বো',
  slug: 'eid-combo',
  description: null,
  shortDesc: null,
  basePrice: '1999.99',
  salePrice: '1499.50',
  image: null,
  images: [],
  categoryId: 'cat-1',
  tags: [],
  seoMeta: {},
  isFeatured: false,
  isActive: true,
  manageStock: false,
  stock: 0,
  startDate: null,
  endDate: null,
  createdAt: CREATED,
  updatedAt: CREATED,
  reservedStock: 0,
  warehouseId: null,
  cat__id: 'cat-1',
  cat__name: 'Combos',
};

const itemRow = {
  tenantId: TENANT_ID,
  id: 'item-1',
  comboId: 'combo-1',
  productId: 'p-1',
  variantId: 'v-1',
  quantity: 2,
  price: '750.25',
  createdAt: CREATED,
  p__id: 'p-1',
  p__name: 'Panjabi',
  p__slug: 'panjabi',
  p__images: [],
  p__basePrice: '1200.00',
  p__type: 'variable',
  v__id: 'v-1',
  v__sku: 'SKU-1',
  v__price: '1250.00',
};

describe('combos.reads selection', () => {
  it('flag off: Prisma serves, database untouched', async () => {
    const prisma = {
      combo: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new CombosService(
      prisma as never,
      {} as never,
      {} as never,
      database as never,
      makeFlags({}),
    );
    const result = await inTenant(() => svc.findAll({}));
    expect(result.meta.total).toBe(0);
    expect(prisma.combo.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: SQL path, search escaped, Decimal pricing exact', async () => {
    const prisma = { combo: { findMany: jest.fn(), count: jest.fn() } };
    const { database, query } = makeDatabase([
      [comboRow],
      [{ total: 1 }],
      [itemRow],
    ]);
    const svc = new CombosService(
      prisma as never,
      {} as never,
      {} as never,
      database as never,
      enabled(),
    );
    const result: any = await inTenant(() =>
      svc.findAll({ search: '50%_off\\', sort: 'basePrice', order: 'asc' }),
    );
    expect(prisma.combo.findMany).not.toHaveBeenCalled();
    expect(result.data[0].basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(result.data[0].basePrice.toString()).toBe('1999.99');
    expect(result.data[0].salePrice.toString()).toBe('1499.5');
    expect(result.data[0].category).toEqual({ id: 'cat-1', name: 'Combos' });
    expect(result.data[0].items[0].price.toString()).toBe('750.25');
    expect(result.data[0].items[0].product.basePrice.toString()).toBe('1200');
    expect(result.data[0].items[0].variant.price.toString()).toBe('1250');
    expect(query.mock.calls[0][0]).toContain('c.tenant_id = $1');
    expect(query.mock.calls[0][0]).toContain('ILIKE $2');
    expect(query.mock.calls[0][0]).toContain('ORDER BY c."basePrice" ASC');
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      '%50\\%\\_off\\\\%',
      12,
      0,
    ]);
  });

  it('enabled but no DatabaseService wired: throws, never silent Prisma', async () => {
    const svc = new CombosService(
      {} as never,
      {} as never,
      {} as never,
      undefined,
      enabled(),
    );
    await expect(inTenant(() => svc.findOne('combo-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});

describe('CombosDrizzleRepository SQL shapes', () => {
  it('listCombosCursor: keyset predicate bound as timestamptz', async () => {
    const { database, query } = makeDatabase([
      [{ total: 5 }],
      [comboRow],
      [itemRow],
    ]);
    const repo = new CombosDrizzleRepository(database as never);
    const { data, total } = await repo.listCombosCursor(
      TENANT_ID,
      { isActive: true },
      { createdAt: CREATED, id: 'combo-9' },
      12,
    );
    expect(total).toBe(5);
    expect(data).toHaveLength(1);
    expect(query.mock.calls[1][0]).toContain(
      'c."createdAt" < ($3::timestamptz',
    );
    expect(query.mock.calls[1][1]).toEqual([
      TENANT_ID,
      true,
      CREATED.toISOString(),
      'combo-9',
      12,
    ]);
  });

  it('comboDetail: category full, nested variants + attribute values', async () => {
    const detailItem = {
      ...itemRow,
      p__sku: 'P-1',
      p__salePrice: null,
      p__managedStockQuantity: 7,
      v__managedStockQuantity: 3,
      v__image: null,
    };
    const { database, query } = makeDatabase([
      [
        {
          ...comboRow,
          cat__tenantId: TENANT_ID,
          cat__slug: 'combos',
          cat__parentId: null,
          cat__image: null,
          cat__sortOrder: 0,
          cat__showInMenu: true,
          cat__menuSortOrder: 0,
          cat__isActive: true,
          cat__createdAt: CREATED,
          cat__updatedAt: CREATED,
          cat__sizeChartId: null,
        },
      ],
      [detailItem],
      [
        {
          id: 'v-1',
          sku: 'SKU-1',
          price: '1250.00',
          managedStockQuantity: 3,
          image: null,
          isActive: true,
          productId: 'p-1',
        },
      ],
      [
        {
          variantId: 'v-1',
          av__id: 'av-1',
          av__value: 'XL',
          a__id: 'a-1',
          a__name: 'Size',
        },
      ],
    ]);
    const repo = new CombosDrizzleRepository(database as never);
    const combo: any = await repo.comboDetail(TENANT_ID, 'combo-1');
    expect(combo.category.slug).toBe('combos');
    expect(combo.items[0].product.managedStockQuantity).toBe(7);
    expect(combo.items[0].product.variants[0].attributeValues).toEqual([
      {
        attributeValue: {
          id: 'av-1',
          value: 'XL',
          attribute: { id: 'a-1', name: 'Size' },
        },
      },
    ]);
    for (const call of query.mock.calls)
      expect(call[0]).toContain('tenant_id = $1');
    // stock column mapped from its DB name
    expect(query.mock.calls[1][0]).toContain(
      'p.stock AS "p__managedStockQuantity"',
    );
  });

  it('invalid sort direction throws instead of interpolating', async () => {
    const { database } = makeDatabase();
    const repo = new CombosDrizzleRepository(database as never);
    await expect(
      repo.listCombos(TENANT_ID, {}, 'name', 'desc; DROP', 0, 12),
    ).rejects.toThrow(/Invalid sort order/);
  });
});
