import { TenantRegistryService } from './tenant-registry.service';
import { TenantRegistrySyncService } from './tenant-registry-sync.service';

describe('TenantRegistrySyncService', () => {
  const ORIGINAL_ENV = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('fetches the platform registry with the service token and replaces records', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api/';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tenants: [
          {
            id: 'tenant-1',
            slug: 'acme',
            status: 'ACTIVE',
            hosts: ['acme.ecomate.bd', 'example.com', 'www.example.com', 'shop.example.com'],
            mainHost: 'www.example.com',
            redirectHosts: ['example.com'],
            subscription: {
              status: 'ACTIVE',
              currentPeriodEnd: '2027-01-01T00:00:00.000Z',
            },
            plan: {
              name: 'Growth',
              features: ['admin_products', 'admin_orders'],
              limits: { products: 100 },
            },
          },
        ],
      }),
    });
    global.fetch = fetchMock as any;

    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry);

    await expect(service.refreshNow()).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledWith(
      'http://platform.test/api/internal/tenants/registry',
      expect.objectContaining({
        headers: { 'x-platform-service-token': 'service-secret' },
      }),
    );
    expect(registry.resolveBySlug('acme')?.id).toBe('tenant-1');
    expect(registry.resolveByHost('shop.example.com')?.slug).toBe('acme');
    expect(registry.resolveBySlug('acme')).toMatchObject({
      mainHost: 'www.example.com',
      redirectHosts: ['example.com'],
    });
    expect(registry.resolveBySlug('acme')).toMatchObject({
      features: ['admin_products', 'admin_orders'],
      limits: { products: 100 },
      planName: 'Growth',
      subscriptionStatus: 'ACTIVE',
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    });
    expect(service.getStatus()).toMatchObject({
      tenants: 1,
      lastError: null,
    });
  });

  it('keeps the last-known-good registry when the platform API fails', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

    const registry = new TenantRegistryService();
    registry.replace([
      { id: 'old', slug: 'acme', status: 'ACTIVE', hosts: ['acme.ecomate.bd'] },
    ]);
    const service = new TenantRegistrySyncService(registry);

    await expect(service.refreshNow()).resolves.toBe(false);
    expect(registry.resolveBySlug('acme')?.id).toBe('old');
    expect(service.getStatus().lastError).toContain('network down');
  });

  it('disables itself when the platform URL/secret are missing', async () => {
    delete process.env.PLATFORM_API_URL;
    delete process.env.INTERNAL_SERVICE_SECRET;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    const service = new TenantRegistrySyncService(new TenantRegistryService());
    await expect(service.refreshNow()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('syncs the domain config from the registry payload', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    process.env.SAAS_PRIMARY_DOMAIN = 'ecomate.bd';
    process.env.SAAS_BASE_DOMAINS = 'ecomate.bd';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        domains: {
          primaryDomain: 'tenants.example',
          baseDomains: ['tenants.example', 'alias.example'],
          customDomainCname: 'cname.tenants.example',
          allowExternalFallback: false,
          platformHosts: {
            landing: 'www.tenants.example',
            platformAdmin: 'saas.app.example.net',
            platformApi: 'api.app.example.net',
            webhooks: 'api.app.example.net',
          },
        },
        tenants: [],
      }),
    }) as any;

    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry);

    await expect(service.refreshNow()).resolves.toBe(true);

    expect(registry.getDomainConfigSource()).toBe('synced');
    expect(registry.getDomainConfig()).toMatchObject({
      primaryDomain: 'tenants.example',
      baseDomains: ['tenants.example', 'alias.example'],
    });
    expect(registry.getDomainConfigUpdatedAt()).toBeInstanceOf(Date);
  });

  it('keeps the previous domain config when the payload omits or mangles domains', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    process.env.SAAS_PRIMARY_DOMAIN = 'ecomate.bd';
    process.env.SAAS_BASE_DOMAINS = 'ecomate.bd';

    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry);

    // First sync: valid domains.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        domains: {
          primaryDomain: 'tenants.example',
          baseDomains: ['tenants.example'],
        },
        tenants: [],
      }),
    }) as any;
    await service.refreshNow();
    expect(registry.getDomainConfig().primaryDomain).toBe('tenants.example');

    // Second sync: malformed domains — previous config survives.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ domains: { primaryDomain: 'bad!!' }, tenants: [] }),
    }) as any;
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(registry.getDomainConfig().primaryDomain).toBe('tenants.example');

    // Third sync: no domains key at all (older platform API) — same.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ tenants: [] }),
    }) as any;
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(registry.getDomainConfig().primaryDomain).toBe('tenants.example');
  });
});

describe('TenantRegistrySyncService system tenant', () => {
  it('carries isSystem and quotaState from the platform payload', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tenants: [
          {
            id: 'system-1',
            slug: 'ecomate-support',
            isSystem: true,
            status: 'ACTIVE',
            hosts: [],
            plan: {
              name: 'EcoMate Support',
              features: ['admin_unified_inbox', 'inbox_whatsapp'],
              limits: {},
            },
            quotaState: {
              included: null,
              periodStart: null,
              periodEnd: null,
              posGraceOrders: 0,
              postpaid: true,
            },
          },
        ],
      }),
    }) as any;
    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry);
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(registry.resolveBySlug('ecomate-support')).toMatchObject({
      isSystem: true,
      quotaState: { included: null, postpaid: true },
    });
  });

  it('carries trustedPostpaid and stays absent-safe for old/malformed payloads', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tenants: [
          {
            id: 'tenant-1',
            slug: 'trusted',
            status: 'ACTIVE',
            hosts: [],
            trustedPostpaid: {
              enabled: true,
              depositHeld: 12000,
              peakMonthly: 12000,
              requiredDeposit: 15000,
              unpaidDepositDue: 3000,
              currency: 'BDT',
            },
          },
          // Older platform payload: no trustedPostpaid key at all.
          { id: 'tenant-2', slug: 'legacy', status: 'ACTIVE', hosts: [] },
          // Malformed amounts never reach the tenant as NaN/strings.
          {
            id: 'tenant-3',
            slug: 'mangled',
            status: 'ACTIVE',
            hosts: [],
            trustedPostpaid: {
              enabled: 'yes',
              depositHeld: '12000',
              peakMonthly: null,
              currency: 42,
            },
          },
        ],
      }),
    }) as any;
    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry);
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(registry.resolveBySlug('trusted')?.trustedPostpaid).toEqual({
      enabled: true,
      depositHeld: 12000,
      peakMonthly: 12000,
      requiredDeposit: 15000,
      unpaidDepositDue: 3000,
      currency: 'BDT',
    });
    expect(registry.resolveBySlug('legacy')?.trustedPostpaid).toBeUndefined();
    expect(registry.resolveBySlug('mangled')?.trustedPostpaid).toEqual({
      enabled: false,
      depositHeld: 0,
      peakMonthly: 0,
      requiredDeposit: 0,
      unpaidDepositDue: 0,
      currency: 'BDT',
    });
  });
});
