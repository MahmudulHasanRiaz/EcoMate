import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { TenantOwnerService } from './tenant-owner.service';

// Identity collapse (2026-12-07): password resets go through central
// auth (requestCentralPasswordReset), not the deleted tenant
// AuthService.forgotPassword.
function makeService(user: unknown = { id: 'user-1', email: 'owner@example.com' }) {
  const prisma: any = {
    userProfile: { findFirst: jest.fn().mockResolvedValue(user) },
  };
  const centralAuth = {
    requestCentralPasswordReset: jest.fn().mockResolvedValue(undefined),
  };
  const registry = {
    resolveById: jest.fn().mockReturnValue({
      id: '11111111-1111-4111-8111-111111111111',
      mainHost: 'acme.ecomate.bd',
      hosts: ['acme.ecomate.bd'],
    }),
  };
  return {
    prisma,
    centralAuth,
    registry,
    service: new TenantOwnerService(attachSqlFake(prisma as any), centralAuth as any, registry as any, attachSqlFake(prisma as any) as never),
  };
}

const dto = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  slug: 'acme',
  email: 'owner@example.com',
};

describe('TenantOwnerService', () => {
  it('sends the central password-reset to an existing owner', async () => {
    const { service, centralAuth } = makeService();
    const result = await service.sendPasswordReset(dto as any);
    expect(centralAuth.requestCentralPasswordReset).toHaveBeenCalledWith(
      'owner@example.com',
      'acme.ecomate.bd',
    );
    expect(result).toEqual({ sent: true });
  });

  it('stays generic for an unknown email', async () => {
    const { service, centralAuth } = makeService(null);
    const result = await service.sendPasswordReset(dto as any);
    expect(centralAuth.requestCentralPasswordReset).not.toHaveBeenCalled();
    expect(result).toEqual({ sent: true });
  });
});
