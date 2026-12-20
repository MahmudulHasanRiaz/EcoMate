import { attachSqlFake } from '../../testing/sql-fake';
import { installTenantContext } from '../../testing/sql-fake';
import { ConflictException } from '@nestjs/common';
import { Decimal } from '../../database/shared-types';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CombosService } from '../combos.service';

/**
 * Dual-path write tests (packet17-G, 'combos.writes'). Fakes only:
 * NOT golden proof (DEC-22; packet17g golden). Stock validation +
 * media sync/detach stay pinned Prisma; prices are exact-decimal
 * pass-through (bound as text, returned Prisma.Decimal).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);
const comboRow = {
  tenantId: TENANT_ID,
  id: 'combo-1',
  name: 'Eid Combo',
  slug: 'eid-combo',
  description: null,
  shortDesc: null,
  basePrice: '1500.00',
  salePrice: '1200.50',
  image: null,
  images: [],
  categoryId: null,
  tags: [],
  seoMeta: {},
  isFeatured: false,
  isActive: true,
  manageStock: false,
  stock: 0,
  startDate: null,
  endDate: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  reservedStock: 0,
  warehouseId: null,
  'cat__id': null,
};
const REGISTRY = Object.fromEntries(
  ['combos.reads', 'combos.writes', 'combos.stock-guard'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 'test', expiry: 'test' },
  ]),
);
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
const writesOn = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'combos.writes',
  });
type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, opts?: unknown) => {
    options.push(opts);
    return fn({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    combo: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'combo-1' }),
      update: jest.fn().mockResolvedValue({ id: 'combo-1' }),
      delete: jest.fn().mockResolvedValue({ id: 'combo-1' }),
      findFirstOrThrow: jest.fn().mockResolvedValue({ id: 'combo-1' }),
    },
    comboItem: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    product: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'prod-1',
          name: 'Panjabi',
          availabilityMode: 'ALWAYS_IN_STOCK',
          managedStockQuantity: 0,
          reservedStock: 0,
          manageStock: false,
          variants: [],
        },
      ]),
    },
    physicalInventory: { findMany: jest.fn().mockResolvedValue([]) },
  };
}
const media = {
  syncEntityImages: jest.fn(async (_t: string, _id: string, urls: string[]) => urls),
  detachAll: jest.fn().mockResolvedValue(undefined),
};
const stockRouter = {
  isInventoryManagementEnabled: jest.fn().mockResolvedValue(false),
};
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const svc = (prisma: any, db: any, flags: any) =>
  new CombosService(attachSqlFake(prisma) as never, media as never, stockRouter as never, (db === undefined ? attachSqlFake(prisma) : db) as never, flags);
const dto = {
  name: 'Eid Combo',
  slug: 'eid-combo',
  basePrice: 1500,
  salePrice: 1200.5,
  items: [{ productId: 'prod-1', quantity: 2, price: 600.25 }],
};
const happy: Handler = (text) =>
  text.includes('FROM "ProductVariant"')
    ? []
    : text.includes('FROM "Product"')
      ? [
          {
            id: 'prod-1',
            name: 'Panjabi',
            availabilityMode: 'ALWAYS_IN_STOCK',
            managedStockQuantity: 0,
            reservedStock: 0,
            manageStock: false,
          },
        ]
      : text.includes('FROM "SystemSetting"')
        ? []
        : text.includes('c.slug = $2')
    ? []
    : text.includes('SELECT c.id AS id')
      ? [{ id: 'combo-1', slug: 'eid-combo', image: null, images: [] }]
      : text.startsWith('SELECT') && text.includes('"Combo" c')
        ? [comboRow]
        : text.startsWith('SELECT')
          ? []
          : [{ id: 'combo-1' }];

describe('combos.writes selection', () => {


  it('enabled: slug guard -> stock validation (SQL) -> one-tx insert', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDb(happy);
    const s = svc(prisma, database, writesOn());
    const result: any = await inTenant(() => s.create(dto as never));
    expect(result.basePrice).toBeInstanceOf(Decimal);
    expect(result.basePrice.toString()).toBe('1500');
    expect(result.category).toBeNull();
    expect(result.items).toEqual([]);
    // stock guard reads Product rows in SQL (same tx surface)
    expect(
      calls.some((c) => c.text.includes('FROM "Product"')),
    ).toBe(true);
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.combo.create).not.toHaveBeenCalled();
    const insert = calls.find((c) => c.text.startsWith('INSERT INTO "Combo"'));
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    // exact decimal text binds, no float arithmetic
    expect(insert?.params).toContain('1500');
    expect(insert?.params).toContain('1200.5');
    const itemInsert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "ComboItem"'),
    );
    expect(itemInsert?.params).toContain('600.25');
    expect(
      options.some(
        (o: any) => o?.accessMode === 'read-write' && o?.operationClass === 'write',
      ),
    ).toBe(true);
  });

  it('enabled: slug taken -> Conflict before validation/write', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDb((text) =>
      text.includes('c.slug = $2') ? [{ id: 'other' }] : [],
    );
    const s = svc(prisma, database, writesOn());
    await expect(inTenant(() => s.create(dto as never))).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(calls.some((c) => c.text.includes('FROM "Product"'))).toBe(false);
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled: update whitelist (no stock cols), item replace one tx', async () => {
    const prisma = makePrisma();
    prisma.combo.findFirst.mockResolvedValue({
      id: 'combo-1',
      slug: 'eid-combo',
      image: null,
      images: [],
      category: null,
      items: [],
    });
    const { database, calls } = makeDb(happy);
    const s = svc(prisma, database, writesOn());
    await inTenant(() =>
      s.update('combo-1', {
        name: 'New Name',
        basePrice: 999.99,
        items: [{ productId: 'prod-1', quantity: 1 }],
      } as never),
    );
    const upd = calls.find((c) => c.text.startsWith('UPDATE "Combo"'));
    expect(upd?.text).toContain('name = $3');
    expect(upd?.text).toContain('"basePrice" = $4::numeric');
    expect(upd?.text).not.toMatch(/stock|reservedStock|manageStock|warehouseId/);
    expect(upd?.params).toContain('999.99');
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "ComboItem"'))).toBe(true);
    expect(prisma.combo.update).not.toHaveBeenCalled();
    expect(prisma.comboItem.deleteMany).not.toHaveBeenCalled();
  });

  it('enabled: remove detaches media (Prisma) then deletes; FK -> BadRequest', async () => {
    const { database, calls } = makeDb(happy);
    const s = svc(makePrisma(), database, writesOn());
    await expect(inTenant(() => s.remove('combo-1'))).resolves.toEqual({
      message: 'Combo deleted',
    });
    expect(media.detachAll).toHaveBeenCalledWith('combo', 'combo-1');
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "Combo"'))).toBe(true);

    const fk = makeDb((text) => {
      if (text.startsWith('DELETE')) {
        throw Object.assign(new Error('fk'), { code: '23503' });
      }
      return happy(text);
    });
    const s2 = svc(makePrisma(), fk.database, writesOn());
    await expect(inTenant(() => s2.remove('combo-1'))).rejects.toThrow(
      'Cannot delete combo with existing orders',
    );
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const s = svc(prisma, null, writesOn());
    await expect(inTenant(() => s.create(dto as never))).rejects.toThrow(
      'combos.writes',
    );
    expect(prisma.combo.create).not.toHaveBeenCalled();
  });
});
