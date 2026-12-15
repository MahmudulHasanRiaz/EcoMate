/**
 * Bridge v1 extensions — provider layer (docs/ecomate-bridge-extensions.md).
 *
 * Covers: inbound request signing (EcoMate -> bridge), config/payment/
 * review pushes, widened order-status targets (manifest opt-in), extension
 * webhook topics (manifest-declared only), and the size_chart custom field.
 * Same MockFetch seam + store fixture as bridge-conformance.spec.ts.
 */
import {
  BRIDGE_EXTENSION_WEBHOOK_TOPICS,
  BRIDGE_STATUS_TARGETS,
  BRIDGE_WEBHOOK_TOPICS,
  CustomBridgeProvider,
  bridgeFieldToPayload,
  bridgeManifestToCapabilities,
} from '../custom-bridge.provider';
import { signCustomDelivery } from '../webhook-crypto';
import { isAllowedCustomField } from '../../sync/field-matrix';
import { MockFetch, buildStoreUnit, jsonResponse } from './fixtures';

const STORE = () => buildStoreUnit('CUSTOM');
const SECRET = 'wh_custom_secret'; // fixtures.ts CUSTOM webhookSecret

interface ManifestOpts {
  targets?: string[];
  webhookTopics?: string[];
  manifestStatus?: number;
}

function wired(opts: ManifestOpts = {}): {
  provider: CustomBridgeProvider;
  mock: MockFetch;
} {
  const mock = new MockFetch();
  mock.onAll((url, init) => {
    if (url.endsWith('/.well-known/ecomate-bridge')) {
      if (opts.manifestStatus && opts.manifestStatus !== 200) {
        return jsonResponse(opts.manifestStatus, { message: 'down' });
      }
      return jsonResponse(200, {
        bridge: 'ecomate-bridge/1.0',
        storeId: 'bridge-store-1',
        capabilities: {
          orderStatusUpdateTargets: opts.targets ?? ['cancelled', 'completed'],
        },
        webhookTopics: opts.webhookTopics ?? [...BRIDGE_WEBHOOK_TOPICS],
      });
    }
    if (url.endsWith('/bridge/v1/webhooks') && (init?.method ?? 'GET') === 'GET') {
      return jsonResponse(200, { webhooks: [] });
    }
    return jsonResponse(200, { ok: true });
  });
  return { provider: new CustomBridgeProvider(mock.fetch), mock };
}

function callTo(mock: MockFetch, suffix: string, method = 'POST') {
  return mock.calls.find(
    (c) => c.url.endsWith(suffix) && (c.init?.method ?? 'GET') === method,
  );
}

