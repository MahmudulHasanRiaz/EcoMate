import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ProductsService } from '../products.service';

/**
 * Dual-path write tests (packet18-D + packet19-E,
 * 'products.writes'): reorderVariants, syncTags,
 * updateVariant non-price branch, remove DB writes.
 * Stock/price closures PINNED Prisma — price updateVariant
 * asserted below. Golden: packet18d + packet19e (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'products.reads': { owner: 'd', description: 't', expiry: 't' },
  'products.writes': { owner: 'd', description: 't', expiry: 't' },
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
    DRIZZLE_CLOSURES: 'products.writes',
  });
function makeDatabase(
  handler: (text: string, params?: unknown[]) => unknown[],
) {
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
function makePrisma() {
  return {
    $transaction: jest.fn().mockResolvedValue([]),
    productVariant: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'var-1', productId: 'prod-1' }),
      update: jest.fn().mockResolvedValue({ id: 'var-1' }),
      findMany: jest.fn().mockResolvedValue([{ id: 'var-1' }]),
    },
    product: {
      findFirstOrThrow: jest.fn().mockResolvedValue({ id: 'prod-1' }),
      delete: jest.fn().mockResolvedValue({ id: 'prod-1' }),
    },
    comboItem: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    storeProductMapping: {
      findMany: jest.fn().mockResolvedValue([{ storeId: 'store-1' }]),
    },
    productTag: {
      findMany: jest.fn().mockResolvedValue([]),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn().mockResolvedValue({}),
    },
    tag: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'tag-1' }),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  };
}
function makeService(
  prisma: unknown,
  database: unknown,
  flags: ClosureFlagsService,
) {
  const svc = new ProductsService(
    prisma as never,
    {
      syncEntityImages: jest.fn().mockResolvedValue([]),
      detachAll: jest.fn().mockResolvedValue(undefined),
    } as never,
    { invalidateByPrefix: jest.fn().mockResolvedValue(undefined) } as never,
    {} as never,
    { resolve: jest.fn().mockResolvedValue({}) } as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    database as never,
    flags,
  );
  jest.spyOn(svc, 'findOne').mockResolvedValue({ id: 'prod-1' } as never);
  return svc;
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('products.writes closure', () => {
  it('default off: reorderVariants stays Prisma $transaction', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => [{ id: 'var-1' }]);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.reorderVariants('prod-1', ['var-2', 'var-1']));
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: sortOrder-only updates in one write tx, tenant $1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((_t, params) => [
      { id: params?.[1] },
    ]);
    const svc = makeService(prisma, database, enabled());
    const result: any = await inTenant(() =>
      svc.reorderVariants('prod-1', ['var-2', 'var-1']),
    );
    expect(result.id).toBe('prod-1');
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls.map((c) => c.params)).toEqual([
      [TENANT_ID, 'var-2', 0],
      [TENANT_ID, 'var-1', 1],
    ]);
    for (const call of calls) {
      expect(call.text).toContain('UPDATE "ProductVariant" AS v');
      expect(call.text).toContain('"sortOrder" = $3');
      expect(call.text).not.toContain('stock');
      expect(call.text).not.toContain('price');
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('enabled: missing variant -> P2025 (tx rollback parity)', async () => {
    const { database } = makeDatabase(() => []);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() => svc.reorderVariants('prod-1', ['nope'])),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('updateVariant (price + effective-price) stays Prisma-pinned', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, enabled());
    jest.spyOn(svc, 'syncEffectivePrice').mockResolvedValue(100);
    await inTenant(() =>
      svc.updateVariant('prod-1', 'var-1', { price: 100 } as never),
    );
    expect(prisma.productVariant.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: updateVariant image-only dual-paths, no price/stock SQL', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(() => [
      {
        tenantId: TENANT_ID,
        id: 'var-1',
        productId: 'prod-1',
        sku: 'SKU-1',
        sortOrder: 0,
        price: '500.00',
        salePrice: null,
        managedStockQuantity: 7,
        standardCost: null,
        image: 'a.jpg',
        images: ['a.jpg'],
        isActive: true,
        createdAt: '2026-02-01T10:00:00.000',
        updatedAt: '2026-02-01T10:00:00.000',
        reservedStock: 0,
        warehouseId: null,
        binLocationId: null,
      },
    ]);
    const svc = makeService(prisma, database, enabled());
    jest.spyOn(svc, 'syncEffectivePrice').mockResolvedValue(500);
    const out: any = await inTenant(() =>
      svc.updateVariant('prod-1', 'var-1', { image: 'a.jpg' } as never),
    );
    expect(out.image).toBe('a.jpg');
    expect(String(out.price)).toBe('500');
    expect(calls[0].text).toContain('UPDATE "ProductVariant" AS v');
    expect(calls[0].text).not.toContain('SET price');
    expect(calls[0].text).not.toContain('"stock" =');
    expect(prisma.productVariant.update).not.toHaveBeenCalled();
  });

  it('enabled: syncTags one tx (delete/decrement/create/upsert)', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text) => {
      if (text.startsWith('SELECT pt."tagId"')) return [{ tagId: 'tag-old' }];
      if (text.startsWith('SELECT t.id')) return [];
      return [{ id: 'x' }];
    });
    const svc = makeService(prisma, database, enabled());
    await inTenant(() =>
      (svc as any).syncTags(['পাঞ্জাবি', 'Cotton'], 'prod-1'),
    );
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    const texts = calls.map((c) => c.text);
    expect(texts.some((t) => t.startsWith('DELETE FROM "ProductTag"'))).toBe(true);
    expect(texts.some((t) => t.includes('"productCount" - 1'))).toBe(true);
    expect(texts.filter((t) => t.startsWith('INSERT INTO "Tag"'))).toHaveLength(2);
    expect(
      texts.filter((t) => t.startsWith('INSERT INTO "ProductTag"')),
    ).toHaveLength(2);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(prisma.productTag.deleteMany).not.toHaveBeenCalled();
  });

  it('enabled: remove DB writes dual-path, enqueue stays service-side', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text) => {
      if (text.startsWith('SELECT p.id')) return [{ id: 'prod-1' }];
      if (text.startsWith('SELECT v.id')) return [{ id: 'var-1' }];
      if (text.startsWith('SELECT m."storeId"')) return [{ storeId: 'store-1' }];
      return [{ id: 'prod-1' }];
    });
    const svc = makeService(prisma, database, enabled());
    const out: any = await inTenant(() => svc.remove('prod-1'));
    expect(out.message).toBe('Product deleted');
    const texts = calls.map((c) => c.text);
    expect(texts.some((t) => t.startsWith('DELETE FROM "ComboItem"'))).toBe(true);
    expect(texts.some((t) => t.startsWith('DELETE FROM "Product"'))).toBe(true);
    expect(prisma.product.delete).not.toHaveBeenCalled();
    expect(prisma.comboItem.deleteMany).not.toHaveBeenCalled();
  });

  it('default off: remove stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, makeFlags({}));
    const out: any = await inTenant(() => svc.remove('prod-1'));
    expect(out.message).toBe('Product deleted');
    expect(prisma.product.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
