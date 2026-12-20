import { createHmac } from 'crypto';
jest.mock('@nestjs/bullmq', () => ({ InjectQueue: () => () => undefined }), {
  virtual: true,
});
jest.mock('bullmq', () => ({}), { virtual: true });
jest.mock('./marketing-sync.processor', () => ({
  enqueueMarketingSync: jest.fn(async () => ({})),
}));

import { MarketingWebhooksController } from './marketing-webhooks.controller';
import { runWithTenant } from '../tenancy/tenant-context';

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function makeController(secret: string | null) {
  const created: unknown[] = [];
  // SQL fake for DatabaseService: secret setting read, pinned
  // replay-probe select ([] = no recent duplicate), raw-payload
  // insert. Tenant context is entered per test below.
  const database = {
    withTenant: jest.fn(
      async (
        _tenantId: string,
        fn: (tx: { query: jest.Mock }) => Promise<unknown>,
      ) =>
        fn({
          query: jest.fn(async (sql: string, params: unknown[] = []) => {
            if (sql.includes('FROM "SystemSetting"')) {
              return secret ? [{ value: secret }] : [];
            }
            if (sql.includes('INSERT INTO "MarketingRawPayload"')) {
              created.push(params);
              return [];
            }
            if (sql.includes('FROM "MarketingRawPayload"')) return [];
            return [];
          }),
        }),
    ),
  };
  const queue = { add: jest.fn(async () => ({})) };
  const controller = new MarketingWebhooksController(
    {} as never,
    queue as never,
    database as never,
  );
  return { controller, created };
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('MarketingWebhooksController.event (fail-closed signature)', () => {
  const payload = { object: 'unknown', id: '123' };
  const raw = Buffer.from(JSON.stringify(payload));

  it('rejects when no app secret is configured (never fail-open)', async () => {
    const { controller, created } = makeController(null);
    await expect(
      inTenant(() =>
        controller.event(payload, 'sha256=deadbeef', { rawBody: raw }),
      ),
    ).rejects.toThrow('Invalid signature');
    expect(created).toHaveLength(0);
  });

  it('rejects a bad signature when a secret is configured', async () => {
    const { controller, created } = makeController('test-secret');
    await expect(
      inTenant(() =>
        controller.event(payload, 'sha256=' + '0'.repeat(64), {
          rawBody: raw,
        }),
      ),
    ).rejects.toThrow('Invalid signature');
    expect(created).toHaveLength(0);
  });

  it('rejects when the raw body was not captured', async () => {
    const { controller } = makeController('test-secret');
    const sig =
      'sha256=' + createHmac('sha256', 'test-secret').update(raw).digest('hex');
    await expect(
      inTenant(() => controller.event(payload, sig, {})),
    ).rejects.toThrow('Invalid signature');
  });

  it('accepts a valid HMAC over the raw bytes', async () => {
    const { controller, created } = makeController('test-secret');
    const sig =
      'sha256=' + createHmac('sha256', 'test-secret').update(raw).digest('hex');
    await expect(
      inTenant(() => controller.event(payload, sig, { rawBody: raw })),
    ).resolves.toEqual({ received: true });
    expect(created).toHaveLength(1);
  });
});
