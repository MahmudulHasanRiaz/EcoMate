import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ProductsService } from '../products.service';

/**
 * Dual-path write tests (packet18-D, 'products.writes'):
 * reorderVariants ONLY. Stock/price/media/sync closures are
 * PINNED Prisma — updateVariant asserted below. Golden:
 * packet18d (DEC-22).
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
    { syncEntityImages: jest.fn().mockResolvedValue([]) } as never,
    {} as never,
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
});
