import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
/**
 * Store-order ingest: Shopify buyer IP / user-agent pass-through.
 * create(dto, clientIp, user, userAgent, internal) must receive the
 * payload's browser_ip/client_details values instead of the old
 * hardcoded undefined,undefined,undefined — otherwise ingested
 * orders carry no ipAddress and BLOCKED_IP can never fire.
 * Module-graph deps are mocked; normalize-order runs for real.
 */
jest.mock('../../../prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../../../orders/orders.service', () => ({ OrdersService: class {} }));
jest.mock('../../sync/sync-run.service', () => ({ SyncRunService: class {} }));
jest.mock('../../providers/provider-registry.service', () => ({
  ProviderRegistryService: class {},
}));
jest.mock('../../stores.service', () => ({ StoresService: class {} }));
jest.mock('../../../import/order-import.service', () => ({ STATUS_MAP: {} }));
jest.mock('../../../common/utils/phone-utils', () => ({
  normalizePhone: (p: string) => p ?? null,
}));
jest.mock('../store-order-push.service', () => ({
  StoreOrderPushService: class {},
}));
jest.mock('../webhook-status-gate', () => ({
  isOrderDeleteTopic: () => false,
  shouldImportWooEvent: () => ({ action: 'import' }),
}));
jest.mock('../external-attribution', () => ({
  extractExternalAttribution: () => null,
  attributionIdentifierKeys: () => [],
}));

import { StoreOrderIngestService } from '../store-order-ingest.service';

function makeSvc() {
  const prisma: any = {
    storeOrderMapping: {
      findUnique: jest.fn(async () => null),
      create: jest.fn(async () => ({})),
    },
    store: {
      findUnique: jest.fn(async () => ({ kind: 'SHOPIFY', name: 'Shopify Store' })),
    },
    storeOrderStatusMap: { findUnique: jest.fn(async () => null) },
    orderStatus: { findFirst: jest.fn(async () => null) },
  };
  const orders: any = {
    create: jest.fn(async () => ({ id: 'order-1', status: { name: 'Pending' } })),
    fireExternalStorePurchase: jest.fn(async () => undefined),
  };
  const runs: any = {
    upsertIssue: jest.fn(async () => undefined),
    recordItem: jest.fn(async () => undefined),
  };
  const svc = new StoreOrderIngestService(orders, runs, {} as any, {} as any, undefined, undefined, attachSqlFake(prisma) as never);
  return { svc, orders };
}

const SHOPIFY_ORDER = {
  id: 7316841005221,
  financial_status: 'pending',
  total_price: '150.00',
  currency: 'BDT',
  // No SKU: item ingests product-less, no SKU-resolution queries.
  line_items: [{ sku: '', title: 'Tee', quantity: 1, price: '150' }],
  customer: { first_name: 'Shop', last_name: 'Test', phone: '01712345678' },
};

describe('ingest buyer IP pass-through', () => {
  it('passes browser_ip + client_details.user_agent to ordersSvc.create', async () => {
    const { svc, orders } = makeSvc();
    const res = await svc.ingest('store-1', {
      ...SHOPIFY_ORDER,
      browser_ip: '203.0.113.7',
      client_details: { browser_ip: '203.0.113.7', user_agent: 'Mozilla/5.0 (test)' },
    } as any, { type: 'WEBHOOK', provider: 'shopify' });
    expect(res.created).toBe(true);
    const call = orders.create.mock.calls[0];
    expect(call[1]).toBe('203.0.113.7'); // clientIp
    expect(call[2]).toBeUndefined(); // user
    expect(call[3]).toBe('Mozilla/5.0 (test)'); // userAgent
    expect(call[4]).toMatchObject({ ingest: 'external_store', storeId: 'store-1' });
  });

  it('reconcile shape (client_details only / buyerIp annotation) also passes through', async () => {
    const { svc, orders } = makeSvc();
    await svc.ingest('store-1', {
      ...SHOPIFY_ORDER,
      buyerIp: '198.51.100.9',
    } as any, { type: 'RECONCILE', provider: 'shopify' });
    expect(orders.create.mock.calls[0][1]).toBe('198.51.100.9');
  });

  it('no IP in payload: undefined, order still ingests (BR-13)', async () => {
    const { svc, orders } = makeSvc();
    const res = await svc.ingest('store-1', { ...SHOPIFY_ORDER } as any, {
      type: 'WEBHOOK',
      provider: 'shopify',
    });
    expect(res.created).toBe(true);
    expect(orders.create.mock.calls[0][1]).toBeUndefined();
    expect(orders.create.mock.calls[0][3]).toBeUndefined();
  });
});
