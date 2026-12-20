import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { BadRequestException } from '@nestjs/common';
import { DashboardQueryService } from '../services/dashboard-query.service';
import { getTenantContext } from '../../tenancy/tenant-context';

jest.mock('../../tenancy/tenant-context', () => ({
  ...jest.requireActual('../../tenancy/tenant-context'),
  getTenantContext: jest.fn(),
}));

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Retention policy lower bound: a configured 0 makes the purge cutoff "now"
 * and the next sweep deletes every non-override event of that category.
 */
describe('DashboardQueryService — retention policy bounds', () => {
  const prisma: any = {
    securityRetentionPolicy: { upsert: jest.fn() },
  };
  const service = new DashboardQueryService(attachSqlFake(prisma), attachSqlFake(prisma) as never);

  beforeEach(() => {
    jest.clearAllMocks();
    (getTenantContext as jest.Mock).mockReturnValue({ tenantId: TENANT_ID });
  });

  it('rejects retentionDays = 0 (would wipe the category on the next sweep)', async () => {
    await expect(
      service.updateRetentionPolicy('AUTH' as any, 'LOW' as any, { retentionDays: 0 }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.securityRetentionPolicy.upsert).not.toHaveBeenCalled();
  });

  it('rejects negative / non-integer retentionDays', async () => {
    await expect(
      service.updateRetentionPolicy('AUTH' as any, 'LOW' as any, { retentionDays: -5 }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.updateRetentionPolicy('AUTH' as any, 'LOW' as any, { retentionDays: 3.5 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects a criticalRetentionDays below 1 when provided', async () => {
    await expect(
      service.updateRetentionPolicy('BLOCK' as any, 'CRITICAL' as any, {
        retentionDays: 180,
        criticalRetentionDays: 0,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('accepts a valid policy and normalizes the values', async () => {
    prisma.securityRetentionPolicy.upsert.mockResolvedValue({
      id: 'pol-1',
      category: 'AUTH',
      severity: 'LOW',
      retentionDays: 30,
      criticalRetentionDays: null,
    });

    const res = await service.updateRetentionPolicy('AUTH' as any, 'LOW' as any, {
      retentionDays: 30,
    });

    expect(res.retentionDays).toBe(30);
    expect(prisma.securityRetentionPolicy.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tenantId_category_severity: {
            tenantId: TENANT_ID,
            category: 'AUTH',
            severity: 'LOW',
          },
        },
        create: expect.objectContaining({
          tenant: TENANT_ID,
          retentionDays: 30,
        }),
        update: expect.objectContaining({ retentionDays: 30 }),
      }),
    );
  });

  it('fails loud without tenant context (no default fallback)', async () => {
    (getTenantContext as jest.Mock).mockReturnValue(undefined);
    await expect(
      service.updateRetentionPolicy('AUTH' as any, 'LOW' as any, {
        retentionDays: 30,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.securityRetentionPolicy.upsert).not.toHaveBeenCalled();
  });
});
