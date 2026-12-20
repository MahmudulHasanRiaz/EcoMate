import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Bridge extensions §4/§5 — `checkout.lead` + `review.created` webhook
 * routing (custom provider only).
 *
 * - checkout.lead → CheckoutLeadsService.upsert with deterministic
 *   fingerprint dedupe + attribution passthrough.
 * - review.created → Review row (approved per payload status; rejected
 *   recorded, not created; SKU resolved to product; exact-match
 *   duplicate guard).
 * - Downgraded/read-only tenant → ack 200, no ingest (order-topic rule).
 * - Unknown topic and non-custom lead topic → audit-only ack.
 * - Malformed payloads / service failure → recorded + acked, never throw.
 */
import { CustomBridgeProvider } from '../../providers/custom-bridge.provider';
import { buildCustomDelivery } from '../../providers/__tests__/fixtures';
import {
  StoreWebhookService,
  isCheckoutLeadTopic,
  isReviewTopic,
  isOrderTopic,
} from '../store-webhook.service';

const STORE_ID = 'store-bridge-1';
const SECRET = 'wh_bridge_secret';
const STORE = {
  id: STORE_ID,
  tenantId: 'tenant-bridge-1',
  kind: 'CUSTOM',
  status: 'CONNECTED',
  autoSyncEnabled: true,
  name: 'Bridge Store',
};

function buildIntake(opts: { canUse?: boolean; readOnly?: boolean } = {}) {
  const prisma: any = {
    store: { findUnique: jest.fn().mockResolvedValue(STORE) },
    storeWebhookDelivery: {
      create: jest.fn().mockResolvedValue({ inserted: true, occurrences: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    storeOrderMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    storeSkuMapping: { findUnique: jest.fn().mockResolvedValue(null) },
    productVariant: { findFirst: jest.fn().mockResolvedValue(null) },
    product: {
      findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
        where.sku === 'SKU-1' ? { id: 'product-1' } : null,
      ),
    },
    reviews: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'review-1' }),
    },
  };
  const stores: any = {
    storeWithSecrets: jest.fn().mockResolvedValue({
      id: STORE_ID,
      kind: 'CUSTOM',
      settings: {},
      secrets: { webhookSecret: SECRET },
    }),
  };
  const registry: any = {
    providerFor: jest.fn().mockReturnValue(new CustomBridgeProvider()),
  };
  const runs: any = {
    begin: jest.fn().mockResolvedValue({ id: 'run-1' }),
    finish: jest.fn().mockResolvedValue({}),
  };
  const queues: any = { enqueueOrThrow: jest.fn().mockResolvedValue({ id: 'job-1' }) };
  const entitlements: any = {
    canUse: jest.fn().mockReturnValue(opts.canUse ?? true),
    isReadOnly: jest.fn().mockReturnValue(opts.readOnly ?? false),
  };
  const failures: any = { recordFailureSafe: jest.fn().mockResolvedValue({}) };
  const checkoutLeads: any = { upsert: jest.fn().mockResolvedValue({ id: 'lead-1' }) };
  const svc = new StoreWebhookService(registry,
    stores,
    runs,
    queues,
    undefined, // resolver
    entitlements,
    failures,
    undefined, // webhookHeal
    checkoutLeads,
    undefined, // moduleRef
    attachSqlFake(prisma) as never,
  );
  return { svc, prisma, queues, failures, checkoutLeads };
}

function deliver(topic: string, payload: unknown) {
  return buildCustomDelivery(SECRET, payload, {
    headers: { 'X-EcoMate-Topic': topic },
  });
}

const LEAD = {
  id: 'lead-ext-1',
  name: 'Sara K',
  phone: '+8801700000001',
  email: null,
  items: [{ sku: 'SKU-1', quantity: 1, price: '250.00' }],
  subtotal: '250.00',
  attribution: { fbp: 'fb.1.123' },
  created_at: '2026-12-11T00:00:00Z',
};

const REVIEW = {
  id: 'rev-ext-1',
  product_sku: 'SKU-1',
  author_name: 'Sara K',
  rating: 5,
  title: 'Great',
  body: 'Loved it',
  status: 'pending',
};

describe('bridge extension topics — routing helpers', () => {
  it('classifies topics without swallowing order topics', () => {
    expect(isCheckoutLeadTopic('checkout.lead')).toBe(true);
    expect(isReviewTopic('review.created')).toBe(true);
    expect(isOrderTopic('checkout.lead')).toBe(false);
    expect(isOrderTopic('review.created')).toBe(false);
    expect(isOrderTopic('order.created')).toBe(true);
  });
});

