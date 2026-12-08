import {
  buildGoSendJob,
  GO_SEND_DEDUPE_PREFIX,
  GO_SEND_ENQUEUE_LUA,
  GO_SEND_QUEUE_KEY,
  InboxSendEnqueueService,
  isGoSendTenant,
  parseGoSendTenantIds,
} from '../inbox-send-enqueue';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('go send tenant config', () => {
  it('defaults to no Go tenants (BullMQ for all)', () => {
    expect(parseGoSendTenantIds(undefined).size).toBe(0);
    expect(isGoSendTenant(TENANT, undefined)).toBe(false);
    expect(isGoSendTenant(TENANT, '')).toBe(false);
  });

  it('matches listed tenants only, trimming whitespace', () => {
    expect(isGoSendTenant(TENANT, ` ${TENANT} , ${OTHER} `)).toBe(true);
    expect(isGoSendTenant(OTHER, TENANT)).toBe(false);
  });

  it('supports * for the final all-tenant flip', () => {
    expect(isGoSendTenant(TENANT, '*')).toBe(true);
    expect(isGoSendTenant(OTHER, '*')).toBe(true);
  });
});

describe('buildGoSendJob', () => {
  it('matches the SENDS.md job contract', () => {
    expect(
      buildGoSendJob({
        tenantId: TENANT,
        messageId: 'msg-1',
        userId: 'user-1',
        now: new Date('2026-12-08T12:00:00Z'),
      }),
    ).toEqual({
      tenantId: TENANT,
      messageId: 'msg-1',
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      idempotencyKey: 'inbox-send-msg-1',
      attempt: 1,
      enqueuedAt: '2026-12-08T12:00:00.000Z',
    });
  });
});

describe('InboxSendEnqueueService.enqueueGoSend', () => {
  function fakeRedis(evalResult: number) {
    return {
      eval: jest.fn().mockResolvedValue(evalResult),
      on: jest.fn(),
    };
  }

  it('enqueues atomically with dedupe key + queue in one Lua step', async () => {
    const redis = fakeRedis(1);
    const svc = new InboxSendEnqueueService(() => redis as never);
    await expect(
      svc.enqueueGoSend({ tenantId: TENANT, messageId: 'msg-1', userId: 'u1' }),
    ).resolves.toEqual({ enqueued: true });
    expect(redis.eval).toHaveBeenCalledWith(
      GO_SEND_ENQUEUE_LUA,
      2,
      `${GO_SEND_DEDUPE_PREFIX}msg-1`,
      GO_SEND_QUEUE_KEY,
      expect.stringContaining('"idempotencyKey":"inbox-send-msg-1"'),
      '86400',
    );
  });

  it('treats an already-enqueued message as a dedupe no-op', async () => {
    const redis = fakeRedis(0);
    const svc = new InboxSendEnqueueService(() => redis as never);
    await expect(
      svc.enqueueGoSend({ tenantId: TENANT, messageId: 'msg-1' }),
    ).resolves.toEqual({ enqueued: false });
  });

  it('throws when Redis is unconfigured instead of falling back', async () => {
    const svc = new InboxSendEnqueueService(() => null);
    await expect(
      svc.enqueueGoSend({ tenantId: TENANT, messageId: 'msg-1' }),
    ).rejects.toThrow(/Redis is not configured/);
  });

  it('propagates Redis errors (no BullMQ fallback = no double-send)', async () => {
    const redis = {
      eval: jest.fn().mockRejectedValue(new Error('redis down')),
      on: jest.fn(),
    };
    const svc = new InboxSendEnqueueService(() => redis as never);
    await expect(
      svc.enqueueGoSend({ tenantId: TENANT, messageId: 'msg-1' }),
    ).rejects.toThrow('redis down');
  });
});
