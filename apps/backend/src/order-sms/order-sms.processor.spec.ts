import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { OrderSmsProcessor } from './order-sms.processor';

function build(log: Record<string, unknown>, canUse = true) {
  const prisma = {
    orderSmsLog: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'log-1',
        orderId: 'order-1',
        displayId: '#1001',
        eventType: 'order_confirmed',
        recipient: '+8801712345678',
        message: 'Order #1001 confirmed',
        status: 'queued',
        transitionId: 'transition-1',
        ...log,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    orderStatusTransition: {
      findFirst: jest.fn().mockResolvedValue({ id: 'transition-1' }),
    },
  };
  const flags = { canUse: jest.fn().mockReturnValue(canUse) };
  const proc = new OrderSmsProcessor(attachSqlFake(prisma as never), flags as never, undefined, attachSqlFake(prisma as never) as never);
  return { proc, prisma };
}

const job = (attemptsMade = 0) =>
  ({
    data: { tenantId: 'tenant-1', logId: 'log-1' },
    attemptsMade,
    opts: { attempts: 5 },
    token: 'token-1',
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
  }) as never;

describe('OrderSmsProcessor', () => {
  const origFetch = global.fetch;
  const origEnv = { ...process.env };
  beforeEach(() => {
    process.env.PLATFORM_API_URL = 'http://platform.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
  });
  afterEach(() => {
    global.fetch = origFetch;
    process.env = { ...origEnv };
  });

  it('settles sent with provider response, segments and balance', async () => {
    const { proc, prisma } = build({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: true,
        remaining: 41,
        segments: 2,
        messageId: 'msg-7',
      }),
    }) as never;
    await (proc as never as { handle(j: never): Promise<void> }).handle(job());
    const data = prisma.orderSmsLog.update.mock.calls[0][0].data;
    expect(data.status).toBe('sent');
    expect(data.providerMessageId).toBe('msg-7');
    expect(data.segments).toBe(2);
    expect(data.costUnits).toBe(2);
    expect(data.remainingBalanceAfter).toBe(41);
    expect(data.sentAt).toBeInstanceOf(Date);
    // Tenant-SMS relay, reference = log id (platform namespaces it
    // `order-sms:`): retries never double-charge.
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain(
      '/internal/tenant-sms/send',
    );
    const body = JSON.parse(
      (global.fetch as jest.Mock).mock.calls[0][1].body,
    );
    expect(body.reference).toBe('log-1');
  });

  it('settles failed (no retry) on balance exhausted, cost 0', async () => {
    const { proc, prisma } = build({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: false,
        reason: 'sms_balance_exhausted',
        remaining: 0,
        segments: 1,
      }),
    }) as never;
    await expect(
      (proc as never as { handle(j: never): Promise<void> }).handle(job()),
    ).rejects.toThrow(/sms_balance_exhausted/);
    const data = prisma.orderSmsLog.update.mock.calls[0][0].data;
    expect(data.status).toBe('failed');
    expect(data.error).toBe('sms_balance_exhausted');
    expect(data.costUnits).toBe(0);
  });

  it('send_failed stays queued in the outbox and the job is delayed, never settled failed', async () => {
    const { proc, prisma } = build({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: false,
        reason: 'send_failed',
        remaining: 9,
        segments: 1,
      }),
    }) as never;
    const first = job(0) as never as { moveToDelayed: jest.Mock };
    await expect(
      (proc as never as { handle(j: never): Promise<void> }).handle(first as never),
    ).rejects.toThrow(/gateway_unavailable/);
    // Row stays queued (no status settle), attempt recorded, job
    // delayed ~1 minute instead of burning a BullMQ retry.
    const data = prisma.orderSmsLog.update.mock.calls[0][0].data;
    expect(data.status).toBeUndefined();
    expect(data.error).toMatch(/^send_failed:/);
    expect(first.moveToDelayed).toHaveBeenCalledTimes(1);
    const delayedUntil = first.moveToDelayed.mock.calls[0][0] as number;
    expect(delayedUntil).toBeGreaterThan(Date.now() + 50_000);
    expect(delayedUntil).toBeLessThan(Date.now() + 100_000);
  });

  it('circuit open: queued jobs do not call the relay at all', async () => {
    const { proc } = build({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: false,
        reason: 'send_failed',
        remaining: 9,
        segments: 1,
      }),
    }) as never;
    const handle = (j: never) =>
      (proc as never as { handle(j: never): Promise<void> }).handle(j);
    // Three consecutive transient failures open the circuit.
    for (let i = 0; i < 3; i += 1) {
      await expect(handle(job(i))).rejects.toThrow(/gateway_unavailable/);
    }
    expect(global.fetch).toHaveBeenCalledTimes(3);
    // The next queued SMS re-delays without touching the gateway.
    const waiting = job(0) as never as { moveToDelayed: jest.Mock };
    await expect(handle(waiting as never)).rejects.toThrow(
      /gateway_circuit_open/,
    );
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(waiting.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('expires a row queued over 24h instead of sending it stale', async () => {
    const { proc, prisma } = build({
      attempts: 4,
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    global.fetch = jest.fn() as never;
    await expect(
      (proc as never as { handle(j: never): Promise<void> }).handle(job()),
    ).rejects.toThrow(/gateway_unavailable_expired/);
    expect(global.fetch).not.toHaveBeenCalled();
    const data = prisma.orderSmsLog.update.mock.calls[0][0].data;
    expect(data.status).toBe('failed');
    expect(data.error).toMatch(/^gateway_unavailable_expired:/);
  });

  it('settles sent on duplicate_reference (earlier attempt already sent)', async () => {
    const { proc, prisma } = build({
      error: 'platform_unavailable: relay HTTP 503 (ref=log-1)',
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: false,
        reason: 'duplicate_reference',
        duplicate: true,
        remaining: 40,
        segments: 1,
      }),
    }) as never;
    await (proc as never as { handle(j: never): Promise<void> }).handle(job(1));
    const data = prisma.orderSmsLog.update.mock.calls[0][0].data;
    expect(data.status).toBe('sent');
    expect(data.costUnits).toBe(1);
    expect(data.error).toBeNull();
  });

  it('send_failed retry uses a NEW attempt-suffixed reference (refunded)', async () => {
    const { proc } = build({ error: 'send_failed: retrying (ref=log-1)' });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sent: true, remaining: 39, segments: 1, messageId: 'm2' }),
    }) as never;
    await (proc as never as { handle(j: never): Promise<void> }).handle(job(1));
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body.reference).toBe('log-1:a2');
  });

  it('transient retry after send_failed reuses the attempt reference', async () => {
    const { proc } = build({
      error: 'platform_unavailable: relay HTTP 503 (ref=log-1:a2)',
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sent: true, remaining: 39, segments: 1 }),
    }) as never;
    await (proc as never as { handle(j: never): Promise<void> }).handle(job(2));
    const body = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(body.reference).toBe('log-1:a2');
  });

  it('does not retry send_failed when the refund did not complete', async () => {
    const { proc, prisma } = build({});
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        sent: false,
        reason: 'send_failed',
        refunded: false,
        remaining: 9,
        segments: 1,
      }),
    }) as never;
    await expect(
      (proc as never as { handle(j: never): Promise<void> }).handle(job(0)),
    ).rejects.toThrow(/send_failed_refund_incomplete/);
    expect(prisma.orderSmsLog.update.mock.calls[0][0].data.status).toBe('failed');
  });

  it('does not send when the transition never committed', async () => {
    const { proc, prisma } = build({});
    prisma.orderStatusTransition.findFirst.mockResolvedValue(null);
    global.fetch = jest.fn() as never;
    await expect(
      (proc as never as { handle(j: never): Promise<void> }).handle(job()),
    ).rejects.toThrow(/transition_not_committed/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(prisma.orderSmsLog.update.mock.calls[0][0].data.status).toBe('failed');
  });

  it('already-settled rows are a no-op', async () => {
    const { proc, prisma } = build({ status: 'sent' });
    global.fetch = jest.fn() as never;
    await (proc as never as { handle(j: never): Promise<void> }).handle(job());
    expect(global.fetch).not.toHaveBeenCalled();
    expect(prisma.orderSmsLog.update).not.toHaveBeenCalled();
  });
});
