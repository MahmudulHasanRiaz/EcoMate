import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * D8 — `product.updated` / `products/update` webhook → product sync.
 *
 * - A product topic for a LINKED remote product enqueues the existing
 *   per-product sync job (store-product-sync, priority 5) with the
 *   mapped EcoMate productId — and nothing else.
 * - SOURCE-OF-TRUTH GUARD: the intake never writes EcoMate product
 *   data from the inbound payload — no import enqueue, no product
 *   write; the sync's own ownership/drift read decides what pushes.
 * - Unlinked remote product → visible skip (PRODUCT_NOT_LINKED), ack
 *   200, no job (the next sync's drift check remains the fallback).
 * - Product scope / auto-sync off → IGNORED failure row, no job.
 * - Plan without the provider feature (sync is internal to the
 *   provider add-on; no separate store_product_sync key) → ack, no job.
 * - Order topics are unaffected (covered by webhook-gating.spec.ts).
 */
import { WooCommerceProvider } from '../../providers/woocommerce.provider';
import { ShopifyProvider } from '../../providers/shopify.provider';
import {
  buildShopifyDelivery,
  buildWooDelivery,
} from '../../providers/__tests__/fixtures';
import { StoreWebhookService } from '../store-webhook.service';

const STORE_ID = 'store-prod-1';
const SECRET = 'wh_prod_secret';
const TENANT_ID = 'tenant-prod-1';

const BASE_STORE = {
  id: STORE_ID,
  tenantId: TENANT_ID,
  kind: 'WOOCOMMERCE',
  status: 'CONNECTED',
  autoSyncEnabled: true,
  name: 'Product Store',
};

function buildIntake(storeRow: any = BASE_STORE, mappingRow: any = null) {
  const prisma: any = {
    store: { findUnique: jest.fn().mockResolvedValue(storeRow) },
    storeWebhookDelivery: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ inserted: true, occurrences: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    storeOrderMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    storeProductMapping: { findUnique: jest.fn().mockResolvedValue(mappingRow), findFirst: jest.fn().mockResolvedValue(mappingRow), findMany: jest.fn() },
    storeWebhookFailure: { upsert: jest.fn().mockResolvedValue({}) },
  };
  const stores: any = {
    storeWithSecrets: jest.fn().mockImplementation(async (id: string) => ({
      id,
      kind: storeRow?.kind ?? 'WOOCOMMERCE',
      settings: {},
      secrets: { webhookSecret: SECRET },
    })),
  };
  const registry: any = {
    providerFor: jest.fn().mockImplementation(({ kind }: any) => {
      if (kind === 'SHOPIFY') return new ShopifyProvider();
      return new WooCommerceProvider();
    }),
  };
  const runs: any = {
    begin: jest.fn().mockResolvedValue({ id: 'run-prod-1' }),
    finish: jest.fn().mockResolvedValue({}),
    recordItem: jest.fn(),
    upsertIssue: jest.fn(),
  };
  const queues: any = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueOrThrow: jest.fn().mockResolvedValue({ id: 'job-prod-1' }),
  };
  const entitlements: any = {
    canUse: jest.fn().mockReturnValue(true),
    isReadOnly: jest.fn().mockReturnValue(false),
  };
  const svc = new StoreWebhookService(registry,
    stores,
    runs,
    queues,
    undefined,
    entitlements,
    undefined, // failures
    undefined, // webhookHeal
    undefined, // checkoutLeads
    undefined, // moduleRef
    attachSqlFake(prisma) as never,
  );
  return { svc, prisma, runs, queues, entitlements };
}

const MAPPING = { productId: 'product-eco-1' };

