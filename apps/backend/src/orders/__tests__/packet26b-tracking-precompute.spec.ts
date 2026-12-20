import { OrdersService } from '../orders.service';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 't', status: 'ACTIVE' }, fn);
const fakeTx = () => {
  const query = jest.fn(async (sql: string) =>
    sql.includes('TrackingSnapshot') && sql.includes('INSERT')
      ? [{ id: 'snap-1' }]
      : [],
  );
  return { query };
};
const snapshotInsert = (tx: ReturnType<typeof fakeTx>) =>
  tx.query.mock.calls.find(
    ([sql]) => String(sql).includes('INSERT INTO "TrackingSnapshot"'),
  );
import {
  precomputeOrderCreateTracking,
  uncommittedCreateEligibility,
} from '../order-tracking-precompute';

/**
 * Packet26-B unit proof: tracking eligibility/config/ctx
 * precompute-before-tx + pass-in for orders.create (packet25-D
 * §4C). Pins: always-eligible quirk verbatim, config failure
 * captured (not thrown pre-tx) and rethrown at the in-tx point
 * (instant propagates, OrderPlaced swallows), ctx failure
 * best-effort, and ZERO live eligibility/config/ctx reads when a
 * bundle is passed in. Absent bundle = live reads unchanged.
 */

const CONFIG = { enabledProviders: ['meta'], currency: 'BDT' };
const CTX = {
  ip: '203.0.113.7',
  userAgent: 'UA-precomputed',
  url: 'https://shop.example/checkout',
  referrer: 'https://ref.example/',
  externalId: 'ext-1',
  identifiers: {
    meta: { fbp: { value: 'fbp-pre' }, fbc: { value: 'fbc-pre' } },
    google: { gclid: { value: 'gclid-pre' } },
    tiktok: { ttclid: { value: 'ttclid-pre' } },
  },
};

const order = (over: Record<string, unknown> = {}) => ({
  id: 'ord-1',
  displayId: 'ORD-1',
  createdAt: new Date('2026-12-17T00:00:00Z'),
  // Staff MANUAL source: source policy default OFF — the quirk
  // pins that create-path capture still fires.
  source: 'MANUAL',
  salesChannel: 'WEBSITE',
  trackingSessionId: 'ctx-1',
  total: 1250.5,
  subtotal: 1250.5,
  customerPhone: '01700000000',
  customerFirstName: 'Buyer',
  items: [
    {
      id: 'item-1',
      productId: 'prod-1',
      quantity: 2,
      price: 625.25,
      skuSnapshot: 'sku-1',
      product: { name: 'Panjabi', sku: 'sku-1', category: { name: 'Men' } },
    },
  ],
  payments: [],
  ...over,
});

function makeService() {
  const capture = jest
    .fn()
    .mockResolvedValue({ status: 'CAPTURED', snapshotId: 'snap-1' });
  const buildConfigSnapshot = jest.fn().mockResolvedValue({ ...CONFIG });
  const getByCtxId = jest.fn().mockResolvedValue(CTX);
  const checkOrderEvent = jest.fn().mockResolvedValue({
    eligible: false,
    category: 'MANUAL',
    configKey: 'tracking_send_manual_orders',
    configValue: false,
    reason: 'manual off',
    metadata: { orderId: 'ord-1' },
  });
  const stub = {} as never;
  const svc = new OrdersService(
    stub, // prisma
    { capture } as never, // trackingCapture
    { buildConfigSnapshot } as never, // trackingSettings
    { getByCtxId } as never, // trackingContext
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    { checkOrderEvent } as never, // eligibilityGate
  );
  return {
    svc: svc as any,
    capture,
    buildConfigSnapshot,
    getByCtxId,
    checkOrderEvent,
  };
}

const deps = (over: Record<string, unknown> = {}) => ({
  buildConfigSnapshot: jest.fn().mockResolvedValue({ ...CONFIG }),
  getTrackingContext: jest.fn().mockResolvedValue(CTX),
  ...over,
});

describe('packet26b precompute helper', () => {
  it('quirk pinned: eligibility is the gate not-found result verbatim', async () => {
    const bundle = await precomputeOrderCreateTracking(deps() as never, {
      trackingSessionId: 'ctx-1',
    });
    for (const e of [
      bundle.purchaseEligibility,
      bundle.orderPlacedEligibility,
    ]) {
      expect(e).toEqual({
        eligible: true,
        category: 'DIRECT_WEBSITE',
        configKey: 'N/A',
        configValue: true,
        reason:
          'Order not found - allowing tracking (dispatch will handle error)',
        metadata: { orderId: '' },
      });
    }
    expect(uncommittedCreateEligibility().eligible).toBe(true);
    expect(bundle.configSnapshot).toEqual(CONFIG);
    expect(bundle.configError).toBeNull();
    expect(bundle.trackingContext).toEqual(CTX);
  });

  it('config failure captured, not thrown; ctx lookup skipped (today order)', async () => {
    const boom = new Error('settings down');
    const d = deps({
      buildConfigSnapshot: jest.fn().mockRejectedValue(boom),
    });
    const bundle = await precomputeOrderCreateTracking(d as never, {
      trackingSessionId: 'ctx-1',
    });
    expect(bundle.configSnapshot).toBeNull();
    expect(bundle.configError).toBe(boom);
    expect(bundle.trackingContext).toBeNull();
    expect(d.getTrackingContext).not.toHaveBeenCalled();
  });

  it('ctx failure best-effort null; no session id = no lookup', async () => {
    const failing = deps({
      getTrackingContext: jest.fn().mockRejectedValue(new Error('ctx down')),
    });
    const bundle = await precomputeOrderCreateTracking(failing as never, {
      trackingSessionId: 'ctx-1',
    });
    expect(bundle.trackingContext).toBeNull();
    expect(bundle.configError).toBeNull();

    const d = deps();
    const noCtx = await precomputeOrderCreateTracking(d as never, {});
    expect(noCtx.trackingContext).toBeNull();
    expect(d.getTrackingContext).not.toHaveBeenCalled();
  });
});

