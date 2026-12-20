import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext('tenant-1');
/**
 * Ownership/override + product-sync engine suite — central-commerce §8.3,
 * §8.8, §8.11 Table B, BR-02/BR-03/BR-04/BR-05/BR-09/BR-22/BR-23/BR-26 (P4).
 *
 * - external-only change preserved across three sync cycles with a
 *   zero-provider-call assertion (no push over drifted external)
 * - conflict detection (both changed → CONFLICT, no push)
 * - Force EcoMate Value success + audit (actor + prev external + baseline)
 * - Keep External rebase followed by a later EcoMate edit being pushed
 * - first-contact adopt_existing for pre-existing external products
 * - unpublish/assignment-OFF → draft, never delete; capability-gated
 *   deletion only from the hard-delete path (BR-09)
 * - combos skipped (BR-22), cost never pushed (BR-23), MISSING_SKU gate
 * - override guard: sync/retry paths never resolve (BR-26)
 */
import { FakeProvider } from '../../providers/__tests__/fake.provider';
import { FieldOwnershipService } from '../../distribution/field-ownership.service';
import { StoreAvailabilityService } from '../../distribution/store-availability.service';
import { DistributionService } from '../../distribution/distribution.service';
import { SyncRunService } from '../sync-run.service';
import { CategorySyncService } from '../category-sync.service';
import { ProductSyncService } from '../product-sync.service';
import { PushMediaService } from '../push-media.service';
import { TenantRegistryService } from '../../../tenancy/tenant-registry.service';
import { WooCommerceProvider } from '../../providers/woocommerce.provider';
import { MockFetch, buildStoreUnit, jsonResponse } from '../../providers/__tests__/fixtures';
import { ProductsService } from '../../../products/products.service';
import { hashFieldValue } from '../../providers/field-snapshot';
import { ProviderErrorCategory } from '../../../marketing/ad-provider.adapter';
import { runWithTenant } from '../../../tenancy/tenant-context';

const STORE_ID = 'store-1';
const PRODUCT_ID = 'prod-1';
const TENANT_ID = 'tenant-1';
const TENANT_SLUG = 'features-test-store';
const MEDIA_DOMAIN_CONFIG = {
  primaryDomain: 'staging.faah.net',
  baseDomains: ['staging.faah.net', 'staging.ecomate.bd'],
  customDomainCname: 'cname.staging.faah.net',
  allowExternalFallback: false,
};
const absMedia = (path: string) => `https://${TENANT_SLUG}.staging.faah.net${path}`;
/**
 * Signed-URL stand-in (Slice 2): relative entries are minted into a
 * signed URL, never absolutized as a public /uploads/ URL.
 */
const SIGNED = (path: string) => `https://signed.example.test${path}?sig=fake`;
const mockStorage = () => ({
  signStoredUrls: jest.fn(async (urls: string[]) =>
          urls.map((url) => ({ signed: `https://signed.example.test${url}?sig=fake` })),
        ),
});

function mockPrisma() {
  const fieldStates = new Map<string, any>();
  const productMappings = new Map<string, any>();
  const categoryMappings = new Map<string, any>();
  const mediaMappings = new Map<string, any>();
  const variantMappings = new Map<string, any>();
  const skuMappings = new Map<string, any>();
  const issues: any[] = [];
  const items: any[] = [];
  const attempts: any[] = [];
  let runSeq = 0;

  const prisma: any = {
    store: {
      findUnique: jest.fn(async () => ({ id: STORE_ID, kind: 'WOOCOMMERCE', name: 'Woo', settings: {} })),
      findMany: jest.fn(async () => []),
    },
    storeCredential: { findMany: jest.fn(async () => []) },
    product: { findUnique: jest.fn() },
    // Deep-load reads variant attribute links as their own SQL table;
    // derive them from the staged product fixture's nested variants.
    productVariant: {
      // Deep-load reads variants as their own SQL table; derive rows
      // from the staged product fixture (pool rows would duplicate
      // across pushes).
      findMany: jest.fn(async ({ where }: any = {}) => {
        const p: any = await prisma.product.findUnique({ where: { id: PRODUCT_ID } });
        const rows = (p?.variants ?? []).map((v: any) => ({ productId: PRODUCT_ID, ...v }));
        return rows.filter((v: any) =>
          ['id', 'sku', 'productId'].every(
            (k) => where?.[k] === undefined || String(v[k]) === String(where[k]),
          ),
        );
      }),
    },
    productVariantAttributeValue: {
      findMany: jest.fn(async () => {
        const p: any = await prisma.product.findUnique({ where: { id: PRODUCT_ID } });
        return (p?.variants ?? []).flatMap((v: any) =>
          (v.attributeValues ?? []).map((av: any) => ({
            id: `${v.id}:${av.attributeValueId}`,
            variantId: v.id,
            attributeValueId: av.attributeValueId,
          })),
        );
      }),
    },
    category: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    productStoreAssignment: { findMany: jest.fn(async () => []) },
    storeAvailabilityRule: { findMany: jest.fn(async () => []) },
    productStoreFieldState: {
      findMany: jest.fn(async ({ where }: any) => {
        const all = [...fieldStates.values()];
        return all.filter((s) => (!where?.storeId || s.storeId === where.storeId) && (!where?.productId || s.productId === where.productId));
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where?.storeId_productId_field ?? where;
        return (k ? fieldStates.get(`${k.storeId}:${k.productId}:${k.field}`) : null) ?? null;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const k = where.storeId_productId_field ?? where;
        const key = `${k.storeId}:${k.productId}:${k.field}`;
        const next = { ...(fieldStates.get(key) ?? {}), ...create, ...update };
        fieldStates.set(key, next);
        return next;
      }),
    },
    storeProductMapping: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where?.storeId_productId ?? where;
        return (k ? productMappings.get(`${k.storeId}:${k.productId}`) : null) ?? null;
      }),
      upsert: jest.fn(async ({ create, update }: any) => {
        const key = `${create.storeId}:${create.productId}`;
        const row = { ...(productMappings.get(key) ?? {}), ...create, ...update };
        productMappings.set(key, row);
        return row;
      }),
      create: jest.fn(async ({ data }: any) => {
        // Real uniques: (storeId, productId) + (storeId, externalId).
        for (const v of productMappings.values()) {
          if (
            (v.storeId === data.storeId && v.productId === data.productId) ||
            (v.storeId === data.storeId && v.externalId === data.externalId)
          ) {
            throw { code: 'P2002' };
          }
        }
        const row = { id: `map-${productMappings.size + 1}`, ...data };
        productMappings.set(`${data.storeId}:${data.productId}`, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        for (const [k, v] of productMappings) {
          if (v.id === where.id) {
            for (const other of productMappings.values()) {
              if (other.id !== v.id && other.storeId === v.storeId && other.externalId === data.externalId) {
                throw { code: 'P2002' };
              }
            }
            const row = { ...v, ...data };
            productMappings.set(k, row);
            return row;
          }
        }
        throw { code: 'P2025' };
      }),
      delete: jest.fn(async ({ where }: any) => {
        for (const [k, v] of productMappings) {
          if (v.id === where.id) {
            productMappings.delete(k);
            return v;
          }
        }
        return null;
      }),
    },
    storeCategoryMapping: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where?.storeId_categoryId ?? where;
        return (k ? categoryMappings.get(`${k.storeId}:${k.categoryId}`) : null) ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `cat-${categoryMappings.size + 1}`, ...data };
        categoryMappings.set(`${data.storeId}:${data.categoryId}`, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      upsert: jest.fn(async ({ create, update }: any) => {
        const key = `${create.storeId}:${create.categoryId}`;
        const row = { ...(categoryMappings.get(key) ?? {}), ...create, ...update };
        categoryMappings.set(key, row);
        return row;
      }),
    },
    storeMediaMapping: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `med-${mediaMappings.size + 1}`, ...data };
        mediaMappings.set(`${data.storeId}:${data.mediaKey}`, row);
        return row;
      }),
    },
    storeVariantMapping: {
      findMany: jest.fn(async ({ where }: any) => {
        const all = [...variantMappings.values()];
        const ids = where?.variantId?.in as string[] | undefined;
        return all.filter(
          (m) =>
            (!where?.storeId || m.storeId === where.storeId) &&
            (!ids || ids.includes(m.variantId)),
        );
      }),
      upsert: jest.fn(async ({ create, update }: any) => {
        const key = `${create.storeId}:${create.variantId}`;
        const row = {
          ...(variantMappings.get(key) ?? {}),
          id: variantMappings.get(key)?.id ?? `var-${variantMappings.size + 1}`,
          ...create,
          ...update,
        };
        variantMappings.set(key, row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        let count = 0;
        for (const [k, v] of variantMappings) {
          if (
            (!where?.storeId || v.storeId === where.storeId) &&
            (!where?.productId || v.productId === where.productId)
          ) {
            variantMappings.delete(k);
            count += 1;
          }
        }
        return { count };
      }),
    },
    storeSkuMapping: {
      upsert: jest.fn(async ({ create }: any) => {
        skuMappings.set(`${create.storeId}:${create.sku}`, create);
        return create;
      }),
    },
    syncRun: {
      create: jest.fn(async ({ data }: any) => ({ id: `run-${++runSeq}`, ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
    },
    syncRunItem: { create: jest.fn(async ({ data }: any) => { items.push(data); return data; }), findMany: jest.fn(async () => []) },
    syncAttempt: { create: jest.fn(async ({ data }: any) => { attempts.push(data); return data; }), count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
    storeSyncIssue: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => { issues.push(data); return data; }),
      update: jest.fn(async ({ data }: any) => data),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => issues),
    },
  };
  return { prisma, fieldStates, productMappings, variantMappings, issues, items, attempts };
}

