import { runWithTenant } from '../tenancy/tenant-context';
import { TenantDomainsController } from './tenant-domains.controller';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

function makeController() {
  const service = {
    list: jest.fn().mockResolvedValue([]),
    add: jest.fn().mockResolvedValue({ domain: { id: 'd1' }, dns: null }),
    recheck: jest.fn().mockResolvedValue({ verified: true }),
    remove: jest.fn().mockResolvedValue({ deleted: true }),
    setMain: jest.fn().mockResolvedValue({ id: 'd1', isPrimary: true }),
    setRedirect: jest.fn().mockResolvedValue({ id: 'd1', role: 'REDIRECT' }),
  };
  return {
    service,
    controller: new TenantDomainsController(service as any),
  };
}

/** Run a controller call inside the tenant context, as the middleware does. */
function asTenant<T>(fn: () => T): T {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'mystore' }, fn);
}

describe('TenantDomainsController', () => {
  it('lists with the tenant id from context, never the request', async () => {
    const { controller, service } = makeController();
    await asTenant(() => controller.list());
    expect(service.list).toHaveBeenCalledWith(TENANT_ID);
  });

  it('adds with the tenant id from context and the dto host', async () => {
    const { controller, service } = makeController();
    await asTenant(() =>
      controller.add({ host: 'example.com', purpose: 'REDIRECT' }),
    );
    expect(service.add).toHaveBeenCalledWith(TENANT_ID, 'example.com', 'REDIRECT');
  });

  it('rechecks and removes with the tenant id from context', async () => {
    const { controller, service } = makeController();
    await asTenant(() => controller.recheck('domain-9'));
    expect(service.recheck).toHaveBeenCalledWith(TENANT_ID, 'domain-9');
    await asTenant(() => controller.remove('domain-9'));
    expect(service.remove).toHaveBeenCalledWith(TENANT_ID, 'domain-9');
  });

  it('sets main and redirect with tenant context', async () => {
    const { controller, service } = makeController();
    await asTenant(() => controller.setMain('domain-9'));
    expect(service.setMain).toHaveBeenCalledWith(TENANT_ID, 'domain-9');
    await asTenant(() => controller.setRedirect('domain-9', { enabled: true }));
    expect(service.setRedirect).toHaveBeenCalledWith(TENANT_ID, 'domain-9', true);
  });

  it('fails closed without a tenant context', () => {
    const { controller, service } = makeController();
    // requireTenantId() throws synchronously, before the service is touched.
    expect(() => controller.list()).toThrow('Tenant context is required');
    expect(service.list).not.toHaveBeenCalled();
  });
});