describe('checkout.lead → CheckoutLeadsService.upsert', () => {
  it('ingests lead with fingerprint dedupe, resolved item, attribution', async () => {
    const { svc, checkoutLeads, queues } = buildIntake();
    const d = deliver('checkout.lead', LEAD);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(checkoutLeads.upsert).toHaveBeenCalledTimes(1);
    const dto = checkoutLeads.upsert.mock.calls[0][0];
    expect(dto).toMatchObject({
      phone: '+8801700000001',
      name: 'Sara K',
      fingerprint: `store:${STORE_ID}:lead:lead-ext-1`,
      fbp: 'fb.1.123',
    });
    expect(dto.items).toEqual([
      { id: 'product-1', productId: 'product-1', sku: 'SKU-1', price: 250, quantity: 1 },
    ]);
    expect(dto.payload).toMatchObject({
      source: 'external_store',
      storeId: STORE_ID,
      externalLeadId: 'lead-ext-1',
      subtotal: 250,
    });
    expect(dto.attribution).toMatchObject({ fbp: 'fb.1.123' });
  });

  it('non-BD phone is kept as rawPhone instead of failing the lead', async () => {
    const { svc, checkoutLeads } = buildIntake();
    const d = deliver('checkout.lead', { ...LEAD, phone: '+14155550123' });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    const dto = checkoutLeads.upsert.mock.calls[0][0];
    expect(dto.phone).toBeUndefined();
    expect(dto.payload.rawPhone).toBe('+14155550123');
  });

  it('service failure is recorded + acked, never throws', async () => {
    const { svc, checkoutLeads, failures } = buildIntake();
    checkoutLeads.upsert.mockRejectedValue(new Error('db down'));
    const d = deliver('checkout.lead', LEAD);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toMatchObject({ received: true, skipped: true, skipReason: 'LEAD_INGEST_FAILED' });
    expect(failures.recordFailureSafe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'BRIDGE_LEAD_INGEST_FAILED', topic: 'checkout.lead' }),
    );
  });

  it('downgraded tenant acks without ingest', async () => {
    const { svc, checkoutLeads } = buildIntake({ canUse: false });
    const d = deliver('checkout.lead', LEAD);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(checkoutLeads.upsert).not.toHaveBeenCalled();
  });

  it('non-custom provider emitting checkout.lead stays audit-only', async () => {
    const { svc, checkoutLeads } = buildIntake();
    const d = deliver('checkout.lead', LEAD);
    const res = await svc.intake('shopify', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(checkoutLeads.upsert).not.toHaveBeenCalled();
  });
});

describe('review.created → Review row', () => {
  it('pending review creates unapproved row resolved by SKU', async () => {
    const { svc, prisma } = buildIntake();
    const d = deliver('review.created', REVIEW);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(prisma.reviews.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        productId: 'product-1',
        customerName: 'Sara K',
        rating: 5,
        text: 'Great\nLoved it',
        mobile: null,
        approved: false,
      }),
    });
  });

  it('approved review creates approved row', async () => {
    const { svc, prisma } = buildIntake();
    const d = deliver('review.created', { ...REVIEW, status: 'approved' });
    await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(prisma.reviews.create.mock.calls[0][0].data.approved).toBe(true);
  });

  it('rejected review is recorded, not created (no rejected state)', async () => {
    const { svc, prisma, failures } = buildIntake();
    const d = deliver('review.created', { ...REVIEW, status: 'rejected' });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toMatchObject({ received: true, skipped: true, skipReason: 'REVIEW_REJECTED' });
    expect(prisma.reviews.create).not.toHaveBeenCalled();
    expect(failures.recordFailureSafe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'BRIDGE_REVIEW_REJECTED' }),
    );
  });

  it('unmatched SKU is recorded + acked, no phantom product', async () => {
    const { svc, prisma, failures } = buildIntake();
    const d = deliver('review.created', { ...REVIEW, product_sku: 'NOPE-1' });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toMatchObject({ received: true, skipped: true, skipReason: 'REVIEW_PRODUCT_UNMATCHED' });
    expect(prisma.reviews.create).not.toHaveBeenCalled();
    expect(failures.recordFailureSafe).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'BRIDGE_REVIEW_PRODUCT_UNMATCHED' }),
    );
  });

  it('exact-match redelivery does not double-create', async () => {
    const { svc, prisma } = buildIntake();
    prisma.reviews.findFirst.mockResolvedValue({ id: 'review-existing' });
    const d = deliver('review.created', REVIEW);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: true });
    expect(prisma.reviews.create).not.toHaveBeenCalled();
  });

  it('read-only workspace acks without ingest', async () => {
    const { svc, prisma } = buildIntake({ readOnly: true });
    const d = deliver('review.created', REVIEW);
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(prisma.reviews.create).not.toHaveBeenCalled();
  });
});

describe('unknown topic still audit-only', () => {
  it('records delivery, enqueues nothing, ingests nothing', async () => {
    const { svc, prisma, queues, checkoutLeads } = buildIntake();
    const d = deliver('something.else', { id: 'x-1' });
    const res = await svc.intake('custom', STORE_ID, d.headers, d.rawBody);
    expect(res).toEqual({ received: true, duplicate: false });
    expect(prisma.storeWebhookDelivery.create).toHaveBeenCalledTimes(1);
    expect(queues.enqueueOrThrow).not.toHaveBeenCalled();
    expect(checkoutLeads.upsert).not.toHaveBeenCalled();
    expect(prisma.reviews.create).not.toHaveBeenCalled();
  });
});
