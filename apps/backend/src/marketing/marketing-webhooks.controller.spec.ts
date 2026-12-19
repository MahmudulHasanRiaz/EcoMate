import { createHmac } from 'crypto';
jest.mock(
  '@nestjs/bullmq',
  () => ({ InjectQueue: () => () => undefined }),
  { virtual: true },
);
jest.mock('bullmq', () => ({}), { virtual: true });
jest.mock('./marketing-sync.processor', () => ({
  enqueueMarketingSync: jest.fn(async () => ({})),
}));

import { MarketingWebhooksController } from './marketing-webhooks.controller';

function makeController(secret: string | null) {
  const created: unknown[] = [];
  const prisma = {
    systemSetting: {
      findFirst: jest.fn(async () =>
        secret === null ? null : { value: secret },
      ),
    },
    marketingRawPayload: {
      // Replay dedupe reads recent rows (select payloadJson) before
      // storing; [] = no recent duplicate, so the event proceeds.
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: unknown) => {
        created.push(args);
        return {};
      }),
    },
  };
  const queue = { add: jest.fn(async () => ({})) };
  const controller = new MarketingWebhooksController(
    prisma as never,
    queue as never,
  );
  return { controller, prisma, created };
}

describe('MarketingWebhooksController.event (fail-closed signature)', () => {
  const payload = { object: 'unknown', id: '123' };
  const raw = Buffer.from(JSON.stringify(payload));

  it('rejects when no app secret is configured (never fail-open)', async () => {
    const { controller, created } = makeController(null);
    await expect(
      controller.event(payload, 'sha256=deadbeef', { rawBody: raw }),
    ).rejects.toThrow('Invalid signature');
    expect(created).toHaveLength(0);
  });

  it('rejects a bad signature when a secret is configured', async () => {
    const { controller, created } = makeController('test-secret');
    await expect(
      controller.event(payload, 'sha256=' + '0'.repeat(64), {
        rawBody: raw,
      }),
    ).rejects.toThrow('Invalid signature');
    expect(created).toHaveLength(0);
  });

  it('rejects when the raw body was not captured', async () => {
    const { controller } = makeController('test-secret');
    const sig =
      'sha256=' +
      createHmac('sha256', 'test-secret').update(raw).digest('hex');
    await expect(controller.event(payload, sig, {})).rejects.toThrow(
      'Invalid signature',
    );
  });

  it('accepts a valid HMAC over the raw bytes', async () => {
    const { controller, created } = makeController('test-secret');
    const sig =
      'sha256=' +
      createHmac('sha256', 'test-secret').update(raw).digest('hex');
    await expect(
      controller.event(payload, sig, { rawBody: raw }),
    ).resolves.toEqual({ received: true });
    expect(created).toHaveLength(1);
  });
});
