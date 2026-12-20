import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DiscountsService } from '../discounts.service';

/**
 * Dual-path write tests (packet18a, 'discounts.writes'). Admin
 * CRUD only; findActiveRules/evaluateForCart PINNED on Prisma
 * (asserted with the writes flag ON). Real flags + injected
 * registry; fakes else. Golden embedded PG proof: packet18a.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'discounts.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'discounts.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'discounts.evaluate': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const rawRow = {
  tenantId: TENANT_ID, id: 'dsc-1', title: 'Eid Sale', scope: 'PRODUCT',
  categoryIds: [], productIds: ['prod-1'], type: 'percentage',
  value: '15.00', minOrderAmount: null, startsAt: null, endsAt: null,
  isActive: true, minQuantity: null, excludeSaleItems: false,
  maxDiscountAmount: '300.00', combineWithCoupon: true, maxUses: null,
  maxUsesPerCustomer: null, firstOrderOnly: false, priority: 0,
  variantIds: ['var-1'], applicationsCount: '0',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'discounts.writes',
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
function makePrisma() {
  const row = {
    ...rawRow, value: new Prisma.Decimal('15'),
    maxDiscountAmount: new Prisma.Decimal('300'),
    _count: { applications: 0 },
  };
  return {
    discount: {
      findFirst: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([{ id: 'prod-1' }]) },
    productVariant: {
      findMany: jest.fn().mockResolvedValue([{ id: 'var-1', productId: 'prod-1' }]),
    },
    row,
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new DiscountsService(
    prisma as never,
    { canUse: () => true } as never,
    database as never,
    flags,
  );
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/** scope-target existence echoes requested ids; writes return row. */
const happy: Handler = (text, params) =>
  text.includes('FROM "Category"') || text.includes('FROM "Product" p')
    ? ((params?.[1] as string[]) ?? []).map((id) => ({ id }))
    : text.includes('FROM "ProductVariant"')
      ? ((params?.[1] as string[]) ?? []).map((id) => ({ id, productId: 'prod-1' }))
      : [rawRow];

describe('DiscountsService writes closure', () => {
  it('default off: create/update/remove stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() =>
      svc.create({
        title: 'Eid Sale', scope: 'PRODUCT', productIds: ['prod-1'],
        variantIds: ['var-1'], type: 'percentage', value: 15,
      }),
    );
    await inTenant(() => svc.update('dsc-1', { value: 20 }));
    await expect(inTenant(() => svc.remove('dsc-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(prisma.discount.create).toHaveBeenCalledTimes(1);
    expect(prisma.discount.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: pure+existence+INSERT AS d one tx, plain row, exact binds', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    const created = await inTenant(() =>
      svc.create({
        title: 'Eid Sale', scope: 'PRODUCT', productIds: ['prod-1'],
        variantIds: ['var-1'], type: 'percentage', value: 15,
        maxDiscountAmount: 300,
      }),
    );
    expect(created.value).toBeInstanceOf(Prisma.Decimal);
    expect(created).not.toHaveProperty('_count');
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Discount" AS d');
    expect(insert?.text).toContain('$5::text[]');
    expect(insert?.text).toContain('$8::numeric');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params?.[7]).toBe('15');
    expect(prisma.discount.create).not.toHaveBeenCalled();
  });

  it('enabled create: pure validation + missing scope target -> BadRequest, no INSERT', async () => {
    const { database, calls } = makeDatabase((text, params) =>
      text.includes('FROM "Category"') ? [] : happy(text, params),
    );
    const svc = makeService(makePrisma(), database, enabled());
    await expect(
      inTenant(() =>
        svc.create({ title: 'x', scope: 'SITEWIDE', type: 'percentage', value: 150 }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      inTenant(() =>
        svc.create({
          title: 'x', scope: 'CATEGORY', categoryIds: ['cat-missing'],
          type: 'flat', value: 100,
        }),
      ),
    ).rejects.toThrow('One or more categories do not exist');
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('enabled update: leaving PRODUCT clears variantIds; missing -> NotFound', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    await inTenant(() => svc.update('dsc-1', { scope: 'SITEWIDE' }));
    const update = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(update?.text).toContain('"variantIds" = $');
    expect(update?.params).toContainEqual([]);
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.update('nope', { value: 1 }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('enabled remove: applications guard BadRequest, no DELETE', async () => {
    const { database, calls } = makeDatabase(() => [
      { id: 'dsc-1', applicationsCount: '3' },
    ]);
    const svc = makeService(makePrisma(), database, enabled());
    await expect(inTenant(() => svc.remove('dsc-1'))).rejects.toThrow(
      'Cannot delete a discount that has been applied to orders',
    );
    expect(calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
  });

  it('PINNED: findActiveRules + evaluateForCart stay Prisma with writes ON', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await expect(inTenant(() => svc.findActiveRules())).resolves.toEqual([]);
    const evaluated = await inTenant(() =>
      svc.evaluateForCart({
        items: [{ productId: 'prod-1', quantity: 2, unitPrice: 500 }],
      }),
    );
    expect(evaluated.subtotal).toBe(1000);
    expect(evaluated.autoDiscount).toBe(0);
    expect(prisma.discount.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });
});
