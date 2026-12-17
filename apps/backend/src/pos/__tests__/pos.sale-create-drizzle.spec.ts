import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { PosOrdersService } from '../pos-orders.service';

/**
 * Packet24-C 'pos.sale-create' owning closure (flag OFF;
 * coordinator registers key + env). Golden embedded-PG proof:
 * packet24c-pos-sale-create.golden.spec.ts (zero-diff vs Prisma
 * twin, isolation, concurrency, rollback).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'pos.sale-create': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const dto = {
  items: [{ productId: 'p1', quantity: 1, price: 100 }],
} as never;

function makeService(flags: ClosureFlagsService, database?: unknown) {
  const prisma = {
    posSession: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const svc = new PosOrdersService(
    prisma as never,
    {} as never,
    { resolve: jest.fn() } as never,
    { get: () => '' } as never,
    {} as never,
    {} as never,
    { buildConfigSnapshot: jest.fn().mockResolvedValue({ currency: 'BDT' }) } as never,
    { processOrderCommissions: jest.fn() } as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    database as never,
    flags,
  );
  return { svc, prisma };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('packet24-C pos sale-create closure selection', () => {
  it('default off: create stays Prisma, database untouched', async () => {
    const withTenant = jest.fn();
    const { svc, prisma } = makeService(makeFlags({}), { withTenant });
    await expect(inTenant(() => svc.create(dto, 'sess-1', 'u1')))
      .rejects.toThrow('POS session not found');
    expect(prisma.posSession.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: whole sale runs in one withTenant money tx, Prisma untouched', async () => {
    const withTenant = jest.fn(async () => {
      throw new Error('sentinel-drizzle-path');
    });
    const { svc, prisma } = makeService(
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'pos.sale-create',
      }),
      { withTenant },
    );
    await expect(inTenant(() => svc.create(dto, 'sess-1', 'u1', 'k1')))
      .rejects.toThrow('sentinel-drizzle-path');
    expect(withTenant).toHaveBeenCalledWith(
      TENANT_ID,
      expect.any(Function),
      { accessMode: 'read-write', operationClass: 'money' },
    );
    expect(prisma.posSession.findFirst).not.toHaveBeenCalled();
  });

  it('enabled but unwired database: throws, never silent Prisma', async () => {
    const { svc, prisma } = makeService(
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'pos.sale-create',
      }),
      undefined,
    );
    await expect(inTenant(() => svc.create(dto, 'sess-1', 'u1')))
      .rejects.toThrow('refusing to silently fall back to Prisma');
    expect(prisma.posSession.findFirst).not.toHaveBeenCalled();
  });
});