describe('packet26b pass-in consumption (no live reads in-tx)', () => {
  it('instant Purchase: bundle eligibility/config/ctx, gate+settings+ctx untouched', async () => {
    const { svc, capture, buildConfigSnapshot, getByCtxId, checkOrderEvent } =
      makeService();
    const bundle = await precomputeOrderCreateTracking(deps() as never, {
      trackingSessionId: 'ctx-1',
    });
    const tx = fakeTx();
    await inTenant(() =>
      svc.firePurchaseInstant(
        order(),
        tx,
        { tracking_meta_purchase_mode: 'instant' },
        bundle,
      ),
    );
    // MANUAL order captured despite live gate mock saying ineligible.
    expect(checkOrderEvent).not.toHaveBeenCalled();
    expect(buildConfigSnapshot).not.toHaveBeenCalled();
    expect(getByCtxId).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    const insert = snapshotInsert(tx);
    expect(insert).toBeDefined();
    const params = insert![1] as any[];
    expect(params[0]).toBe(TENANT);
    expect(params[2]).toBe('purchase_ord-1');
    const payload = JSON.parse(params[9]);
    expect(payload.trackingIdentity).toMatchObject({
      ip: '203.0.113.7',
      userAgent: 'UA-precomputed',
      externalId: 'ext-1',
      fbp: 'fbp-pre',
      fbc: 'fbc-pre',
      gclid: 'gclid-pre',
      ttclid: 'ttclid-pre',
    });
  });

  it('OrderPlaced: bundle consumed, no live reads', async () => {
    const { svc, capture, buildConfigSnapshot, getByCtxId, checkOrderEvent } =
      makeService();
    const bundle = await precomputeOrderCreateTracking(deps() as never, {
      trackingSessionId: 'ctx-1',
    });
    const tx = fakeTx();
    await inTenant(() => svc.fireOrderPlacedEvent(order(), tx, bundle));
    expect(checkOrderEvent).not.toHaveBeenCalled();
    expect(buildConfigSnapshot).not.toHaveBeenCalled();
    expect(getByCtxId).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    const insert = snapshotInsert(tx);
    expect(insert).toBeDefined();
    expect((insert![1] as any[])[2]).toBe('order_placed_ord-1');
  });

  it('config error rethrown in-tx: instant propagates (rollback), OrderPlaced swallows', async () => {
    const boom = new Error('settings down');
    const bundle = await precomputeOrderCreateTracking(
      deps({
        buildConfigSnapshot: jest.fn().mockRejectedValue(boom),
      }) as never,
      { trackingSessionId: 'ctx-1' },
    );
    const a = makeService();
    await expect(
      a.svc.firePurchaseInstant(
        order(),
        {},
        { tracking_meta_purchase_mode: 'instant' },
        bundle,
      ),
    ).rejects.toBe(boom);
    expect(a.capture).not.toHaveBeenCalled();

    const b = makeService();
    await expect(
      b.svc.fireOrderPlacedEvent(order(), {}, bundle),
    ).resolves.toBeUndefined();
    expect(b.capture).not.toHaveBeenCalled();
  });

  it('absent bundle: live gate/config/ctx reads unchanged (post-commit callers)', async () => {
    const { svc, capture, buildConfigSnapshot, getByCtxId, checkOrderEvent } =
      makeService();
    // Live gate says MANUAL ineligible -> instant Purchase skipped.
    await svc.firePurchaseInstant(order(), undefined, {
      tracking_meta_purchase_mode: 'instant',
    });
    expect(checkOrderEvent).toHaveBeenCalledWith('Purchase', 'ord-1');
    expect(capture).not.toHaveBeenCalled();

    checkOrderEvent.mockResolvedValue({ eligible: true, reason: 'ok' });
    await svc.fireOrderPlacedEvent(order(), undefined);
    expect(checkOrderEvent).toHaveBeenCalledWith('OrderPlaced', 'ord-1');
    expect(buildConfigSnapshot).toHaveBeenCalledTimes(1);
    expect(getByCtxId).toHaveBeenCalledWith('ctx-1');
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('validated mode: instant leg no-ops before eligibility, bundle or not', async () => {
    const { svc, capture, checkOrderEvent } = makeService();
    const bundle = await precomputeOrderCreateTracking(deps() as never, {
      trackingSessionId: 'ctx-1',
    });
    await svc.firePurchaseInstant(order(), {}, {}, bundle);
    expect(checkOrderEvent).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });
});