function ecoProduct(overrides: Record<string, unknown> = {}) {
  return {
    id: PRODUCT_ID,
    name: 'Eco Tee',
    slug: 'eco-tee',
    type: 'simple',
    description: 'Full',
    shortDesc: 'Short',
    basePrice: '100' as unknown,
    salePrice: null,
    sku: 'ECO-TEE-1',
    isActive: true,
    status: 'active',
    categoryId: null,
    brandId: null,
    brand: null,
    tags: [],
    productTags: [],
    images: [],
    seoMeta: {},
    variants: [],
    productCategories: [],
    ...overrides,
  };
}

function setup(ecoOverrides: Record<string, unknown> = {}, seedRemote: Record<string, unknown> | null = { name: 'Eco Tee' }, stockStatus?: any) {
  const { prisma, fieldStates, productMappings, variantMappings, issues, items, attempts } = mockPrisma();
  const fake = new FakeProvider();
  (prisma.product.findUnique as jest.Mock).mockResolvedValue(ecoProduct(ecoOverrides));
  const registry: any = { providerFor: () => fake };
  const runs = new SyncRunService(undefined, undefined, attachSqlFake(prisma) as never);
  const svc = new ProductSyncService(registry, new FieldOwnershipService(), new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never), runs, new CategorySyncService(runs, attachSqlFake(prisma) as never), undefined, stockStatus, undefined, attachSqlFake(prisma) as never);
  const runId = 'run-1';
  if (seedRemote) {
    fake.directSeed('remote-1', { sku: 'ECO-TEE-1', ...(seedRemote as Record<string, unknown>) }, 'IN_STOCK', 'draft');
    productMappings.set(`${STORE_ID}:${PRODUCT_ID}`, { id: 'map-1', storeId: STORE_ID, productId: PRODUCT_ID, externalId: 'remote-1' });
  }
  const upsertsBefore = () => fake.calls.filter((c) => c.method === 'upsertProduct').length;
  return { prisma, fake, svc, runId, fieldStates, productMappings, variantMappings, issues, items, upsertsBefore };
}

/** setup() + PushMediaService wired (9th ctor arg), store carrying its
 * tenant id, registry seeded with the tenant's slug. */
function setupWithMedia(
  ecoOverrides: Record<string, unknown> = {},
  seedRemote: Record<string, unknown> | null = null,
  opts: { headOk?: (url: string) => boolean; seedRegistry?: boolean } = {},
) {
  const { prisma, fieldStates, productMappings, issues, items, attempts } = mockPrisma();
  const fake = new FakeProvider();
  (prisma.product.findUnique as jest.Mock).mockResolvedValue(ecoProduct(ecoOverrides));
  (prisma.store.findUnique as jest.Mock).mockResolvedValue({
    id: STORE_ID, kind: 'WOOCOMMERCE', name: 'Woo', settings: {}, tenantId: TENANT_ID,
  });
  const registry = new TenantRegistryService();
  registry.setDomainConfig(MEDIA_DOMAIN_CONFIG);
  if (opts.seedRegistry !== false) {
    registry.replace([
      { id: TENANT_ID, slug: TENANT_SLUG, status: 'ACTIVE', hosts: [`${TENANT_SLUG}.staging.faah.net`] },
    ]);
  }
  const head = jest.fn(async (url: string) => {
    if (opts.headOk && !opts.headOk(url)) throw new Error('Remote server responded 404');
    return { statusCode: 200, contentType: 'image/jpeg', finalUrl: url };
  });
  const runs = new SyncRunService(undefined, undefined, attachSqlFake(prisma) as never);
  const pushMedia = new PushMediaService(
      registry,
      runs,
      { head } as any,
      mockStorage() as any,
    );
  const registrySvc: any = { providerFor: () => fake };
  const svc = new ProductSyncService(registrySvc, new FieldOwnershipService(), new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never), runs, new CategorySyncService(runs, attachSqlFake(prisma) as never), undefined, undefined, pushMedia, attachSqlFake(prisma) as never);
  const runId = 'run-1';
  if (seedRemote) {
    fake.directSeed('remote-1', { sku: 'ECO-TEE-1', ...(seedRemote as Record<string, unknown>) }, 'IN_STOCK', 'draft');
    productMappings.set(`${STORE_ID}:${PRODUCT_ID}`, { id: 'map-1', storeId: STORE_ID, productId: PRODUCT_ID, externalId: 'remote-1' });
  }
  return { prisma, fake, svc, runId, fieldStates, productMappings, issues, items, attempts, head };
}

