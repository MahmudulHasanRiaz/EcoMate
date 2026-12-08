import {
  classifyInboxEvent,
  decodeInboxEnvelope,
  InboxEventsConsumerService,
} from '../inbox-events-consumer.service';
import type { InboxEvent } from '../inbox-events.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

function envelope(event: Partial<InboxEvent>): string {
  return JSON.stringify({
    version: 1,
    event: {
      id: 'evt-1',
      type: 'inbox.message',
      tenantId: TENANT,
      conversationId: 'conv-1',
      at: '2026-12-08T12:00:00.000Z',
      ...event,
    },
  });
}

function messageEvent(
  direction: string,
  status: string,
): Partial<InboxEvent> {
  return {
    message: {
      id: 'msg-1',
      conversationId: 'conv-1',
      direction,
      body: 'hi',
      status,
      createdAt: '2026-12-08T12:00:00.000Z',
    },
  };
}

describe('decodeInboxEnvelope', () => {
  it('accepts a v1 envelope with tenant', () => {
    expect(decodeInboxEnvelope(envelope(messageEvent('INBOUND', 'RECEIVED'))))
      .toMatchObject({ version: 1, event: { tenantId: TENANT } });
  });

  it('rejects wrong version, missing tenant, and garbage', () => {
    expect(
      decodeInboxEnvelope(
        JSON.stringify({ version: 2, event: { id: 'e', type: 't', tenantId: TENANT } }),
      ),
    ).toBeNull();
    expect(
      decodeInboxEnvelope(
        JSON.stringify({ version: 1, event: { id: 'e', type: 't' } }),
      ),
    ).toBeNull();
    expect(decodeInboxEnvelope('not json')).toBeNull();
    expect(decodeInboxEnvelope('{}')).toBeNull();
  });
});

describe('classifyInboxEvent', () => {
  const base = {
    id: 'evt-1',
    type: 'inbox.message',
    tenantId: TENANT,
    at: '2026-12-08T12:00:00.000Z',
  } as InboxEvent;

  it('maps received / sent / failed lifecycle', () => {
    expect(
      classifyInboxEvent({ ...base, ...messageEvent('INBOUND', 'RECEIVED') }),
    ).toBe('received');
    expect(
      classifyInboxEvent({ ...base, ...messageEvent('OUTBOUND', 'SENT') }),
    ).toBe('sent');
    expect(
      classifyInboxEvent({ ...base, ...messageEvent('OUTBOUND', 'DELIVERED') }),
    ).toBe('sent');
    expect(
      classifyInboxEvent({ ...base, ...messageEvent('OUTBOUND', 'FAILED') }),
    ).toBe('failed');
    expect(
      classifyInboxEvent({ ...base, type: 'inbox.typing', message: undefined }),
    ).toBe('other');
  });
});

describe('InboxEventsConsumerService.handleRaw', () => {
  function fakeRedis(setResult: string | null) {
    return {
      set: jest.fn().mockResolvedValue(setResult),
      on: jest.fn(),
      subscribe: jest.fn().mockResolvedValue(1),
      quit: jest.fn().mockResolvedValue('OK'),
      disconnect: jest.fn(),
    };
  }

  it('dispatches once and dedupes redelivery on event id', async () => {
    const redis = fakeRedis('OK');
    const svc = new InboxEventsConsumerService(() => redis as never);
    // Simulate module init wiring the dedupe client.
    (svc as never as { dedupeRedis: unknown }).dedupeRedis = redis;

    await expect(
      svc.handleRaw(envelope(messageEvent('OUTBOUND', 'FAILED'))),
    ).resolves.toBe('failed');
    expect(svc.getCounts()).toMatchObject({ failed: 1 });
    expect(redis.set).toHaveBeenCalledWith(
      'inbox:events:seen:evt-1',
      '1',
      'EX',
      300,
      'NX',
    );

    redis.set.mockResolvedValue(null);
    await expect(
      svc.handleRaw(envelope(messageEvent('OUTBOUND', 'FAILED'))),
    ).resolves.toBeNull();
    expect(svc.getCounts()).toMatchObject({ failed: 1 });
  });

  it('ignores invalid envelopes without throwing', async () => {
    const svc = new InboxEventsConsumerService(() => null);
    await expect(svc.handleRaw('garbage')).resolves.toBeNull();
    await expect(
      svc.handleRaw(JSON.stringify({ version: 99, event: {} })),
    ).resolves.toBeNull();
    expect(svc.getCounts()).toEqual({
      received: 0,
      sent: 0,
      failed: 0,
      other: 0,
    });
  });

  it('fails open when dedupe Redis errors (audit event not dropped)', async () => {
    const redis = fakeRedis(null);
    redis.set.mockRejectedValue(new Error('redis down'));
    const svc = new InboxEventsConsumerService(() => redis as never);
    (svc as never as { dedupeRedis: unknown }).dedupeRedis = redis;
    await expect(
      svc.handleRaw(envelope(messageEvent('INBOUND', 'RECEIVED'))),
    ).resolves.toBe('received');
  });
});
