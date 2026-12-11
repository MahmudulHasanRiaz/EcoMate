import { BillingModeService } from './billing-mode.service';

function makeService() {
  const grants: any[] = [];
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 'tenant-1' ? { id: 'tenant-1' } : null,
      ),
    },
    postpaidGrant: {
      findMany: jest.fn(async ({ where }: any) =>
        grants.filter(
          (g) =>
            g.tenantId === where.tenantId &&
            !g.revokedAt &&
            (g.metric === where.OR?.[0]?.metric || g.metric === '*'),
        ),
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        grants.find(
          (g) =>
            g.tenantId === where.tenantId_metric.tenantId &&
            g.metric === where.tenantId_metric.metric,
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `grant-${grants.length + 1}`, ...data, revokedAt: null };
        grants.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = grants.find((g) => g.id === where.id);
        Object.assign(row, data);
        return row;
      }),
    },
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  return { prisma, audit, service: new BillingModeService(prisma, audit) };
}

describe('BillingModeService — prepaid by default, postpaid by exception', () => {
  it('prepaid by default: no grant row means prepaid', async () => {
    const { service } = makeService();
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(false);
  });

  it('grant makes exactly that meter postpaid, nothing else', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1', 'Key client');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
    expect(await service.isPostpaid('tenant-1', 'swu')).toBe(false);
  });

  it('a "*" grant makes every meter postpaid', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', '*', 'op-1');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
    expect(await service.isPostpaid('tenant-1', 'storage_gb_months')).toBe(true);
  });

  it('revoke returns the meter to prepaid at once', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await service.revoke('tenant-1', 'orders_per_month', 'op-1');
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(false);
  });

  it('re-grant after revoke reactivates the same row (no duplicate)', async () => {
    const { service, prisma } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await service.revoke('tenant-1', 'orders_per_month', 'op-1');
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    expect(prisma.postpaidGrant.create).toHaveBeenCalledTimes(1);
    expect(await service.isPostpaid('tenant-1', 'orders_per_month')).toBe(true);
  });

  it('double grant is a 409 and unknown meters / tenants are rejected', async () => {
    const { service } = makeService();
    await service.grant('tenant-1', 'orders_per_month', 'op-1');
    await expect(
      service.grant('tenant-1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('already has an active postpaid grant');
    await expect(
      service.grant('tenant-1', 'unicorns', 'op-1'),
    ).rejects.toThrow('Unknown meter');
    await expect(
      service.grant('tenant-404', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('Tenant not found');
  });

  it('revoking a grant that does not exist is a 404', async () => {
    const { service } = makeService();
    await expect(
      service.revoke('tenant-1', 'orders_per_month', 'op-1'),
    ).rejects.toThrow('No active postpaid grant');
  });
});
