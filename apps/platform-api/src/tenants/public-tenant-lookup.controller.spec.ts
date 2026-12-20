import { NotFoundException } from '@nestjs/common';
import { PublicTenantLookupController } from './public-tenant-lookup.controller';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

describe('PublicTenantLookupController', () => {
  const prisma: any = {
    tenant: { findUnique: jest.fn() },
    tenantDomain: { findFirst: jest.fn() },
  };
  const controller = new PublicTenantLookupController(attachSqlFake(prisma) as any);

  const tenant = {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'canary',
    name: 'Canary Store',
  };

  beforeEach(() => jest.clearAllMocks());

  it('returns the primary verified host', async () => {
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.tenantDomain.findFirst.mockResolvedValue({
      host: 'canary.staging.faah.net',
    });

    await expect(
      controller.getTenantHost(tenant.id),
    ).resolves.toEqual({
      id: tenant.id,
      slug: 'canary',
      name: 'Canary Store',
      host: 'canary.staging.faah.net',
    });
    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('"TenantDomain"') &&
          c.sql.includes('VERIFIED') &&
          c.sql.includes('isPrimary') &&
          c.params.includes(tenant.id),
      ),
    ).toBe(true);
  });

  it('falls back to any verified/active domain when none is primary', async () => {
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.tenantDomain.findFirst.mockResolvedValue({
      host: 'canary.custom.bd',
    });

    const result = await controller.getTenantHost(tenant.id);

    expect(result.host).toBe('canary.custom.bd');
  });

  it('throws 404 when the tenant has no usable host', async () => {
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.tenantDomain.findFirst.mockResolvedValue(null);

    await expect(controller.getTenantHost(tenant.id)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws 404 when the tenant does not exist', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);

    await expect(
      controller.getTenantHost('22222222-2222-4222-8222-222222222222'),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.tenantDomain.findFirst).not.toHaveBeenCalled();
  });
});