describe('D8 product webhook → product sync', () => {
  it('Woo product.updated for a linked product enqueues the per-product sync', async () => {
    const { svc, prisma, runs, queues } = buildIntake(BASE_STORE, MAPPING);
    const payload = { id: 4242, name: 'Remote Edited Name', price: '99.00' };
    const d = buildWooDelivery(SECRET, payload, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(prisma.storeProductMapping.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ storeId: STORE_ID, externalId: '4242' }),
      }),
    );
    expect(runs.begin).toHaveBeenCalledWith({
      scope: 'PRODUCT',
      triggerType: 'WEBHOOK',
      storeId: STORE_ID,
    });
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
    const [queue, jobName, data, jobId, opts] = queues.enqueueOrThrow.mock.calls[0];
    expect(queue).toBe('store-product-sync');
    expect(jobName).toBe('webhook-product');
    expect(data).toMatchObject({
      runId: 'run-prod-1',
      storeId: STORE_ID,
      productId: 'product-eco-1',
      provider: 'woocommerce',
    });
    expect(jobId).toMatch(/^webhook:[0-9a-f]{64}$/);
    expect(opts).toEqual({ priority: 5 });
  });

  it('Shopify products/update for a linked product enqueues the same sync path', async () => {
    const shopifyStore = { ...BASE_STORE, kind: 'SHOPIFY' };
    const { svc, queues } = buildIntake(shopifyStore, MAPPING);
    const payload = { id: 987654321, title: 'Remote Edited Title' };
    const d = buildShopifyDelivery(SECRET, payload, {
      headers: { 'X-Shopify-Topic': 'products/update' },
    });
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
    expect(queues.enqueueOrThrow.mock.calls[0][2]).toMatchObject({
      productId: 'product-eco-1',
      provider: 'shopify',
    });
  });

  it('SOURCE-OF-TRUTH GUARD: the inbound payload is never written to EcoMate — no import job, no product write', async () => {
    const { svc, prisma, queues } = buildIntake(BASE_STORE, MAPPING);
    const payload = { id: 4242, name: 'HACKED NAME', price: '0.01' };
    const d = buildWooDelivery(SECRET, payload, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    // Exactly one enqueue, and it is the outbound product-sync queue —
    // never the import queue.
    expect(queues.enqueueOrThrow).toHaveBeenCalledTimes(1);
    expect(queues.enqueueOrThrow.mock.calls[0][0]).toBe('store-product-sync');
    expect(queues.enqueueOrThrow).not.toHaveBeenCalledWith(
      'store-product-import',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    // No Prisma product write of any kind was attempted.
    expect(prisma.product).toBeUndefined();
    expect(prisma.storeProductMapping.findMany).toHaveBeenCalledTimes(1);
  });

  it('unlinked remote product → PRODUCT_NOT_LINKED skip, ack 200, no job (drift-check fallback)', async () => {
    const { svc, runs, queues } = buildIntake(BASE_STORE, null);
    const d = buildWooDelivery(SECRET, { id: 9999, name: 'Never Linked' }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: false,
      skipped: true,
      skipReason: 'PRODUCT_NOT_LINKED',
    });
    expect(runs.begin).not.toHaveBeenCalled();
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('product.updated without a product id → PRODUCT_ID_MISSING skip, no job', async () => {
    const { svc, queues } = buildIntake(BASE_STORE, MAPPING);
    const d = buildWooDelivery(SECRET, { name: 'No Id' }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: false,
      skipped: true,
      skipReason: 'PRODUCT_ID_MISSING',
    });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('syncScope.products === false → IGNORED row, no job', async () => {
    const { svc, prisma, runs, queues } = buildIntake(
      { ...BASE_STORE, settings: { syncScope: { products: false } } },
      MAPPING,
    );
    const d = buildWooDelivery(SECRET, { id: 4242 }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: false,
      skipped: true,
      skipReason: 'PRODUCT_SYNC_SCOPE_DISABLED',
    });
    expect(runs.begin).not.toHaveBeenCalled();
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(prisma.storeWebhookFailure.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.storeWebhookFailure.upsert.mock.calls[0][0].create).toMatchObject({
      reason: 'PRODUCT_SYNC_SCOPE_DISABLED',
      status: 'IGNORED',
    });
  });

  it('autoSyncEnabled === false → AUTO_SYNC_DISABLED skip, no job', async () => {
    const { svc, queues } = buildIntake(
      { ...BASE_STORE, autoSyncEnabled: false },
      MAPPING,
    );
    const d = buildWooDelivery(SECRET, { id: 4242 }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({
      received: true,
      duplicate: false,
      skipped: true,
      skipReason: 'AUTO_SYNC_DISABLED',
    });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('plan without the WooCommerce provider feature → ack, no job', async () => {
    const { svc, queues, entitlements } = buildIntake(BASE_STORE, MAPPING);
    // Parent admin_stores alone does not grant Woo sync: the provider
    // add-on key gates it (sync internal to the provider feature).
    entitlements.canUse.mockImplementation((key: string) => key !== 'admin_woocommerce_stores');
    const d = buildWooDelivery(SECRET, { id: 4242 }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const res = await svc.intake('woocommerce', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
  });

  it('enqueue failure → 503 with ENQUEUE_FAILED row and FAILED run (no false 200)', async () => {
    const { svc, prisma, runs, queues } = buildIntake(BASE_STORE, MAPPING);
    queues.enqueueOrThrow.mockRejectedValueOnce(new Error('redis down'));
    const failures = { recordFailureSafe: jest.fn().mockResolvedValue(undefined) };
    const svcWithFailures = new StoreWebhookService({
        providerFor: jest.fn().mockImplementation(({ kind }: any) => {
          if (kind === 'SHOPIFY') return new ShopifyProvider();
          return new WooCommerceProvider();
        }),
      } as any,
      {
        storeWithSecrets: jest.fn().mockResolvedValue({
          id: STORE_ID,
          kind: 'WOOCOMMERCE',
          settings: {},
          secrets: { webhookSecret: SECRET },
        }),
      } as any,
      runs,
      queues,
      undefined,
      { canUse: () => true, isReadOnly: () => false } as any,
      failures as any,
      undefined,
      undefined,
      undefined,
      attachSqlFake(prisma) as never,
    );
    const d = buildWooDelivery(SECRET, { id: 4242 }, {
      headers: { 'X-WC-Webhook-Topic': 'product.updated' },
    });
    const err = await svcWithFailures.intake('woocommerce', STORE_ID, d.headers, d.rawBody).catch((e) => e);
    expect(err?.status).toBe(503);
    expect(failures.recordFailureSafe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ENQUEUE_FAILED' }),
    );
    expect(runs.finish).toHaveBeenCalledWith('run-prod-1', {
      created: 0,
      updated: 0,
      failed: 1,
    });
    void svc;
  });
});