describe('product sync engine (P4)', () => {
  it('create path pushes all matrix fields and writes ECOMATE baselines', async () => {
    const { svc, runId, fake, fieldStates } = setup({}, null);
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.productCount()).toBe(1);
    expect(res.pushed.length).toBeGreaterThan(10);
    expect(res.preserved).toEqual([]);
    // Cost never pushed even though the matrix row exists (BR-23).
    const created = fake.findBySku('ECO-TEE-1');
    expect(created?.fields.costPrice).toBeUndefined();
    const nameState = fieldStates.get(`${STORE_ID}:${PRODUCT_ID}:name`);
    expect(nameState).toMatchObject({ ownership: 'ECOMATE' });
    expect(nameState.baselineHash).toBe(hashFieldValue('Eco Tee'));
  });

  it('MISSING_SKU blocks distribution with zero provider calls', async () => {
    const { svc, runId, fake, issues } = setup({ sku: null }, null);
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(res.skipped).toEqual(['missing-sku']);
    expect(fake.calls).toHaveLength(0);
    expect(issues.some((i) => i.code === 'MISSING_SKU')).toBe(true);
  });

  it('variant attribute names ride the variants payload (routing-only, ownership untouched)', async () => {
    const { svc, runId, fake, prisma, productMappings } = setup(
      {
        type: 'variable',
        sku: 'VAR-P',
        variants: [
          {
            id: 'v1',
            sku: 'V-1',
            price: '10',
            salePrice: null,
            isActive: true,
            attributeValues: [{ attributeValueId: 'av-size-m' }],
          },
        ],
      },
      null,
    );
    (prisma as any).attributeValue = {
      findMany: jest.fn(async () => [
        { id: 'av-size-m', value: 'M', attribute: { name: 'Size' }, attributeName: 'Size' },
      ]),
    };
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    const ref = (productMappings.get(`${STORE_ID}:${PRODUCT_ID}`) as any)?.externalId;
    const fields = fake.getProduct(ref)?.fields as any;
    expect(fields.variants).toEqual([
      expect.objectContaining({ sku: 'V-1', attributes: { Size: 'M' } }),
    ]);
  });

  it('fresh mapping kicks a first stock evaluation (mapping-created notify)', async () => {
    const stockStatus = { notifyStockChanged: jest.fn().mockResolvedValue(undefined) };
    const { svc, runId } = setup({}, null, stockStatus);
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(stockStatus.notifyStockChanged).toHaveBeenCalledTimes(1);
    expect(stockStatus.notifyStockChanged).toHaveBeenCalledWith(PRODUCT_ID, null, 'mapping-created');
  });

  it('passing the SKU gate auto-resolves a stale MISSING_SKU issue', async () => {
    const { svc, runId, prisma } = setup({}, null);
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(prisma.storeSyncIssue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          storeId: STORE_ID,
          code: 'MISSING_SKU',
          objectKey: `product:${PRODUCT_ID}`,
          status: 'OPEN',
        }),
      }),
    );
  });

  it('combos are skipped with reason, never fabricated (BR-22)', async () => {
    const { svc, runId, fake, issues } = setup({ type: 'combo' }, null);
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.productCount()).toBe(0);
    expect(res.skipped).toEqual(['combo']);
    expect(issues.some((i) => i.code === 'COMBO_SKIPPED')).toBe(true);
  });

  it('external-only edit preserved across THREE cycles with zero upsert calls (BR-02)', async () => {
    const { svc, runId, fake, upsertsBefore } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet: ECOMATE baselines
    const base = upsertsBefore();
    // Store operator renames remotely between syncs.
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    for (let cycle = 0; cycle < 3; cycle++) {
      const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
      expect(res.preserved).toContain('name');
      expect(res.pushed).not.toContain('name');
    }
    expect(upsertsBefore()).toBe(base);
    const remote = fake.getProduct('remote-1')!;
    expect(remote.fields.name).toBe('Store Local Name');
  });

  it('conflict (both changed) marks CONFLICT and never pushes (BR-03)', async () => {
    const { prisma, svc, runId, fake } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet: ECOMATE baselines
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(ecoProduct({ name: 'Eco Tee v2' }));
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(res.preserved).toContain('name');
    expect(res.pushed).not.toContain('name');
    const states = await prisma.productStoreFieldState.findMany({ where: { storeId: STORE_ID, productId: PRODUCT_ID } });
    expect(states.find((s: any) => s.field === 'name')?.ownership).toBe('CONFLICT');
    expect(fake.getProduct('remote-1')!.fields.name).toBe('Store Local Name');
  });

  it('Force EcoMate Value pushes + audits actor/prev-external/prev-baseline (BR-04)', async () => {
    const { svc, fake, prisma, items } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet baselines
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    const before = await prisma.productStoreFieldState.findUnique({
      where: { storeId_productId_field: { storeId: STORE_ID, productId: PRODUCT_ID, field: 'name' } },
    });
    const out = await svc.forceEcoMateValue(STORE_ID, PRODUCT_ID, ['name'], 'actor-1');
    expect(out.results).toEqual([{ field: 'name', ok: true }]);
    expect(fake.getProduct('remote-1')!.fields.name).toBe('Eco Tee');
    const audit = items.find((i: any) => String(i.reason ?? '').startsWith('override:reset'));
    expect(audit).toBeDefined();
    expect(String(audit.reason)).toMatch(/actor=actor-1/);
    expect(String(audit.reason)).toMatch(/prevExternal=[0-9a-f]{64}/);
    expect(String(audit.reason)).toMatch(new RegExp(`prevBaseline=${before.baselineHash}`));
  });

  it('Keep External rebase allows a LATER EcoMate edit to push (BR-04 rebase)', async () => {
    const { prisma, svc, fake } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet baselines
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    await svc.keepExternalValue(STORE_ID, PRODUCT_ID, ['name'], 'actor-1');
    // EcoMate edits afterwards → pushed normally (field not frozen).
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(ecoProduct({ name: 'Eco Tee v3' }));
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-2');
    expect(res.pushed).toContain('name');
    expect(fake.getProduct('remote-1')!.fields.name).toBe('Eco Tee v3');
  });

  it('first contact adopts pre-existing external values as baseline (BR-05)', async () => {
    const { prisma, fieldStates } = mockPrisma();
    const fake = new FakeProvider();
    fake.directSeed('woo-9', { sku: 'ECO-TEE-1', name: 'Pre-existing Store Name' }, 'IN_STOCK', 'published');
    (fake as any).findBySku = async (_store: unknown, sku: string) => {
      const found = fake.findBySku(sku);
      return found ? { providerId: 'woo-9' } : null;
    };
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(ecoProduct());
    const registry: any = { providerFor: () => fake };
    const runs = new SyncRunService(undefined, undefined, attachSqlFake(prisma) as never);
    const svc = new ProductSyncService(registry, new FieldOwnershipService(), new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never), runs, new CategorySyncService(runs, attachSqlFake(prisma) as never), undefined, undefined, undefined, attachSqlFake(prisma) as never);
    const before = fake.calls.filter((c) => c.method === 'upsertProduct').length;
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    // Adopted, not overwritten: zero upserts over the adopted name.
    expect(fake.calls.filter((c) => c.method === 'upsertProduct').length).toBe(before);
    expect(fake.getProduct('woo-9')!.fields.name).toBe('Pre-existing Store Name');
    expect(fieldStates.get(`${STORE_ID}:${PRODUCT_ID}:name`)?.ownership).toBe('EXTERNAL');
  });

  it('unpublish / assignment-OFF moves remote to draft and never deletes (§8.8)', async () => {
    const { prisma, svc, runId, fake, productMappings } = setup({ isActive: false });
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.getProduct('remote-1')!.publication).toBe('draft');
    expect(fake.productCount()).toBe(1);
    expect(productMappings.size).toBe(1);
    expect(fake.calls.some((c) => c.method === 'deleteProduct')).toBe(false);
  });

  it('delete:false retains remote + MANUAL_ACTION_REQUIRED (BR-09)', async () => {
    const { svc, fake } = setup();
    (fake as any).declaredCapabilities = { ...fake.declaredCapabilities, delete: false };
    const out = await svc.deleteRemote(STORE_ID, PRODUCT_ID);
    expect(out.deleted).toBe(false);
    expect(out.reason).toMatch(/MANUAL_ACTION_REQUIRED/);
    expect(fake.productCount()).toBe(1);
  });

  it('delete:true removes remote + mapping from the hard-delete path only', async () => {
    const { svc, fake, productMappings } = setup();
    const out = await svc.deleteRemote(STORE_ID, PRODUCT_ID);
    expect(out).toEqual({ deleted: true, reason: 'deleted' });
    expect(fake.productCount()).toBe(0);
    expect(productMappings.size).toBe(0);
  });

  it('NATIVE store is rejected (BR-20)', async () => {
    const { prisma, svc, runId } = setup();
    (prisma.store.findUnique as jest.Mock).mockResolvedValue({ id: STORE_ID, kind: 'NATIVE', name: 'Native', settings: {} });
    await expect(svc.syncProduct(STORE_ID, PRODUCT_ID, runId)).rejects.toThrow(/BR-20/);
  });

  it('override guard: retry records attempts but never resolves ownership (BR-26)', async () => {
    const { prisma, svc, runId, fake } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet baselines
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    const states = await prisma.productStoreFieldState.findMany({ where: { storeId: STORE_ID, productId: PRODUCT_ID } });
    // Re-running sync (the retry/reconcile path) keeps the drift — nothing flips back.
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-retry');
    const after = await prisma.productStoreFieldState.findMany({ where: { storeId: STORE_ID, productId: PRODUCT_ID } });
    expect(after.find((s: any) => s.field === 'name')?.ownership).toBe(
      states.find((s: any) => s.field === 'name')?.ownership,
    );
    expect(fake.getProduct('remote-1')!.fields.name).toBe('Store Local Name');
  });

  it('reset-all only touches drifted fields', async () => {
    const { svc, fake } = setup();
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet baselines
    fake.getProduct('remote-1')!.fields.name = 'Store Local Name';
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    const out = await svc.resetAll(STORE_ID, PRODUCT_ID, 'actor-1');
    expect(out.results.some((r) => r.field === 'name' && r.ok)).toBe(true);
    expect(fake.getProduct('remote-1')!.fields.name).toBe('Eco Tee');
  });
});

