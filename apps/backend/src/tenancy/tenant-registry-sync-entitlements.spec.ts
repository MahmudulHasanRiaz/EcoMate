import { TenantRegistryService } from './tenant-registry.service';
import { TenantRegistrySyncService } from './tenant-registry-sync.service';
import type { TenantEventInput } from '../realtime/tenant-events.service';

/**
 * WS-first (ADR-010): a platform-side plan/subscription change must
 * reach the changed tenant's staff clients as an entitlements
 * invalidation (reason only), and no other tenant's.
 */
describe('TenantRegistrySyncService entitlements publish', () => {
  const ORIGINAL_ENV = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function payload(subscriptionStatus: string) {
    return {
      tenants: [
        {
          id: 'tenant-1',
          slug: 'acme',
          status: 'ACTIVE',
          hosts: ['acme.ecomate.bd'],
          subscription: { status: subscriptionStatus },
          plan: { name: 'Growth', features: ['admin_orders'], limits: {} },
        },
        {
          id: 'tenant-2',
          slug: 'beta',
          status: 'ACTIVE',
          hosts: ['beta.ecomate.bd'],
          subscription: { status: 'ACTIVE' },
          plan: { name: 'Starter', features: [], limits: {} },
        },
      ],
    };
  }

  it('publishes only to the tenant whose entitlements changed', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    const published: TenantEventInput[] = [];
    const events = {
      publish: (input: TenantEventInput) => published.push(input),
    } as never;
    const registry = new TenantRegistryService();
    const service = new TenantRegistrySyncService(registry, events);

    // First load: registry was empty, nothing publishes.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload('PAYMENT_PENDING'),
    }) as any;
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(published).toHaveLength(0);

    // Unchanged refresh: nothing publishes.
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(published).toHaveLength(0);

    // Payment approved platform-side: tenant-1 only, reason-only payload.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload('ACTIVE'),
    }) as any;
    await expect(service.refreshNow()).resolves.toBe(true);
    expect(published).toEqual([
      {
        tenantId: 'tenant-1',
        topic: 'entitlements',
        type: 'entitlements.updated',
        data: { action: 'registry_changed', reason: 'registry_changed' },
      },
    ]);
  });

  it('never fails the refresh when publish throws', async () => {
    process.env.PLATFORM_API_URL = 'http://platform.test/api';
    process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
    const events = {
      publish: () => {
        throw new Error('redis down');
      },
    } as never;
    const registry = new TenantRegistryService();
    registry.replace([
      { id: 'tenant-1', slug: 'acme', status: 'ACTIVE', hosts: [] },
    ]);
    const service = new TenantRegistrySyncService(registry, events);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload('ACTIVE'),
    }) as any;
    await expect(service.refreshNow()).resolves.toBe(true);
  });
});
