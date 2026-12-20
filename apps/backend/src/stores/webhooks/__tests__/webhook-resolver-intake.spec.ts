import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Resolver-first webhook intake — SaaS §3.3 (Phase 9).
 *
 * Unlike the upstream keyed-intake spec (which constructs the service
 * WITHOUT a resolver and exercises the direct-lookup fallback), this spec
 * wires a mocked ExternalStoreResolver + mocked TenantEntitlementsService
 * and proves the SaaS refactors:
 *
 * (1) the tenant resolves FIRST via the platform binding — no Prisma
 *     query runs before the resolver answers;
 * (2) an unknown/unbound store fails closed with the generic 401 and
 *     touches no tenant table;
 * (3) a downgraded (plan lacks admin_shopify_stores) or read-only/suspended
 *     tenant is acknowledged 200 WITHOUT ingest — the delivery row is the
 *     audit, nothing is enqueued, and the response body is identical to
 *     the success case (no entitlement oracle).
 */
import { createHash } from 'crypto';
import { ShopifyProvider } from '../../providers/shopify.provider';
import { buildShopifyDelivery } from '../../providers/__tests__/fixtures';
import { StoreWebhookService } from '../store-webhook.service';

const STORE_ID = 'store-resolver-1';
const TENANT_ID = 'tenant-resolver-1';
const CLIENT_SECRET = 'test-client-secret-fake';

const STORE_ROW = {
  id: STORE_ID,
  kind: 'SHOPIFY',
  status: 'CONNECTED',
  autoSyncEnabled: true,
  name: 'Resolver Shop',
};

function buildIntake(opts: {
  storeRow?: any;
  resolveResult?: { tenantId: string; status: string } | null;
  canUseOrderSync?: boolean;
  readOnly?: boolean;
  /** Per-store webhook secret (D12: each store verifies with its OWN secret). */
  clientSecret?: string;
} = {}) {
  const storeRow = opts.storeRow === undefined ? STORE_ROW : opts.storeRow;
  const prisma: any = {
    store: {
      findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
        if (!storeRow || where?.id !== storeRow.id) return null;
        return storeRow;
      }),
      findFirst: jest.fn(),
    },
    storeWebhookDelivery: {
      seen: new Set<string>(),
      findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
        const hit = (prisma.storeWebhookDelivery.seen as Set<string>).has(
          where?.deliveryKey,
        );
        return hit ? { deliveryKey: where?.deliveryKey, occurrences: 1 } : null;
      }),
      create: jest.fn().mockImplementation(async ({ data }: any) => {
        const seen = prisma.storeWebhookDelivery.seen as Set<string>;
        const inserted = !seen.has(data.deliveryKey);
        seen.add(data.deliveryKey);
        return { inserted, occurrences: inserted ? 1 : 2 };
      }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const stores: any = {
    storeWithSecrets: jest.fn().mockResolvedValue({
      id: storeRow?.id ?? STORE_ID,
      kind: 'SHOPIFY',
      settings: { shop: 'test-shop.myshopify.com' },
      secrets: {
        shop: 'test-shop.myshopify.com',
        clientId: 'test-client-id-fake',
        clientSecret: opts.clientSecret ?? CLIENT_SECRET,
      },
    }),
  };
  const registry: any = {
    providerFor: jest.fn().mockReturnValue(new ShopifyProvider()),
  };
  const runs: any = {
    begin: jest.fn().mockResolvedValue({ id: 'run-resolver-1' }),
    finish: jest.fn().mockResolvedValue({}),
  };
  // Intake enqueues via `enqueueOrThrow` (G-11) — the plain `enqueue`
  // swallow-and-log variant is never called from intake.
  const queues: any = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueOrThrow: jest.fn().mockResolvedValue({ id: 'job-1' }),
  };
  const resolver: any = {
    resolveStore: jest.fn().mockResolvedValue(
      opts.resolveResult === undefined
        ? { tenantId: TENANT_ID, status: 'ACTIVE' }
        : opts.resolveResult,
    ),
  };
  const entitlements: any = {
    canUse: jest.fn().mockReturnValue(opts.canUseOrderSync ?? true),
    isReadOnly: jest.fn().mockReturnValue(opts.readOnly ?? false),
  };
  const svc = new StoreWebhookService(registry,
    stores,
    runs,
    queues,
    resolver,
    entitlements,
    undefined, // failures
    undefined, // webhookHeal
    undefined, // checkoutLeads
    undefined, // moduleRef
    attachSqlFake(prisma) as never,
  );
  return { svc, prisma, queues, runs, resolver, entitlements };
}

const payload = { id: 'ext-resolver-1', status: 'processing', total: 250 };

