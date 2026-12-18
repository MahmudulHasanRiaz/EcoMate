import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoresProductSyncDrizzleRepository } from '../stores-product-sync-drizzle.repository';
import { StoresOrderSyncDrizzleRepository } from '../orders/stores-order-sync-drizzle.repository';
import { ProductSyncService } from '../sync/product-sync.service';
import { StoreOrderIngestService } from '../orders/store-order-ingest.service';

/**
 * Packet32-B dual-path unit tests: requireStore/loadProduct
 * deep-include ('stores.product-sync', flag OFF default) +
 * order post-create tx-composable leaf ('stores.order-ingest'
 * requires 'orders.create', flag OFF default). Golden
 * embedded-PG proof:
 * packet32b-require-store-load-product-order-leaf.golden.spec.ts
 * (DEC-22). No new registry keys — both legs complete their
 * existing owning closures.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const KEYS = [
  'stores.product-sync',
  'stores.order-ingest',
  'orders.create',
  'discounts.evaluate',
  'tracking.capture',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    {
      owner: 'drizzle-migration',
      description: 't',
      expiry: 't',
      ...(k === 'stores.order-ingest' ? { requires: ['orders.create'] } : {}),
      ...(k === 'orders.create'
        ? { requires: ['discounts.evaluate', 'tracking.capture'] }
        : {}),
    },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Row = Record<string, unknown>;
function makeDatabase(handler: (text: string, params: unknown[]) => Row[]) {
  const calls: { text: string; params: unknown[] }[] = [];
  const query = jest.fn(async (text: string, params: unknown[] = []) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls, query };
}

const NOW = new Date('2026-12-17T10:00:00Z');

describe('packet32-B requireStoreRow', () => {
  it('non-secret scalars + settings subkeys only, tenant-predicated', async () => {
    const { database, calls } = makeDatabase(() => [
      {
        tenantId: TENANT_ID,
        id: 's1',
        kind: 'WOOCOMMERCE',
        name: 'Shop',
        logoUrl: null,
        domainNormalised: 'shop.example',
        providerStoreId: null,
        status: 'CONNECTED',
        healthState: 'CONNECTED',
        autoSyncEnabled: true,
        baseUrl: 'https://shop.example',
        shop: null,
        mediaProbeUrl: null,
        pluginVersion: '1.0',
        capabilities: { products: true },
        lastSyncAt: NOW,
        lastHealthCheckAt: null,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);
    const repo = new StoresProductSyncDrizzleRepository(database as never);
    const store = await repo.requireStoreRow(TENANT_ID, 's1');
    expect(store).toMatchObject({
      id: 's1',
      kind: 'WOOCOMMERCE',
      tenantId: TENANT_ID,
      settings: { baseUrl: 'https://shop.example' },
    });
    expect(store).not.toHaveProperty('identityFingerprint');
    expect(calls[0].text).toMatch(/WHERE tenant_id = \$1 AND id = \$2/);
    expect(calls[0].text).not.toMatch(
      /identityFingerprint|StoreCredential|credential/i,
    );
    // settings only via named subkeys, never wholesale
    expect(calls[0].text).not.toMatch(/SELECT[^;]*\bsettings\b(?! ->)/s);
    expect(calls[0].params).toEqual([TENANT_ID, 's1']);
  });

  it('missing / other-tenant -> null (caller 404)', async () => {
    const { database } = makeDatabase(() => []);
    const repo = new StoresProductSyncDrizzleRepository(database as never);
    await expect(repo.requireStoreRow(TENANT_ID, 'gone')).resolves.toBeNull();
  });
});

describe('packet32-B loadProductDeep', () => {
  const chart = (prefix: string, id: string | null): Row =>
    id === null
      ? Object.fromEntries(
          [
            'tenantId',
            'id',
            'name',
            'description',
            'image',
            'tableData',
            'isActive',
            'createdAt',
            'updatedAt',
          ].map((k) => [`${prefix}${k}`, null]),
        )
      : {
          [`${prefix}tenantId`]: TENANT_ID,
          [`${prefix}id`]: id,
          [`${prefix}name`]: `Chart ${id}`,
          [`${prefix}description`]: null,
          [`${prefix}image`]: null,
          [`${prefix}tableData`]: [{ size: 'M' }],
          [`${prefix}isActive`]: true,
          [`${prefix}createdAt`]: NOW,
          [`${prefix}updatedAt`]: NOW,
        };

  function handler(text: string): Row[] {
    if (text.includes('FROM "Product"')) {
      return [
        {
          tenantId: TENANT_ID,
          id: 'p1',
          name: 'Panjabi',
          slug: 'panjabi',
          type: 'variable',
          description: null,
          shortDesc: null,
          basePrice: '1250.50',
          salePrice: '999.00',
          effectivePrice: '999.00',
          sku: 'SKU-1',
          managedStockQuantity: 5,
          lowStockQty: null,
          weightGram: null,
          customizations: null,
          availabilityMode: 'MANAGED_STOCK',
          standardCost: '700.10',
          categoryId: 'c1',
          tags: [],
          images: ['a.jpg'],
          seoMeta: {},
          isFeatured: false,
          isActive: true,
          status: 'active',
          manageStock: true,
          syncManagedStock: false,
          createdAt: NOW,
          updatedAt: NOW,
          brandId: 'b1',
          reservedStock: 0,
          warehouseId: null,
          defaultBinLocationId: null,
          sizeChartId: null,
          videoUrl: null,
          detailRows: null,
          descriptionSections: null,
        },
      ];
    }
    if (text.includes('FROM "ProductVariant"')) {
      return [
        {
          tenantId: TENANT_ID,
          id: 'v1',
          productId: 'p1',
          sku: 'SKU-1-M',
          sortOrder: 0,
          price: '1250.50',
          salePrice: null,
          managedStockQuantity: 3,
          standardCost: null,
          image: null,
          images: null,
          isActive: true,
          createdAt: NOW,
          updatedAt: NOW,
          reservedStock: 0,
          warehouseId: null,
          binLocationId: null,
        },
        {
          tenantId: TENANT_ID,
          id: 'v2',
          productId: 'p1',
          sku: 'SKU-1-L',
          sortOrder: 1,
          price: null,
          salePrice: null,
          managedStockQuantity: 2,
          standardCost: null,
          image: null,
          images: null,
          isActive: true,
          createdAt: NOW,
          updatedAt: NOW,
          reservedStock: 0,
          warehouseId: null,
          binLocationId: null,
        },
      ];
    }
    if (text.includes('ProductVariantAttributeValue')) {
      return [
        {
          tenantId: TENANT_ID,
          id: 'av1',
          variantId: 'v1',
          attributeValueId: 'val-m',
        },
      ];
    }
    if (text.includes('FROM "Brand"')) {
      return [
        {
          tenantId: TENANT_ID,
          id: 'b1',
          name: 'Brand',
          slug: 'brand',
          logo: null,
          isActive: true,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ];
    }
    if (text.includes('FROM "ProductTag"')) {
      return [{ tenantId: TENANT_ID, productId: 'p1', tagId: 't1' }];
    }
    if (text.includes('FROM "Category" c')) {
      return [{ catId: 'c1', ...chart('sc_', 'sc-cat') }];
    }
    if (text.includes('FROM "ProductCategory"')) {
      return [
        {
          tenantId: TENANT_ID,
          productId: 'p1',
          categoryId: 'c1',
          ...chart('sc_', 'sc-cat'),
        },
        {
          tenantId: TENANT_ID,
          productId: 'p1',
          categoryId: 'c2',
          ...chart('sc_', null),
        },
      ];
    }
    return [];
  }

  it('assembles the Prisma include shape; decimals canonical strings', async () => {
    const { database, calls } = makeDatabase(handler);
    const repo = new StoresProductSyncDrizzleRepository(database as never);
    const product = await repo.loadProductDeep(TENANT_ID, 'p1');
    expect(product).toMatchObject({
      id: 'p1',
      basePrice: '1250.5',
      salePrice: '999',
      standardCost: '700.1',
      brand: { id: 'b1', name: 'Brand' },
      productTags: [{ tagId: 't1' }],
      sizeChart: null,
      category: { sizeChart: { id: 'sc-cat', tableData: [{ size: 'M' }] } },
    });
    const variants = product!.variants as Row[];
    expect(variants.map((v) => v.sku)).toEqual(['SKU-1-M', 'SKU-1-L']);
    expect(variants[0].price).toBe('1250.5');
    expect(variants[0].attributeValues).toEqual([
      expect.objectContaining({ attributeValueId: 'val-m' }),
    ]);
    expect(variants[1].attributeValues).toEqual([]);
    const pcs = product!.productCategories as Row[];
    expect(pcs[0]).toMatchObject({
      categoryId: 'c1',
      category: { sizeChart: { id: 'sc-cat' } },
    });
    // category without a chart: { sizeChart: null }, not null category
    expect(pcs[1]).toMatchObject({
      categoryId: 'c2',
      category: { sizeChart: null },
    });
    // every leg tenant-predicated, one read tx
    for (const c of calls) expect(c.text).toMatch(/tenant_id = \$1/);
    expect(database.withTenant).toHaveBeenCalledTimes(1);
  });

  it('missing / other-tenant product -> null after one query', async () => {
    const { database, calls } = makeDatabase(() => []);
    const repo = new StoresProductSyncDrizzleRepository(database as never);
    await expect(repo.loadProductDeep(TENANT_ID, 'gone')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('packet32-B ProductSyncService wiring', () => {
  function build(on: boolean) {
    const prisma = {
      store: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 's1', kind: 'CUSTOM', settings: {} }),
      },
      product: { findUnique: jest.fn().mockResolvedValue({ id: 'p1' }) },
      storeCredential: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const { database, calls } = makeDatabase((text) =>
      text.includes('FROM "Store"')
        ? [
            {
              tenantId: TENANT_ID,
              id: 's1',
              kind: 'CUSTOM',
              name: 'Shop',
              baseUrl: 'https://x.example',
              shop: null,
              mediaProbeUrl: null,
              createdAt: NOW,
              updatedAt: NOW,
              lastSyncAt: null,
              lastHealthCheckAt: null,
            },
          ]
        : [],
    );
    const svc = new ProductSyncService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      database as never,
      flags(on),
    );
    return { svc, prisma, calls };
  }

  it('flag ON: requireStore/loadProduct via SQL, credential read skipped', async () => {
    const { svc, prisma } = build(true);
    await inTenant(async () => {
      const store = await (
        svc as never as { requireStore: (id: string) => Promise<Row> }
      ).requireStore('s1');
      expect(store.settings).toEqual({ baseUrl: 'https://x.example' });
      await expect(
        (
          svc as never as { loadProduct: (id: string) => Promise<Row | null> }
        ).loadProduct('gone'),
      ).resolves.toBeNull();
      const withSecrets = await (
        svc as never as { storeWithSecrets: (s: Row) => Promise<Row> }
      ).storeWithSecrets(store);
      expect(withSecrets).toMatchObject({ id: 's1', secrets: {} });
    });
    expect(prisma.store.findUnique).not.toHaveBeenCalled();
    expect(prisma.product.findUnique).not.toHaveBeenCalled();
    expect(prisma.storeCredential.findMany).not.toHaveBeenCalled();
  });

  it('flag OFF: Prisma path byte-identical', async () => {
    const { svc, prisma } = build(false);
    await inTenant(async () => {
      await (
        svc as never as { requireStore: (id: string) => Promise<Row> }
      ).requireStore('s1');
      await (
        svc as never as { loadProduct: (id: string) => Promise<Row | null> }
      ).loadProduct('p1');
    });
    expect(prisma.store.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.product.findUnique).toHaveBeenCalledTimes(1);
  });
});

describe('packet32-B ingestPostCreateInTx leaf', () => {
  const input = {
    orderId: 'o1',
    storeId: 's1',
    externalOrderId: 'e1',
    lastExternalStatus: 'processing',
    externalUpdatedAt: null,
    bridge: {
      discountTotal: '10.10',
      proofPatch: { gateway: 'bkash', source: 'external_store' },
    },
    attribution: {
      eventId: 'attribution_intake_o1',
      eventTimeSeconds: 1700000000,
      payload: { source: 'external_store' },
    },
  };

  function fakeTx(handler: (text: string) => Row[]) {
    const seen: string[] = [];
    return {
      seen,
      tx: {
        query: jest.fn(async (text: string) => {
          seen.push(text.replace(/\s+/g, ' ').slice(0, 60));
          return handler(text);
        }),
      },
    };
  }
  const okHandler = (text: string): Row[] =>
    text.includes('UPDATE "Order"')
      ? [
          {
            discount: '10.10',
            total: '89.90',
            paymentProof: { gateway: 'bkash' },
          },
        ]
      : [{ id: 'x' }];

  it('leg order: bridge (savepoint) -> mapping -> attribution (savepoint)', async () => {
    const { tx, seen } = fakeTx(okHandler);
    const repo = new StoresOrderSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    const out = await repo.ingestPostCreateInTx(tx, TENANT_ID, input);
    expect(out).toMatchObject({
      appliedDiscount: '10.1',
      total: '89.90',
      bridgeError: null,
      attributionError: null,
    });
    const joined = seen.join('\n');
    expect(joined.indexOf('SAVEPOINT ingest_bridge_extras')).toBeLessThan(
      joined.indexOf('UPDATE "Order"'),
    );
    expect(joined.indexOf('UPDATE "Order"')).toBeLessThan(
      joined.indexOf('INSERT INTO "StoreOrderMapping"'),
    );
    expect(joined.indexOf('INSERT INTO "StoreOrderMapping"')).toBeLessThan(
      joined.indexOf('INSERT INTO "TrackingSnapshot"'),
    );
  });

  it('bridge failure is savepoint-isolated; mapping still lands (BR-13)', async () => {
    const { tx, seen } = fakeTx((text) => {
      if (text.includes('UPDATE "Order"')) {
        throw Object.assign(new Error('boom'), { code: '22003' });
      }
      return [{ id: 'x' }];
    });
    const repo = new StoresOrderSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    const out = await repo.ingestPostCreateInTx(tx, TENANT_ID, input);
    expect(out.bridgeError).toBe('boom');
    expect(seen.join('\n')).toMatch(
      /ROLLBACK TO SAVEPOINT ingest_bridge_extras/,
    );
    expect(seen.join('\n')).toMatch(/INSERT INTO "StoreOrderMapping"/);
  });

  it('mapping 23505 propagates as P2002 (whole create rolls back)', async () => {
    const { tx } = fakeTx((text) => {
      if (text.includes('StoreOrderMapping')) {
        throw Object.assign(new Error('dup'), { code: '23505' });
      }
      return okHandler(text);
    });
    const repo = new StoresOrderSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    await expect(
      repo.ingestPostCreateInTx(tx, TENANT_ID, input),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('attribution failure swallowed after mapping', async () => {
    const { tx, seen } = fakeTx((text) => {
      if (text.includes('TrackingSnapshot')) throw new Error('ledger down');
      return okHandler(text);
    });
    const repo = new StoresOrderSyncDrizzleRepository({
      withTenant: jest.fn(),
    } as never);
    const out = await repo.ingestPostCreateInTx(tx, TENANT_ID, input);
    expect(out.attributionError).toBe('ledger down');
    expect(seen.join('\n')).toMatch(/ROLLBACK TO SAVEPOINT ingest_attribution/);
  });
});

describe('packet32-B ingest wiring', () => {
  const raw = {
    id: 'ext-1',
    status: 'processing',
    total: 250,
    currency: 'BDT',
    createdAt: '2026-09-23T13:00:00.000Z',
    items: [{ sku: 'SKU-X', qty: 1, price: 250 }],
    customer: { phone: '01700000001', name: 'Sara' },
  };
  const runs = () =>
    ({
      recordItem: jest.fn().mockResolvedValue({}),
      upsertIssue: jest.fn().mockResolvedValue({}),
    }) as never;

  it('flag ON: leaf runs inside create, no post-commit mapping leg', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (text.includes('FROM "Store"')) {
        return [
          {
            tenantId: TENANT_ID,
            id: 's1',
            kind: 'CUSTOM',
            name: 'Bridge',
            status: 'CONNECTED',
            baseUrl: null,
            shop: null,
            mediaProbeUrl: null,
          },
        ];
      }
      if (text.includes('FROM "OrderStatus"')) return [{ id: 'st1' }];
      return [];
    });
    const leafSql: string[] = [];
    const orders = {
      create: jest.fn(async (...args: unknown[]) => {
        const internal = args[4] as {
          postCreateLeaf?: (
            tx: { query: (t: string, p?: unknown[]) => Promise<Row[]> },
            tenantId: string,
            order: Row,
          ) => Promise<void>;
        };
        expect(typeof internal.postCreateLeaf).toBe('function');
        const order: Row = {
          id: 'ord-1',
          displayId: '1001',
          total: '250',
          status: { name: 'Confirmed' },
        };
        // Simulate the orders.create tx invoking the leaf.
        await internal.postCreateLeaf!(
          {
            query: async (text: string) => {
              leafSql.push(text);
              return [{ id: 'm1' }];
            },
          },
          TENANT_ID,
          order,
        );
        return order;
      }),
      fireExternalStorePurchase: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      storeOrderMapping: { create: jest.fn(), findUnique: jest.fn() },
    };
    const svc = new StoreOrderIngestService(
      prisma as never,
      orders as never,
      runs(),
      { providerFor: jest.fn() } as never,
      { storeWithSecrets: jest.fn() } as never,
      undefined,
      undefined,
      database as never,
      flags(true),
    );
    const res = await inTenant(() =>
      svc.ingest('s1', raw, { type: 'WEBHOOK', provider: 'custom' }),
    );
    expect(res).toMatchObject({ orderId: 'ord-1', created: true });
    expect(leafSql.join('\n')).toMatch(/INSERT INTO "StoreOrderMapping"/);
    // mapping written only via the leaf tx, never post-commit
    expect(
      calls.filter((c) => c.text.includes('INSERT INTO "StoreOrderMapping"')),
    ).toHaveLength(0);
    expect(prisma.storeOrderMapping.create).not.toHaveBeenCalled();
  });

  it('flag OFF: no leaf, post-commit Prisma mapping as today', async () => {
    const prisma = {
      store: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 's1', kind: 'CUSTOM', name: 'Bridge' }),
      },
      storeOrderMapping: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
      storeOrderStatusMap: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ internalStatusName: 'Confirmed' }),
      },
      orderStatus: { findFirst: jest.fn().mockResolvedValue({ id: 'st1' }) },
      storeSkuMapping: { findUnique: jest.fn().mockResolvedValue(null) },
      productVariant: { findFirst: jest.fn().mockResolvedValue(null) },
      product: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      order: { findUnique: jest.fn(), update: jest.fn() },
    };
    const orders = {
      create: jest.fn().mockResolvedValue({
        id: 'ord-1',
        total: 250,
        status: { name: 'Confirmed' },
      }),
      fireExternalStorePurchase: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new StoreOrderIngestService(
      prisma as never,
      orders as never,
      runs(),
      { providerFor: jest.fn() } as never,
      { storeWithSecrets: jest.fn() } as never,
    );
    const res = await svc.ingest('s1', raw, { type: 'WEBHOOK' });
    expect(res.created).toBe(true);
    const internal = orders.create.mock.calls[0][4] as Row;
    expect(internal.postCreateLeaf).toBeUndefined();
    expect(prisma.storeOrderMapping.create).toHaveBeenCalledTimes(1);
  });
});