describe('Bridge v1 extensions (provider layer)', () => {
  describe('inbound request signing', () => {
    it('signs bridge calls when a webhook secret is configured (valid HMAC over deliveryId.timestamp.rawBody)', async () => {
      const { provider, mock } = wired();
      await provider.pushBridgeConfig(STORE(), { coupons: [] });
      const call = callTo(mock, '/bridge/v1/config');
      const headers = call?.init?.headers ?? {};
      expect(headers.Authorization).toBe('Bearer bridge_test_key');
      const deliveryId = headers['x-ecomate-delivery-id'];
      const timestamp = headers['x-ecomate-timestamp'];
      expect(deliveryId).toBeTruthy();
      expect(Math.abs(Date.now() / 1000 - Number(timestamp))).toBeLessThan(60);
      expect(headers['x-ecomate-signature']).toBe(
        signCustomDelivery(
          SECRET,
          deliveryId,
          timestamp,
          Buffer.from(String(call?.init?.body ?? ''), 'utf8'),
        ),
      );
    });

    it('signs the manifest GET over an empty raw body', async () => {
      const { provider, mock } = wired();
      await provider.resolveCapabilities(STORE());
      const call = callTo(mock, '/.well-known/ecomate-bridge', 'GET');
      const headers = call?.init?.headers ?? {};
      expect(headers['x-ecomate-signature']).toBe(
        signCustomDelivery(
          SECRET,
          headers['x-ecomate-delivery-id'],
          headers['x-ecomate-timestamp'],
          Buffer.from('', 'utf8'),
        ),
      );
    });

    it('sends no signature headers without a secret (bearer-only backward compat)', async () => {
      const { provider, mock } = wired();
      const store = buildStoreUnit('CUSTOM', {
        secrets: { webhookSecret: '' },
      });
      await provider.pushBridgeConfig(store, { coupons: [] });
      const headers = callTo(mock, '/bridge/v1/config')?.init?.headers ?? {};
      expect(headers.Authorization).toBe('Bearer bridge_test_key');
      expect(headers['x-ecomate-signature']).toBeUndefined();
      expect(headers['x-ecomate-delivery-id']).toBeUndefined();
      expect(headers['x-ecomate-timestamp']).toBeUndefined();
    });
  });

  describe('extension pushes', () => {
    it('pushBridgeConfig POSTs the config verbatim to /bridge/v1/config', async () => {
      const { provider, mock } = wired();
      const config = {
        coupons: [{ code: 'EID10', type: 'percent', value: 10, active: true }],
        currency: { code: 'BDT', symbol: '৳' },
      };
      await expect(provider.pushBridgeConfig(STORE(), config)).resolves.toEqual({
        ok: true,
      });
      const call = callTo(mock, '/bridge/v1/config');
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual(config);
    });

    it('pushOrderPayment POSTs {status} to /bridge/v1/orders/{id}/payment', async () => {
      const { provider, mock } = wired();
      await expect(
        provider.pushOrderPayment(STORE(), { providerId: 'ord/1' }, 'paid'),
      ).resolves.toMatchObject({ ok: true });
      const call = callTo(mock, '/bridge/v1/orders/ord%2F1/payment');
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual({
        status: 'paid',
      });
    });

    it('pushOrderPayment carries ecomate_order_number when given (dual-number)', async () => {
      const { provider, mock } = wired();
      await provider.pushOrderPayment(
        STORE(),
        { providerId: 'ord-1' },
        'paid',
        'ORD-260101-0001',
      );
      const call = callTo(mock, '/bridge/v1/orders/ord-1/payment');
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual({
        status: 'paid',
        ecomate_order_number: 'ORD-260101-0001',
      });
    });

    it('writeOrderNumber rides a same-status push when the manifest declares it', async () => {
      const { provider, mock } = wired({
        targets: ['pending', 'confirmed', 'delivered', 'cancelled'],
      });
      await expect(
        provider.writeOrderNumber(
          STORE(),
          { providerId: 'ord-1' },
          'ORD-260101-0001',
          'Confirmed',
        ),
      ).resolves.toMatchObject({ ok: true });
      const call = callTo(mock, '/bridge/v1/orders/ord-1/status');
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual({
        target: 'confirmed',
        ecomate_order_number: 'ORD-260101-0001',
      });
    });

    it('writeOrderNumber skips explicitly when the status target is undeclared', async () => {
      const { provider, mock } = wired({ targets: ['cancelled', 'completed'] });
      await expect(
        provider.writeOrderNumber(
          STORE(),
          { providerId: 'ord-1' },
          'ORD-260101-0001',
          'Confirmed',
        ),
      ).resolves.toMatchObject({
        ok: true,
        skipped: true,
        reason: 'STATUS_TARGET_UNDECLARED:confirmed',
      });
      expect(callTo(mock, '/bridge/v1/orders/ord-1/status')).toBeUndefined();
    });

    it('pushReview POSTs the review payload to /bridge/v1/reviews', async () => {
      const { provider, mock } = wired();
      const review = {
        id: 'rev-1',
        product_sku: 'SKU-1',
        author_name: 'Ayesha',
        rating: 5,
        title: 'Great',
        body: 'Loved it',
        status: 'approved' as const,
      };
      await expect(provider.pushReview(STORE(), review)).resolves.toEqual({
        ok: true,
      });
      const call = callTo(mock, '/bridge/v1/reviews');
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual(review);
    });
  });

  describe('widened order-status targets', () => {
    it('canonical vocabulary is widened; declared defaults stay cancelled/completed', () => {
      expect([...BRIDGE_STATUS_TARGETS]).toEqual([
        'cancelled',
        'completed',
        'on-hold',
        'confirmed',
        'processing',
        'shipped',
        'delivered',
        'returned',
        'refunded',
      ]);
      expect(
        new CustomBridgeProvider().declaredCapabilities.orderStatusUpdateTargets,
      ).toEqual(['cancelled', 'completed']);
    });

    it('manifest-declared widened targets survive intersection; unknown ones drop', () => {
      const caps = bridgeManifestToCapabilities(
        {
          storeId: 'x',
          capabilities: {
            orderStatusUpdateTargets: ['shipped', 'delivered', 'weird'],
          },
        },
        new CustomBridgeProvider().declaredCapabilities,
      );
      expect(caps.orderStatusUpdateTargets).toEqual(['shipped', 'delivered']);
    });

    it('pushes a widened target with courier + note when the manifest declares it', async () => {
      const { provider, mock } = wired({
        targets: ['cancelled', 'completed', 'confirmed', 'shipped'],
      });
      await expect(
        provider.pushOrderStatus(STORE(), { providerId: 'ord-9' }, 'shipped', {
          courier: { name: 'Steadfast', tracking_id: 'TRK1' },
          note: 'On its way',
        }),
      ).resolves.toMatchObject({ ok: true });
      const call = callTo(mock, '/bridge/v1/orders/ord-9/status');
      expect(JSON.parse(String(call?.init?.body ?? '{}'))).toEqual({
        target: 'shipped',
        courier: { name: 'Steadfast', tracking_id: 'TRK1' },
        note: 'On its way',
      });
    });

    it('rejects a widened target the manifest does not declare (no status POST)', async () => {
      const { provider, mock } = wired(); // targets: cancelled/completed
      await expect(
        provider.pushOrderStatus(STORE(), { providerId: 'ord-9' }, 'shipped'),
      ).rejects.toThrow(/ORDER_STATUS_TARGET_UNSUPPORTED/);
      expect(callTo(mock, '/bridge/v1/orders/ord-9/status')).toBeUndefined();
    });
  });

  describe('extension webhook topics', () => {
    it('registers extension topics only when the manifest declares them', async () => {
      const { provider, mock } = wired({
        webhookTopics: [...BRIDGE_WEBHOOK_TOPICS, ...BRIDGE_EXTENSION_WEBHOOK_TOPICS],
      });
      const res = await provider.ensureWebhooks(STORE(), 'https://api.example.test');
      const expected = [...BRIDGE_WEBHOOK_TOPICS, ...BRIDGE_EXTENSION_WEBHOOK_TOPICS];
      expect(res.topics).toEqual(expected);
      expect(res.created).toEqual(expected);
      const post = callTo(mock, '/bridge/v1/webhooks');
      expect(JSON.parse(String(post?.init?.body ?? '{}'))).toMatchObject({
        topics: expected,
      });
    });

    it('registers only the declared subset of extension topics', async () => {
      const { provider } = wired({
        webhookTopics: [...BRIDGE_WEBHOOK_TOPICS, 'checkout.lead'],
      });
      const res = await provider.ensureWebhooks(STORE(), 'https://api.example.test');
      expect(res.topics).toEqual([...BRIDGE_WEBHOOK_TOPICS, 'checkout.lead']);
    });

    it('base topics only when the manifest declares none', async () => {
      const { provider, mock } = wired();
      const res = await provider.ensureWebhooks(STORE(), 'https://api.example.test');
      expect(res.topics).toEqual(BRIDGE_WEBHOOK_TOPICS);
      const post = callTo(mock, '/bridge/v1/webhooks');
      expect(JSON.parse(String(post?.init?.body ?? '{}'))).toMatchObject({
        topics: BRIDGE_WEBHOOK_TOPICS,
      });
    });

    it('base topics only when the manifest fetch fails', async () => {
      const { provider } = wired({ manifestStatus: 500 });
      const res = await provider.ensureWebhooks(STORE(), 'https://api.example.test');
      expect(res.ok).toBe(true);
      expect(res.topics).toEqual(BRIDGE_WEBHOOK_TOPICS);
      expect(res.created).toEqual(BRIDGE_WEBHOOK_TOPICS);
    });
  });

  describe('size_chart custom field', () => {
    it('is allowlisted and passes through bridgeFieldToPayload; secret-like keys still drop', () => {
      expect(isAllowedCustomField('size_chart')).toBe(true);
      const rows = [{ size: 'M', chest: '38' }];
      const payload = bridgeFieldToPayload(
        {
          name: 'Tee',
          customFields: { size_chart: rows, api_secret: 'nope' },
        },
        new CustomBridgeProvider().declaredCapabilities,
      );
      expect(payload.custom_fields).toEqual({ size_chart: rows });
    });
  });
});