describe('resolver-first webhook intake (SaaS §3.3)', () => {
  it('resolves the tenant first, then ingests: one enqueue', async () => {
    const { svc, prisma, queues, resolver } = buildIntake();
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(resolver.resolveStore).toHaveBeenCalledWith(STORE_ID);
    expect(resolver.resolveStore).toHaveBeenCalledTimes(1);
    expect(prisma.store.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: STORE_ID }) }));
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
  });

  it('unknown/unbound store: generic 401 and NO Prisma query at all', async () => {
    const { svc, prisma, queues, resolver } = buildIntake({ resolveResult: null });
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    await expect(
      svc.intake('shopify', 'store-ghost-unknown', d.headers, d.rawBody),
    ).rejects.toThrow('Unauthorized');
    expect(resolver.resolveStore).toHaveBeenCalledWith('store-ghost-unknown');
    // Tenant resolution happens BEFORE any Prisma query: the intake must
    // not touch a tenant table for a store it cannot resolve.
    expect(prisma.store.findUnique).not.toHaveBeenCalled();
    expect(prisma.storeWebhookDelivery.findUnique).not.toHaveBeenCalled();
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('NATIVE store resolved by the platform is still rejected in-tenant (defence in depth)', async () => {
    const { svc, queues } = buildIntake({
      storeRow: { ...STORE_ROW, kind: 'NATIVE' },
    });
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    await expect(svc.intake('shopify', STORE_ID, d.headers, d.rawBody)).rejects.toThrow(
      'Unauthorized',
    );
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('downgraded tenant (plan lacks admin_shopify_stores): 200 WITHOUT ingest, audited', async () => {
    const { svc, prisma, queues, runs } = buildIntake({ canUseOrderSync: false });
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    // Identical body to the success case — no entitlement oracle.
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(runs.begin).not.toHaveBeenCalled();
    // The delivery row is the audit: it WAS recorded.
    expect(prisma.storeWebhookDelivery.create).toHaveBeenCalledTimes(1);
    expect(prisma.storeWebhookDelivery.seen.size).toBe(1);
  });

  it('read-only/suspended tenant: 200 WITHOUT ingest, audited', async () => {
    const { svc, prisma, queues, runs } = buildIntake({ readOnly: true });
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(runs.begin).not.toHaveBeenCalled();
    expect(prisma.storeWebhookDelivery.create).toHaveBeenCalledTimes(1);
  });

  it('entitled tenant: the gate passes and the order enqueues (control)', async () => {
    const { svc, queues, runs, entitlements } = buildIntake({
      canUseOrderSync: true,
      readOnly: false,
    });
    const d = buildShopifyDelivery(CLIENT_SECRET, payload);
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(entitlements.canUse).toHaveBeenCalledWith('admin_shopify_stores');
    expect(runs.begin).toHaveBeenCalledTimes(1);
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
  });
});

/**
 * D12 webhook isolation (Boss 2026-12-01, strictest gate): a webhook for
 * B's store cannot be processed as A's. Each store verifies with its OWN
 * per-store HMAC secret (`webhookSecret ?? clientSecret`), so a delivery
 * signed with another store's secret must fail closed with the generic
 * 401 — never ingested, never enqueued, never recorded as B's delivery.
 */
describe('webhook isolation (D12: per-store HMAC secret)', () => {
  const TENANT_A = 'tenant-isolation-a';
  const TENANT_B = 'tenant-isolation-b';
  const STORE_A = 'store-isolation-a';
  const STORE_B = 'store-isolation-b';
  const SECRET_A = 'whsec-tenant-a-secret';
  const SECRET_B = 'whsec-tenant-b-secret';

  function buildStore(storeId: string, tenantId: string, secret: string) {
    return buildIntake({
      storeRow: {
        id: storeId,
        kind: 'SHOPIFY',
        status: 'CONNECTED',
        autoSyncEnabled: true,
        name: storeId,
      },
      resolveResult: { tenantId, status: 'ACTIVE' },
      clientSecret: secret,
    });
  }

  it("a delivery for B's store signed with A's secret is rejected (401) and never enqueued", async () => {
    const { svc, prisma, queues } = buildStore(STORE_B, TENANT_B, SECRET_B);
    const d = buildShopifyDelivery(SECRET_A, payload);
    await expect(
      svc.intake('shopify', STORE_B, d.headers, d.rawBody),
    ).rejects.toThrow('Unauthorized');
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    // The unverified body is never persisted — not even as a delivery row.
    expect(prisma.storeWebhookDelivery.create).not.toHaveBeenCalled();
  });

  it("a delivery for B's store signed with B's secret is processed as B (control)", async () => {
    const { svc, prisma, queues } = buildStore(STORE_B, TENANT_B, SECRET_B);
    const d = buildShopifyDelivery(SECRET_B, payload);
    const res = await svc.intake('shopify', STORE_B, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
    const expectedKey = createHash('sha256')
      .update(`${STORE_B}:shopify-delivery-1`)
      .digest('hex');
    expect(prisma.storeWebhookDelivery.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storeId: STORE_B,
        deliveryKey: expectedKey,
      }),
    });
  });

  it("a delivery for A's store signed with B's secret is rejected — B's webhook cannot run as A", async () => {
    const { svc, prisma, queues } = buildStore(STORE_A, TENANT_A, SECRET_A);
    const d = buildShopifyDelivery(SECRET_B, payload);
    await expect(
      svc.intake('shopify', STORE_A, d.headers, d.rawBody),
    ).rejects.toThrow('Unauthorized');
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(prisma.storeWebhookDelivery.create).not.toHaveBeenCalled();
  });

  it('an unsigned delivery for B is rejected even though the store resolves', async () => {
    const { svc, queues } = buildStore(STORE_B, TENANT_B, SECRET_B);
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    await expect(
      svc.intake('shopify', STORE_B, { 'X-Shopify-Topic': 'orders/create' }, rawBody),
    ).rejects.toThrow('Unauthorized');
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });
});