describe('push media (P0)', () => {
  it('relative images push as signed URLs, baselines + ensureMedia too', async () => {
    const { svc, runId, fake, fieldStates, head } = setupWithMedia(
      { images: ['/uploads/a.jpg', '/uploads/b.jpg'] },
      null,
    );
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    const created = fake.findBySku('ECO-TEE-1');
    expect(created?.fields.primaryImage).toBe(SIGNED('/uploads/a.jpg'));
    expect(created?.fields.galleryImages).toEqual([SIGNED('/uploads/b.jpg')]);
    // Baselines are computed from the transformed (absolute) values.
    expect(fieldStates.get(`${STORE_ID}:${PRODUCT_ID}:primaryImage`)?.baselineHash)
      .toBe(hashFieldValue(SIGNED('/uploads/a.jpg')));
    // ensureMedia received absolute srcs, never the raw relative paths.
    const mediaCalls = fake.calls.filter((c) => c.method === 'ensureMedia');
    expect(mediaCalls).toHaveLength(1);
    expect((mediaCalls[0].detail as any).srcs).toEqual([
      SIGNED('/uploads/a.jpg'),
      SIGNED('/uploads/b.jpg'),
    ]);
    expect(head).toHaveBeenCalledWith(SIGNED('/uploads/a.jpg'), expect.anything());
    expect(head).toHaveBeenCalledWith(SIGNED('/uploads/b.jpg'), expect.anything());
  });

  it('absolute R2 URLs pass through untouched', async () => {
    const r2 = 'https://bucket.r2.dev/x.jpg';
    const { svc, runId, fake, head } = setupWithMedia({ images: [r2] }, null);
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.findBySku('ECO-TEE-1')?.fields.primaryImage).toBe(r2);
    expect(head).toHaveBeenCalledWith(r2, expect.anything());
  });

  it('HEAD-fail image → MEDIA_UNREACHABLE issue + product still pushes, imageless', async () => {
    const { svc, runId, fake, issues, items } = setupWithMedia(
      { images: ['/uploads/a.jpg'] },
      null,
      { headOk: () => false },
    );
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.productCount()).toBe(1);
    expect(res.pushed).toContain('name');
    const created = fake.findBySku('ECO-TEE-1');
    expect(created?.fields.primaryImage).toBeNull();
    expect(created?.fields.galleryImages).toEqual([]);
    expect(issues.some((i) => i.code === 'MEDIA_UNREACHABLE')).toBe(true);
    const skipped = items.find(
      (i: any) => i.objectType === 'MEDIA' && i.status === 'SKIPPED' && String(i.reason).includes('MEDIA_UNREACHABLE'),
    );
    expect(skipped).toBeDefined();
  });

  it('unparseable entry dropped with MEDIA_URL_INVALID; the valid image still pushes', async () => {
    const { svc, runId, fake, issues } = setupWithMedia(
      { images: ['not-a-url', '/uploads/ok.jpg'] },
      null,
    );
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.findBySku('ECO-TEE-1')?.fields.primaryImage).toBe(SIGNED('/uploads/ok.jpg'));
    expect(issues.some((i) => i.code === 'MEDIA_URL_INVALID')).toBe(true);
  });

  it('no canonical domain → relative dropped + MEDIA_ORIGIN_UNRESOLVED, absolute still pushed', async () => {
    const cdn = 'https://cdn.example.com/b.jpg';
    const { svc, runId, fake, issues, head } = setupWithMedia(
      { images: ['/uploads/a.jpg', cdn] },
      null,
      { seedRegistry: false },
    );
    await runWithTenant({ tenantId: TENANT_ID, slug: 'queue' } as never, () =>
      svc.syncProduct(STORE_ID, PRODUCT_ID, runId),
    );
    // The relative entry is gone, so the absolute one becomes primary.
    expect(fake.findBySku('ECO-TEE-1')?.fields.primaryImage).toBe(cdn);
    expect(issues.some((i) => i.code === 'MEDIA_ORIGIN_UNRESOLVED')).toBe(true);
    expect(head).toHaveBeenCalledTimes(1);
    expect(head).toHaveBeenCalledWith(cdn, expect.anything());
  });

  it('Force EcoMate Value on primaryImage pushes the signed URL (override path)', async () => {
    const { svc, fake } = setupWithMedia(
      { images: ['/uploads/a.jpg'] },
      { name: 'Eco Tee' },
    );
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // quiet baselines
    const out = await svc.forceEcoMateValue(STORE_ID, PRODUCT_ID, ['primaryImage'], 'actor-1');
    expect(out.results).toEqual([{ field: 'primaryImage', ok: true }]);
    expect(fake.getProduct('remote-1')!.fields.primaryImage).toBe(SIGNED('/uploads/a.jpg'));
  });

  it('media capability off → no HEAD calls, no image fields pushed', async () => {
    const { svc, runId, fake, head } = setupWithMedia({ images: ['/uploads/a.jpg'] }, null);
    (fake as any).declaredCapabilities = { ...fake.declaredCapabilities, media: false };
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(head).not.toHaveBeenCalled();
    expect(fake.findBySku('ECO-TEE-1')?.fields.primaryImage).toBeUndefined();
  });
});

