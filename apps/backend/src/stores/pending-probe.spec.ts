import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
/**
 * Backfill probe: existing PENDING stores with credentials get probed
 * from list() (bounded/throttled), flip to CONNECTED on an authenticated
 * probe, and leave a fresh truthful health row on failure.
 */
import { StoresService } from './stores.service';

function build(provider: any, storeOver: any = {}) {
  const store: any = {
    id: 'store-1', kind: 'WOOCOMMERCE', name: 'Shop',
    domainNormalised: 'shop.example.com', settings: {},
    status: 'PENDING', healthState: 'DISCONNECTED',
    lastHealthCheckAt: new Date('2026-12-04T02:14:00+06:00'),
    _count: { credentials: 1, healthChecks: 1 },
    credCount: storeOver._count?.credentials ?? 1,
    healthCount: storeOver._count?.healthChecks ?? 1,
    ...storeOver,
  };
  const native = { id: 'native-1', kind: 'NATIVE', name: 'Native Website', status: 'CONNECTED', healthState: 'HEALTHY', _count: { credentials: 0, healthChecks: 0 }, credCount: 0, healthCount: 0 };
  const prisma: any = {
    store: {
      findMany: jest.fn(async () => [store, native]),
      findUnique: jest.fn(async () => store),
      findFirst: jest.fn(async ({ where }: any = {}) =>
        where?.id === store.id ? store : native,
      ),
      update: jest.fn(async ({ data }: any) => Object.assign(store, data)),
      updateMany: jest.fn(async ({ data }: any) => { Object.assign(store, data); return { count: 1 }; }),
    },
    storeCredential: {
      findFirst: jest.fn(async () => ({ credentialsEnc: 'enc:{"consumerKey":"k"}' })),
      create: jest.fn(async () => ({ id: 'c1', rotatedAt: new Date() })),
      count: jest.fn(async () => 1),
    },
    storeHealthCheck: { create: jest.fn(async () => ({})) },
    order: { groupBy: jest.fn(async () => []) },
    productStoreAssignment: { groupBy: jest.fn(async () => []) },
    syncRun: { findMany: jest.fn(async () => []) },
    storeSyncIssue: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
  };
  const encryption: any = { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, '') };
  const registry: any = { providerFor: jest.fn(() => provider) };
  // Webhook ensure after a successful probe runs best-effort through the
  // provider; give it a benign ensureWebhooks.
  provider.ensureWebhooks ??= jest.fn(async () => ({ ok: true, topics: [], created: [], recreated: [], deleted: 0 }));
  const svc = new StoresService(encryption, registry, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
  return { svc, prisma, store };
}

describe('PENDING store backfill probe', () => {
  it('list() probes a stale PENDING store and returns CONNECTED/HEALTHY', async () => {
    const provider: any = { testConnection: jest.fn(async () => ({
      reachable: true, authenticated: true, permissionsOk: true, capabilities: {},
    })) };
    const { svc, prisma } = build(provider);
    const rows: any[] = await svc.list();
    expect(provider.testConnection).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'CONNECTED', healthState: 'HEALTHY' });
    expect(prisma.storeHealthCheck.create).toHaveBeenCalled();
  });

  it('failed probe stays PENDING with a fresh ERROR health row; throttled on re-list', async () => {
    const provider: any = { testConnection: jest.fn(async () => { throw new Error('app_not_installed'); }) };
    const { svc, prisma, store } = build(provider);
    const rows: any[] = await svc.list();
    expect(rows[0]).toMatchObject({ status: 'PENDING', healthState: 'ERROR' });
    expect(prisma.storeHealthCheck.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: 'ERROR', reason: 'probe_failed' }),
    }));
    expect(new Date(store.lastHealthCheckAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    await svc.list();
    expect(provider.testConnection).toHaveBeenCalledTimes(1); // cooldown
  });

  it('list() re-probes a CONNECTED store whose connection check is stale', async () => {
    const provider: any = { testConnection: jest.fn(async () => ({
      reachable: true, authenticated: true, permissionsOk: true, capabilities: {},
    })) };
    const stale = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const { svc, store } = build(provider, { status: 'CONNECTED', healthState: 'HEALTHY', lastHealthCheckAt: stale });
    const rows: any[] = await svc.list();
    expect(provider.testConnection).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ status: 'CONNECTED', healthState: 'HEALTHY' });
    expect(new Date(store.lastHealthCheckAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('does not re-probe a CONNECTED store with a fresh check', async () => {
    const provider: any = { testConnection: jest.fn() };
    const { svc } = build(provider, { status: 'CONNECTED', healthState: 'HEALTHY', lastHealthCheckAt: new Date() });
    await svc.list();
    expect(provider.testConnection).not.toHaveBeenCalled();
  });

  it('does not probe PENDING stores without credentials or with a fresh check', async () => {
    const provider: any = { testConnection: jest.fn() };
    const noCred = build(provider, { _count: { credentials: 0, healthChecks: 0 } });
    await noCred.svc.list();
    const fresh = build(provider, { lastHealthCheckAt: new Date() });
    await fresh.svc.list();
    expect(provider.testConnection).not.toHaveBeenCalled();
  });
});
