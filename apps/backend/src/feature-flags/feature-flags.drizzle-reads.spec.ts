import { installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import { TenantEntitlementsService } from '../tenancy/tenant-entitlements.service';

/**
 * Dual-path read tests (packet15-H, 'feature-flags.reads'):
 * the getQuotaState order count behind TenantFeatureFlags.
 * Real ClosureFlagsService + shipped registry; fakes only
 * for Prisma/DatabaseService. NOT golden proof (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const periodStart = '2026-12-01T00:00:00.000Z';
const periodEnd = '2027-01-01T00:00:00.000Z';

function flags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const ON = flags({
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'feature-flags.reads',
});
const OFF = flags({ DRIZZLE_DATABASE_ENABLED: 'true' });

function makeService(flagSvc: ClosureFlagsService, db?: unknown) {
  const registry = new TenantRegistryService();
  registry.replace([
    {
      id: TENANT_ID,
      slug: 'acme',
      status: 'ACTIVE',
      hosts: [],
      features: ['admin_products'],
      quotaState: {
        included: 100,
        posGraceOrders: 10,
        postpaid: false,
        periodStart,
        periodEnd,
      },
    } as never,
  ]);
  const prisma = { order: { count: jest.fn().mockResolvedValue(42) } };
  const service = new TenantEntitlementsService(
    registry,
    prisma as never,
    db as never,
    flagSvc,
  );
  return { service, prisma };
}

const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'acme' }, fn);

describe('feature-flags.reads dual path', () => {




  it('enabled but unwired throws; error surfaces, no fallback', async () => {
    const { service } = makeService(ON, undefined);
    await expect(inTenant(() => service.getQuotaState())).rejects.toThrow(
      /not wired into TenancyModule/,
    );
    const failing = {
      withTenant: jest.fn(async () => {
        throw new Error('db down');
      }),
    };
    const { service: svc2, prisma } = makeService(ON, failing);
    await expect(inTenant(() => svc2.getQuotaState())).rejects.toThrow(
      'db down',
    );
    expect(prisma.order.count).not.toHaveBeenCalled();
  });
});