describe('variable variant images (GAP 3, 2026-11-25)', () => {
  const SIZE_ROWS = [
    { id: 'av-size-s', value: 'S', attribute: { name: 'Size' }, attributeName: 'Size' },
    { id: 'av-size-m', value: 'M', attribute: { name: 'Size' }, attributeName: 'Size' },
  ];

  function variableWithImages(variants: Array<Record<string, unknown>>) {
    return {
      type: 'variable',
      sku: 'VAR-TEST-001',
      name: 'Variable Push Test',
      variants,
    };
  }

  function sizeVariant(id: string, sku: string, price: string, image: string | null) {
    return {
      id,
      sku,
      price,
      salePrice: null,
      isActive: true,
      attributeValues: [{ attributeValueId: `av-size-${sku.endsWith('-S') ? 's' : 'm'}` }],
      image,
      images: image ? [image] : [],
    };
  }

  it('variant images push as signed URLs, distinct per variant', async () => {
    const { svc, runId, fake, prisma, head } = setupWithMedia(
      variableWithImages([
        sizeVariant('v1', 'VAR-TEST-S', '100', '/uploads/var-s.jpg'),
        sizeVariant('v2', 'VAR-TEST-M', '120', '/uploads/var-m.jpg'),
      ]),
      null,
    );
    (prisma as any).attributeValue = { findMany: jest.fn(async () => SIZE_ROWS) };
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    const created = fake.findBySku('VAR-TEST-001')!;
    // The REAL pushed values live on the variant slots (syncVariants),
    // not the inert `variants` field value.
    expect(created.variants.get('VAR-TEST-S')?.data).toMatchObject({
      attributes: { Size: 'S' },
      image: SIGNED('/uploads/var-s.jpg'),
    });
    expect(created.variants.get('VAR-TEST-M')?.data).toMatchObject({
      attributes: { Size: 'M' },
      image: SIGNED('/uploads/var-m.jpg'),
    });
    expect(head).toHaveBeenCalledWith(SIGNED('/uploads/var-s.jpg'), expect.anything());
    expect(head).toHaveBeenCalledWith(SIGNED('/uploads/var-m.jpg'), expect.anything());
  });

  it('HEAD-fail variant image → VARIANT_MEDIA_UNREACHABLE + variation pushes imageless, other variant keeps its image', async () => {
    const { svc, runId, fake, prisma, issues, items } = setupWithMedia(
      variableWithImages([
        sizeVariant('v1', 'VAR-TEST-S', '100', '/uploads/var-s.jpg'),
        sizeVariant('v2', 'VAR-TEST-M', '120', '/uploads/var-m.jpg'),
      ]),
      null,
      { headOk: (url: string) => !url.includes('var-m.jpg') },
    );
    (prisma as any).attributeValue = { findMany: jest.fn(async () => SIZE_ROWS) };
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    expect(fake.productCount()).toBe(1);
    expect(res.pushed).toContain('name');
    const created = fake.findBySku('VAR-TEST-001')!;
    expect(created.variants.get('VAR-TEST-S')?.data.image).toBe(SIGNED('/uploads/var-s.jpg'));
    expect(created.variants.get('VAR-TEST-M')?.data).not.toHaveProperty('image');
    expect(issues.some((i) => i.code === 'VARIANT_MEDIA_UNREACHABLE')).toBe(true);
    const skipped = items.find(
      (i: any) =>
        i.objectType === 'MEDIA' &&
        i.status === 'SKIPPED' &&
        String(i.reason).includes('VARIANT_MEDIA_UNREACHABLE') &&
        String(i.reason).includes('VAR-TEST-M'),
    );
    expect(skipped).toBeDefined();
  });

  it('variant without an image pushes with no image key', async () => {
    const { svc, runId, fake, prisma } = setupWithMedia(
      variableWithImages([sizeVariant('v1', 'VAR-TEST-S', '100', null)]),
      null,
    );
    (prisma as any).attributeValue = { findMany: jest.fn(async () => SIZE_ROWS) };
    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    const created = fake.findBySku('VAR-TEST-001')!;
    expect(created.variants.get('VAR-TEST-S')?.data).not.toHaveProperty('image');
  });
});

/**
 * Variant-image staleness repair (2026-11-25). The live failure: VAR-TEST-001
 * S was first pushed with a broken webp, its image was replaced in EcoMate,
 * but every re-push re-sent the stale primary because the admin save wrote
 * only `images` and the push reads `image` first. This suite proves the
 * whole chain with the REAL WooCommerceProvider against a fake Woo
 * (request-body assertions): first push sends the stale file, an
 * images-only updateVariant heals the stored row, and the re-push PUT
 * carries the new image — with the old filename in no request body.
 */
describe('variant image staleness repair (2026-11-25)', () => {
  const OLD_IMG = '/uploads/var-s-old.webp';
  const NEW_IMG = '/uploads/var-s-new.jpg';
  const SIZE_ROWS = [
    { id: 'av-size-s', value: 'S', attribute: { name: 'Size' }, attributeName: 'Size' },
  ];

  /** Minimal fake Woo: product create/update + variation create/update. */
  function fakeWooReal() {
    const mock = new MockFetch();
    const variations = new Map<string, Record<string, unknown>>();
    let varSeq = 300;
    mock.onAll((url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/products?sku=')) return jsonResponse(200, []);
      const varMatch = /\/products\/(\d+)\/variations(?:\/(\d+))?$/.exec(url);
      if (varMatch) {
        const vid = varMatch[2];
        if (method === 'POST' && !vid) {
          varSeq += 1;
          const id = String(varSeq);
          variations.set(id, JSON.parse((init?.body as string) ?? '{}'));
          return jsonResponse(201, { id: Number(id) });
        }
        if (method === 'PUT' && vid) {
          if (!variations.has(vid)) {
            return jsonResponse(404, { code: 'rest_post_invalid_id', message: 'Invalid post ID.' });
          }
          variations.set(vid, JSON.parse((init?.body as string) ?? '{}'));
          return jsonResponse(200, { id: Number(vid) });
        }
        return jsonResponse(405, { code: 'rest_method_not_allowed' });
      }
      if (url.endsWith('/products') && method === 'POST') {
        return jsonResponse(201, { id: 200 });
      }
      if (/\/products\/\d+$/.test(url) && method === 'PUT') {
        return jsonResponse(200, { id: 200 });
      }
      if (/\/products\/\d+$/.test(url) && method === 'GET') {
        // The remote product EXISTS on re-push (readProductFields) —
        // without this the 404 routed sync into remote-deleted
        // recovery, which now correctly resets variant mappings and
        // re-creates variations instead of PUTting them.
        return jsonResponse(200, {
          id: 200,
          name: 'Variable Push Test',
          slug: 'variable-push-test',
          sku: 'VAR-TEST-001',
          type: 'variable',
          status: 'publish',
          description: 'Full',
          short_description: 'Short',
          regular_price: '100',
          sale_price: '',
          images: [],
          categories: [],
          tags: [],
          attributes: [],
        });
      }
      return jsonResponse(404, { message: 'no mock' });
    });
    return mock;
  }

  function variationBodies(mock: MockFetch, method: string): Record<string, unknown>[] {
    const pattern = method === 'POST' ? /\/variations$/ : /\/variations\/\d+$/;
    return mock.calls
      .filter((c) => (c.init as any)?.method === method && pattern.test(c.url))
      .map((c) => JSON.parse(String((c.init as any)?.body ?? '{}')));
  }

  function setupStaleChain() {
    const { prisma, fieldStates, productMappings, issues, items, attempts } = mockPrisma();
    // Mutable product row shared by ProductsService + ProductSyncService,
    // so the updateVariant write is what the later syncProduct reads.
    const variant: any = {
      id: 'v1',
      productId: PRODUCT_ID,
      sku: 'VAR-TEST-S',
      price: '100',
      salePrice: null,
      isActive: true,
      managedStockQuantity: 10,
      attributeValues: [{ attributeValueId: 'av-size-s' }],
      image: OLD_IMG,
      images: [NEW_IMG],
    };
    const product: any = {
      id: PRODUCT_ID,
      name: 'Variable Push Test',
      slug: 'variable-push-test',
      type: 'variable',
      description: 'Full',
      shortDesc: 'Short',
      basePrice: '100',
      salePrice: null,
      sku: 'VAR-TEST-001',
      isActive: true,
      status: 'active',
      categoryId: null,
      brandId: null,
      brand: null,
      tags: [],
      productTags: [],
      images: [],
      seoMeta: {},
      variants: [variant],
      productCategories: [],
    };
    (prisma.product.findUnique as jest.Mock).mockImplementation(async () => product);
    // This file's mockPrisma defines only product.findUnique — the
    // updateVariant path also needs findFirst/update (syncEffectivePrice).
    // Full row: the SQL deep-load may answer the Product select from
    // findFirst, so a partial row would null the SKU gate.
    (prisma as any).product.findFirst = jest.fn(async () => ({
      ...product,
      effectivePrice: 100,
    }));
    (prisma as any).product.update = jest.fn(async () => product);
    (prisma as any).productVariant = {
      findFirst: jest.fn(async () => variant),
      findMany: jest.fn(async () => [variant]),
      update: jest.fn(async ({ data }: any) => {
        Object.assign(variant, data);
        return variant;
      }),
    };
    (prisma.store.findUnique as jest.Mock).mockResolvedValue({
      id: STORE_ID,
      kind: 'WOOCOMMERCE',
      name: 'Woo',
      settings: {},
      tenantId: TENANT_ID,
    });
    (prisma as any).attributeValue = {
      findMany: jest.fn(async () => SIZE_ROWS),
    };

    const mediaMock: any = {
      syncEntityImages: jest.fn(async () => [NEW_IMG]),
    };
    const productsSvc = new ProductsService(attachSqlFake(prisma as any), mediaMock, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, attachSqlFake(prisma as any) as never);

    const mock = fakeWooReal();
    const provider = new WooCommerceProvider(mock.fetch);
    const registry = new TenantRegistryService();
    registry.setDomainConfig(MEDIA_DOMAIN_CONFIG);
    registry.replace([
      { id: TENANT_ID, slug: TENANT_SLUG, status: 'ACTIVE', hosts: [`${TENANT_SLUG}.staging.faah.net`] },
    ]);
    const head = jest.fn(async (url: string) => ({
      statusCode: 200,
      contentType: 'image/jpeg',
      finalUrl: url,
    }));
    const runs = new SyncRunService(undefined, undefined, attachSqlFake(prisma) as never);
    const pushMedia = new PushMediaService(
      registry,
      runs,
      { head } as any,
      mockStorage() as any,
    );
    const registrySvc: any = { providerFor: () => provider };
    const storesStub: any = {
      storeWithSecrets: async () => buildStoreUnit('WOOCOMMERCE'),
    };
    const svc = new ProductSyncService(registrySvc, new FieldOwnershipService(), new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never), runs, new CategorySyncService(runs, attachSqlFake(prisma) as never), storesStub, undefined, pushMedia, attachSqlFake(prisma) as never);
    return { prisma, productsSvc, svc, mock, variant, fieldStates, productMappings, issues, items, attempts, head };
  }

  it('images-only updateVariant heals the primary, and the re-push PUT carries the new image', async () => {
    const { productsSvc, svc, mock, variant } = setupStaleChain();

    // First push sends the stale pre-repair shape (old primary wins).
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    const firstPosts = variationBodies(mock, 'POST');
    expect(firstPosts).toHaveLength(1);
    expect(firstPosts[0]!.image).toEqual({ src: SIGNED(OLD_IMG) });

    // The images-only update heals the stored row (fix 2).
    await productsSvc.updateVariant(PRODUCT_ID, 'v1', { images: [NEW_IMG] });
    expect(variant.image).toBe(NEW_IMG);
    expect(variant.images).toEqual([NEW_IMG]);

    // Re-push: variation PUT carries the NEW image; the old filename
    // appears in no request body at all.
    mock.calls.length = 0;
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-2');
    const puts = variationBodies(mock, 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]!.image).toEqual({ src: SIGNED(NEW_IMG) });
    expect(
      mock.calls.some((c) => JSON.stringify((c.init as any)?.body ?? '').includes('var-s-old')),
    ).toBe(false);
  });
});

describe('findRemoteBySku (P1 SKU probe, G-9)', () => {
  // The Fake's own findBySku is an introspection helper with a different
  // signature (sku) → FakeRemoteProduct, so the probe tests override it
  // with the real provider-contract shape (store, sku) → { providerId }.
  function probeProvider(found: { providerId: string } | null) {
    return jest.fn(async (_store: unknown, _sku: string) => found);
  }

  it('returns exists:true + externalId when the remote holds the SKU', async () => {
    const { svc, fake } = setup({}, null);
    (fake as any).findBySku = probeProvider({ providerId: 'woo-15' });
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).resolves.toEqual({
      exists: true,
      externalId: 'woo-15',
    });
    expect((fake as any).findBySku).toHaveBeenCalledWith(
      expect.objectContaining({ id: STORE_ID }),
      'ECO-TEE-1',
    );
  });

  it('returns exists:false when the provider returns null', async () => {
    const { svc, fake } = setup({}, null);
    (fake as any).findBySku = probeProvider(null);
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).resolves.toEqual({
      exists: false,
    });
  });

  it('returns exists:false when the provider has no findBySku', async () => {
    const { svc, fake } = setup({}, null);
    (fake as any).findBySku = undefined;
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).resolves.toEqual({
      exists: false,
    });
  });

  it('returns exists:false (no throw) when the probe fails', async () => {
    const { svc, fake } = setup({}, null);
    (fake as any).findBySku = jest.fn(async () => {
      throw new Error('provider 500');
    });
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).resolves.toEqual({
      exists: false,
    });
  });

  it('returns exists:false for a non-{providerId} shape (Fake introspection helper)', async () => {
    const { svc, fake } = setup({}, null);
    // Untouched Fake: findBySku('ECO-TEE-1') returns a FakeRemoteProduct
    // ({ ref, fields, ... }) — no top-level providerId, so it must not
    // count as a remote hit.
    fake.directSeed('remote-9', { sku: 'ECO-TEE-1', name: 'Eco Tee' }, 'IN_STOCK', 'draft');
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).resolves.toEqual({
      exists: false,
    });
  });

  it('still throws for a missing store (404) or a NATIVE store (400)', async () => {
    const { svc, prisma } = setup({}, null);
    (prisma.store.findUnique as jest.Mock).mockResolvedValue(null);
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).rejects.toThrow(
      'Store not found',
    );
    (prisma.store.findUnique as jest.Mock).mockResolvedValue({
      id: STORE_ID,
      kind: 'NATIVE',
      name: 'Native',
      settings: {},
    });
    await expect(svc.findRemoteBySku(STORE_ID, 'ECO-TEE-1')).rejects.toThrow(
      'NATIVE is never a sync target',
    );
  });
});

describe('category id resolution (Woo 400 fix, 2026-11-25)', () => {
  /** Chain lookup for one or two flat categories; anything else → no category. */
  const mockCategories = (prisma: any, rows: Record<string, string>) => {
    (prisma.category.findUnique as jest.Mock).mockImplementation(
      async ({ where }: any) =>
        rows[where?.id] ? { id: where.id, name: rows[where.id], parentId: null } : null,
    );
    // Recursive chain CTE resolves FROM chain in the SQL fake.
    prisma.chain = {
      findMany: jest.fn(async ({ where }: any = {}) =>
        rows[where?.id] ? [{ id: where.id, name: rows[where.id], parentId: null }] : [],
      ),
    };
  };

  it('create pushes the MAPPED remote id, never the tenant UUID', async () => {
    const { svc, runId, fake, fieldStates, prisma } = setup({ categoryId: 'cat-1' }, null);
    mockCategories(prisma, { 'cat-1': 'Rule Test' });
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(res.pushed).toContain('category');
    // The Fake stores exactly what the field loop pushed: the mapped id.
    expect(fake.findBySku('ECO-TEE-1')!.fields.category).toBe('fake-cat-1');
    expect(fake.findBySku('ECO-TEE-1')!.fields.category).not.toBe('cat-1');
    const st = fieldStates.get(`${STORE_ID}:${PRODUCT_ID}:category`);
    expect(st?.baselineHash).toBe(hashFieldValue('fake-cat-1'));
    expect(st?.ownership).toBe('ECOMATE');
  });

  it('update re-pushes the category when the EcoMate category changes', async () => {
    const { svc, runId, fake, prisma } = setup(
      { categoryId: 'cat-1' },
      { name: 'Eco Tee', category: 'fake-cat-1' },
    );
    mockCategories(prisma, { 'cat-1': 'Rule Test', 'cat-2': 'Rule Test 2' });
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // baselines: category already matches
    expect(fake.getProduct('remote-1')!.fields.category).toBe('fake-cat-1');
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(
      ecoProduct({ categoryId: 'cat-2' }),
    );
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(res.pushed).toContain('category');
    expect(fake.getProduct('remote-1')!.fields.category).toBe('fake-cat-2');
  });

  it('adopt baselines the mapped id — no spurious conflict on a matched category (BR-05)', async () => {
    const { prisma, fieldStates } = mockPrisma();
    const fake = new FakeProvider();
    fake.directSeed(
      'woo-9',
      { sku: 'ECO-TEE-1', name: 'Pre-existing Store Name', category: 'fake-cat-1' },
      'IN_STOCK',
      'published',
    );
    (fake as any).findBySku = async (_store: unknown, sku: string) => {
      const found = fake.findBySku(sku);
      return found ? { providerId: 'woo-9' } : null;
    };
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(
      ecoProduct({ categoryId: 'cat-1' }),
    );
    mockCategories(prisma, { 'cat-1': 'Rule Test' });
    const registry: any = { providerFor: () => fake };
    const runs = new SyncRunService(undefined, undefined, attachSqlFake(prisma) as never);
    const svc = new ProductSyncService(registry, new FieldOwnershipService(), new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never), runs, new CategorySyncService(runs, attachSqlFake(prisma) as never), undefined, undefined, undefined, attachSqlFake(prisma) as never);
    const upsertsBefore = fake.calls.filter((c) => c.method === 'upsertProduct').length;
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    // Adopted, not overwritten: the matched category is not pushed at all.
    expect(fake.calls.filter((c) => c.method === 'upsertProduct').length).toBe(upsertsBefore);
    const st = fieldStates.get(`${STORE_ID}:${PRODUCT_ID}:category`);
    expect(st?.ownership).toBe('ECOMATE');
    expect(st?.baselineHash).toBe(hashFieldValue('fake-cat-1'));
  });

  it('category-ensure failure never blocks the product (pushes uncategorized)', async () => {
    const { svc, runId, fake, prisma } = setup({ categoryId: 'cat-1' }, null);
    mockCategories(prisma, { 'cat-1': 'Rule Test' });
    fake.injectFailure({
      method: 'ensureCategories',
      times: 1,
      category: ProviderErrorCategory.TEMPORARY_FAILURE,
    });
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.productCount()).toBe(1);
    expect(res.pushed).toContain('name');
    expect(fake.findBySku('ECO-TEE-1')!.fields.category).toBeNull();
  });

  it('uncategorized product pushes with a null category (regression guard)', async () => {
    const { svc, runId, fake } = setup({}, null);
    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);
    expect(fake.productCount()).toBe(1);
    expect(res.pushed.length).toBeGreaterThan(10);
    expect(fake.findBySku('ECO-TEE-1')!.fields.category).toBeNull();
  });

  it('Force EcoMate Value on category pushes the mapped id, never the UUID (BR-04)', async () => {
    const { svc, fake, prisma } = setup({ categoryId: 'cat-1' }, { name: 'Eco Tee' });
    mockCategories(prisma, { 'cat-1': 'Rule Test', 'cat-2': 'Rule Test 2' });
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-0'); // baselines: category fake-cat-1
    // Both sides move → CONFLICT on category.
    fake.getProduct('remote-1')!.fields.category = 'fake-cat-9';
    (prisma.product.findUnique as jest.Mock).mockResolvedValue(
      ecoProduct({ categoryId: 'cat-2' }),
    );
    await svc.syncProduct(STORE_ID, PRODUCT_ID, 'run-1');
    const before = await prisma.productStoreFieldState.findUnique({
      where: {
        storeId_productId_field: { storeId: STORE_ID, productId: PRODUCT_ID, field: 'category' },
      },
    });
    expect(before?.ownership).toBe('CONFLICT');
    const out = await svc.forceEcoMateValue(STORE_ID, PRODUCT_ID, ['category'], 'actor-1');
    expect(out.results).toEqual([{ field: 'category', ok: true }]);
    expect(fake.getProduct('remote-1')!.fields.category).toBe('fake-cat-2');
  });
});

describe('remote-deleted product recovery', () => {
  const variableProduct = {
    type: 'variable',
    sku: 'VAR-P',
    variants: [
      { id: 'v1', sku: 'V-1', price: '10', salePrice: null, isActive: true, attributeValues: [] },
    ],
  };

  it('re-creates with the FULL payload, UPDATES the existing mapping, resets variant mappings', async () => {
    const { svc, runId, fake, prisma, productMappings, variantMappings, fieldStates } =
      setup(variableProduct, null);
    // Mapping + variant mapping point at a remote product that is gone;
    // baselines say "nothing changed" — the re-create must still push
    // every field, not just changed ones.
    productMappings.set(`${STORE_ID}:${PRODUCT_ID}`, {
      id: 'map-1', storeId: STORE_ID, productId: PRODUCT_ID, externalId: 'remote-dead',
    });
    variantMappings.set(`${STORE_ID}:v1`, {
      id: 'var-1', storeId: STORE_ID, productId: PRODUCT_ID, variantId: 'v1',
      externalId: 'dead-var', externalImageId: 'dead-img', imageSrcHash: 'dead-hash',
    });
    fieldStates.set(`${STORE_ID}:${PRODUCT_ID}:name`, {
      storeId: STORE_ID, productId: PRODUCT_ID, field: 'name',
      ownership: 'ECOMATE', baselineHash: hashFieldValue('Eco Tee'),
    });

    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    expect(prisma.storeProductMapping.create).not.toHaveBeenCalled();
    expect(prisma.storeProductMapping.update).toHaveBeenCalledWith({
      where: { id: 'map-1' },
      data: { externalId: expect.any(String), externalUrl: null },
    });
    const mapping = productMappings.get(`${STORE_ID}:${PRODUCT_ID}`) as any;
    expect(mapping.id).toBe('map-1');
    expect(mapping.externalId).not.toBe('remote-dead');
    // Full payload landed on the new remote product.
    expect(res.pushed).toContain('name');
    expect(res.pushed).toContain('sku');
    expect(res.pushed.length).toBeGreaterThan(10);
    expect(fake.getProduct(mapping.externalId)?.fields.name).toBe('Eco Tee');
    // Variant mappings were reset, then recreated fresh (no dead ids).
    expect(prisma.storeVariantMapping.deleteMany).toHaveBeenCalledWith({
      where: { storeId: STORE_ID, productId: PRODUCT_ID },
    });
    const varMapping = variantMappings.get(`${STORE_ID}:v1`) as any;
    expect(varMapping.externalId).not.toBe('dead-var');
    expect(varMapping.externalImageId ?? undefined).toBeUndefined();
    const variantSlot = fake.getProduct(mapping.externalId)?.variants.get('V-1');
    expect(variantSlot?.data).not.toHaveProperty('__externalVariantId');
  });

  it('P2002 race on mapping update adopts the winner mapping instead of failing', async () => {
    const { svc, runId, fake, prisma, productMappings } = setup({}, null);
    productMappings.set(`${STORE_ID}:${PRODUCT_ID}`, {
      id: 'map-1', storeId: STORE_ID, productId: PRODUCT_ID, externalId: 'remote-dead',
    });
    // A concurrent sync re-created + re-mapped first; our update loses
    // the (storeId, externalId) unique.
    (prisma.storeProductMapping.update as jest.Mock).mockImplementation(async () => {
      fake.directSeed('winner-1', { sku: 'ECO-TEE-1', name: 'Eco Tee' }, 'IN_STOCK', 'draft');
      productMappings.set(`${STORE_ID}:${PRODUCT_ID}`, {
        id: 'map-1', storeId: STORE_ID, productId: PRODUCT_ID, externalId: 'winner-1',
      });
      throw { code: 'P2002' };
    });

    const res = await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    expect(res.pushed).toContain('name');
    expect((productMappings.get(`${STORE_ID}:${PRODUCT_ID}`) as any).externalId).toBe('winner-1');
    expect(prisma.storeProductMapping.create).not.toHaveBeenCalled();
  });
});

describe('variant image identity persistence (Shopify duplicate-image fix)', () => {
  it('hands stored identity to the provider and persists the returned identity', async () => {
    const { svc, runId, fake, variantMappings } = setup(
      {
        type: 'variable',
        sku: 'VAR-P',
        variants: [
          { id: 'v1', sku: 'V-1', price: '10', salePrice: null, isActive: true, attributeValues: [] },
        ],
      },
      { name: 'Eco Tee' },
    );
    variantMappings.set(`${STORE_ID}:v1`, {
      id: 'var-1', storeId: STORE_ID, productId: PRODUCT_ID, variantId: 'v1',
      externalId: 'remote-var-1', externalImageId: 'img-55', imageSrcHash: 'hash-abc',
    });
    let seenPayload: any[] = [];
    (fake as any).upsertVariants = jest.fn(async (_store: any, _ref: any, variants: any[]) => {
      seenPayload = variants;
      return new Map([
        ['V-1', { providerId: 'remote-var-1', externalImageId: 'img-55', imageSrcHash: 'hash-abc' }],
      ]);
    });

    await svc.syncProduct(STORE_ID, PRODUCT_ID, runId);

    expect(seenPayload[0]).toMatchObject({
      __externalVariantId: 'remote-var-1',
      __externalImageId: 'img-55',
      __imageSrcHash: 'hash-abc',
    });
    expect(variantMappings.get(`${STORE_ID}:v1`)).toMatchObject({
      externalId: 'remote-var-1',
      externalImageId: 'img-55',
      imageSrcHash: 'hash-abc',
    });
  });
});
