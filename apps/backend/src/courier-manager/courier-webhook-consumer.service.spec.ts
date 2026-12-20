import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { HttpException, NotFoundException } from '@nestjs/common';
import {
  CourierWebhookConsumerService,
  courierWebhookRetryBackoffMs,
  parseCourierWebhookConsumerConfig,
} from './courier-webhook-consumer.service';

/**
 * Go courier webhook intake — Node consumer (GO-DESIGN §3.5): poll-claim
 * applies ledger rows through the existing CourierWebhookService handlers.
 * Dark by default; 404 -> DEAD/ORDER_NOT_FOUND no-retry; transient ->
 * backoff reschedule, DEAD after max attempts; attempt row completed only
 * on a final outcome.
 */
describe('CourierWebhookConsumerService', () => {
  const ENV_KEYS = [
    'COURIER_WEBHOOK_CONSUMER_ENABLED',
    'COURIER_WEBHOOK_POLL_MS',
    'COURIER_WEBHOOK_MAX_ATTEMPTS',
    'WORKER_MODE',
  ];
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  function event(overrides: Record<string, unknown> = {}) {
    return {
      id: 'evt-1',
      courier: 'steadfast',
      payload: { consignment_id: 'C-1', status: 'delivered' },
      authResult: 'MATCHED',
      attemptId: 'att-1',
      correlationId: 'corr-1',
      consignmentId: 'C-1',
      invoice: null,
      notificationType: 'delivery_status',
      attempts: 1,
      receivedAt: new Date('2026-12-10T00:00:00Z'),
      ...overrides,
    };
  }

  function makeConsumer(claimed: unknown[] = [event()]) {
    const prisma: any = {
      $queryRaw: jest.fn(),
      courierWebhookEvent: {
        update: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const webhookSvc: any = {
      handleSteadfast: jest
        .fn()
        .mockResolvedValue({ status: 'success', message: 'ok' }),
      handlePathao: jest
        .fn()
        .mockResolvedValue({ status: 'success', message: 'ok' }),
      handleRedx: jest
        .fn()
        .mockResolvedValue({ status: 'success', message: 'ok' }),
      handleCarrybee: jest
        .fn()
        .mockResolvedValue({ status: 'success', message: 'ok' }),
    };
    const attempts: any = {
      completeAttempt: jest.fn().mockResolvedValue(undefined),
    };
    const registry: any = {
      list: jest
        .fn()
        .mockReturnValue([
          {
            id: '11111111-1111-4111-8111-111111111111',
            slug: 'acme',
            status: 'ACTIVE',
          },
        ]),
    };
    // SQL bookkeeping fake: claim returns queued batches, updateEvent
    // mirrors onto the delegate mock (Prisma-shaped assertions kept),
    // sweep deletes nothing.
    const claimCalls: { sql: string; params: unknown[] }[] = [];
    let batches: unknown[][] = [claimed];
    const state = { failClaim: false };
    const database: any = {
      withTenant: async (_t: string, fn: any) =>
        fn({
          query: async (sql: string, params: unknown[] = []) => {
            if (sql.includes('SKIP LOCKED')) {
              claimCalls.push({ sql, params });
              if (state.failClaim)
                throw new Error('relation does not exist');
              return batches.shift() ?? [];
            }
            if (sql.startsWith('UPDATE "CourierWebhookEvent" SET')) {
              const sets = sql
                .slice(sql.indexOf('SET') + 3, sql.indexOf('WHERE'))
                .split(',')
                .map((s) => s.trim().replace(/"/g, '').split(' ')[0]);
              const data: Record<string, unknown> = {};
              sets.forEach((k, i) => (data[k] = params[i + 2]));
              await prisma.courierWebhookEvent.update({
                where: { id: params[1] },
                data,
              });
              return [{ id: params[1] }];
            }
            return [];
          },
        }),
    };
    const consumer = new CourierWebhookConsumerService(
      prisma, webhookSvc, attempts, registry, database,
    );
    return {
      consumer, prisma, webhookSvc, attempts, registry, claimCalls, state,
      setClaimBatches: (b: unknown[][]) => { batches = b; },
    };
  }

  describe('config — dark by default', () => {
    it('disabled unless COURIER_WEBHOOK_CONSUMER_ENABLED is exactly true', () => {
      expect(parseCourierWebhookConsumerConfig({}).enabled).toBe(false);
      expect(
        parseCourierWebhookConsumerConfig({
          COURIER_WEBHOOK_CONSUMER_ENABLED: '1',
        }).enabled,
      ).toBe(false);
      expect(
        parseCourierWebhookConsumerConfig({
          COURIER_WEBHOOK_CONSUMER_ENABLED: 'true',
        }).enabled,
      ).toBe(true);
    });

    it('defaults poll 1000ms / maxAttempts 8, clamps junk', () => {
      expect(parseCourierWebhookConsumerConfig({})).toEqual({
        enabled: false,
        pollMs: 1000,
        maxAttempts: 8,
      });
      expect(
        parseCourierWebhookConsumerConfig({
          COURIER_WEBHOOK_POLL_MS: '50',
          COURIER_WEBHOOK_MAX_ATTEMPTS: '0',
        }),
      ).toMatchObject({ pollMs: 1000, maxAttempts: 8 });
      expect(
        parseCourierWebhookConsumerConfig({
          COURIER_WEBHOOK_POLL_MS: '250',
          COURIER_WEBHOOK_MAX_ATTEMPTS: '3',
        }),
      ).toMatchObject({ pollMs: 250, maxAttempts: 3 });
    });

    it('onModuleInit starts no timer when disabled', () => {
      const { consumer, prisma } = makeConsumer();
      consumer.onModuleInit();
      expect((consumer as any).timer).toBeNull();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      consumer.onModuleDestroy();
    });

    it('backoff schedule is 1m/10m/1h/6h/24h capped', () => {
      expect(courierWebhookRetryBackoffMs(1)).toBe(60_000);
      expect(courierWebhookRetryBackoffMs(2)).toBe(600_000);
      expect(courierWebhookRetryBackoffMs(3)).toBe(3_600_000);
      expect(courierWebhookRetryBackoffMs(4)).toBe(21_600_000);
      expect(courierWebhookRetryBackoffMs(5)).toBe(86_400_000);
      expect(courierWebhookRetryBackoffMs(99)).toBe(86_400_000);
    });
  });

  it('claims with SKIP LOCKED + per-consignment ordering guard and applies via the existing handler', async () => {
    const { consumer, prisma, webhookSvc, attempts, claimCalls } = makeConsumer();
    const handled = await consumer.poll();
    expect(handled).toBe(1);

    const text = claimCalls[0].sql;
    expect(text).toContain('FOR UPDATE SKIP LOCKED');
    expect(text).toContain('NOT EXISTS');
    expect(text).toContain("earlier.status IN ('PENDING', 'PROCESSING')");
    expect(text).toContain("c.status = 'PROCESSING'"); // stale-lock reclaim

    expect(webhookSvc.handleSteadfast).toHaveBeenCalledWith({
      consignment_id: 'C-1',
      status: 'delivered',
    });
    expect(prisma.courierWebhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      data: expect.objectContaining({
        status: 'PROCESSED',
        lockedAt: null,
        lockedBy: null,
      }),
    });
    expect(attempts.completeAttempt).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({
        outcome: 'SUCCESS',
        responseStatus: 200,
        authResult: 'MATCHED',
        consignmentId: 'C-1',
        message: 'ok',
      }),
    );
  });

  it('dispatches each courier to its handler with ack-status parity (202 pathao/carrybee)', async () => {
    const { consumer, webhookSvc, attempts } = makeConsumer([
      event({ id: 'e-p', courier: 'pathao', attemptId: 'a-p' }),
      event({ id: 'e-c', courier: 'carrybee', attemptId: 'a-c' }),
      event({ id: 'e-r', courier: 'redx', attemptId: 'a-r' }),
    ]);
    await consumer.poll();
    expect(webhookSvc.handlePathao).toHaveBeenCalledTimes(1);
    expect(webhookSvc.handleCarrybee).toHaveBeenCalledTimes(1);
    expect(webhookSvc.handleRedx).toHaveBeenCalledTimes(1);
    // Parallel across consignments/couriers: completion order is not
    // part of the contract, the ack statuses are.
    const statuses = attempts.completeAttempt.mock.calls
      .map((c: any[]) => c[1].responseStatus)
      .sort();
    expect(statuses).toEqual([200, 202, 202]);
  });

  it('404 -> DEAD + ORDER_NOT_FOUND, no retry reschedule', async () => {
    const { consumer, prisma, webhookSvc, attempts } = makeConsumer();
    webhookSvc.handleSteadfast.mockRejectedValue(
      new NotFoundException('Order not found'),
    );
    await consumer.poll();
    expect(prisma.courierWebhookEvent.update).toHaveBeenCalledWith({
      where: { id: 'evt-1' },
      data: expect.objectContaining({ status: 'DEAD' }),
    });
    expect(attempts.completeAttempt).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({
        outcome: 'ORDER_NOT_FOUND',
        failureStage: 'ORDER_RESOLUTION',
        responseStatus: 404,
      }),
    );
  });

  it('other 4xx -> DEAD + PAYLOAD_INVALID', async () => {
    const { consumer, prisma, webhookSvc, attempts } = makeConsumer();
    webhookSvc.handleSteadfast.mockRejectedValue(
      new HttpException('bad payload', 400),
    );
    await consumer.poll();
    expect(prisma.courierWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'DEAD' }),
      }),
    );
    expect(attempts.completeAttempt).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({ outcome: 'PAYLOAD_INVALID' }),
    );
  });

  it('transient failure reschedules PENDING with backoff and leaves the attempt open', async () => {
    const { consumer, prisma, webhookSvc, attempts } = makeConsumer([
      event({ attempts: 2 }),
    ]);
    webhookSvc.handleSteadfast.mockRejectedValue(new Error('db down'));
    const before = Date.now();
    await consumer.poll();
    const update = prisma.courierWebhookEvent.update.mock.calls[0][0];
    expect(update.data.status).toBe('PENDING');
    expect(update.data.lockedAt).toBeNull();
    expect(update.data.lastError).toContain('db down');
    const delay = update.data.nextAttemptAt.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(600_000 - 1000);
    expect(delay).toBeLessThanOrEqual(600_000 + 5000);
    expect(attempts.completeAttempt).not.toHaveBeenCalled();
  });

  it('transient failure at max attempts -> DEAD + PROCESSING_ERROR', async () => {
    process.env.COURIER_WEBHOOK_MAX_ATTEMPTS = '3';
    const { consumer, prisma, webhookSvc, attempts } = makeConsumer([
      event({ attempts: 3 }),
    ]);
    webhookSvc.handleSteadfast.mockRejectedValue(new Error('still down'));
    await consumer.poll();
    expect(prisma.courierWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'DEAD' }),
      }),
    );
    expect(attempts.completeAttempt).toHaveBeenCalledWith(
      'att-1',
      expect.objectContaining({
        outcome: 'PROCESSING_ERROR',
        responseStatus: 500,
      }),
    );
  });

  it('unknown courier / non-object payload -> DEAD PAYLOAD_INVALID without calling a handler', async () => {
    const { consumer, prisma, webhookSvc, attempts } = makeConsumer([
      event({ id: 'e-x', courier: 'dhl', attemptId: 'a-x' }),
      event({ id: 'e-y', payload: ['not', 'object'], attemptId: 'a-y' }),
    ]);
    await consumer.poll();
    expect(webhookSvc.handleSteadfast).not.toHaveBeenCalled();
    expect(prisma.courierWebhookEvent.update).toHaveBeenCalledTimes(2);
    expect(attempts.completeAttempt).toHaveBeenCalledTimes(2);
    for (const call of attempts.completeAttempt.mock.calls) {
      expect(call[1].outcome).toBe('PAYLOAD_INVALID');
    }
  });

  it('claim failure is swallowed (dark deploy before migration) and poll returns 0', async () => {
    const { consumer, state } = makeConsumer();
    state.failClaim = true;
    await expect(consumer.poll()).resolves.toBe(0);
  });

  it('worker-mode placement: api does not start the consumer, worker/all do', () => {
    process.env.COURIER_WEBHOOK_CONSUMER_ENABLED = 'true';
    process.env.WORKER_MODE = 'api';
    const api = makeConsumer().consumer;
    api.onModuleInit();
    expect((api as any).timer).toBeNull();
    api.onModuleDestroy();

    for (const mode of ['worker', 'all']) {
      process.env.WORKER_MODE = mode;
      const consumer = makeConsumer().consumer;
      consumer.onModuleInit();
      expect((consumer as any).timer).not.toBeNull();
      consumer.onModuleDestroy();
    }
  });

  it('claims batch 100 and drains full batches within one poll', async () => {
    const full = Array.from({ length: 100 }, (_, i) =>
      event({ id: `e-${i}`, consignmentId: `C-${i}`, attemptId: `a-${i}` }),
    );
    const { consumer, webhookSvc, claimCalls, setClaimBatches } = makeConsumer();
    setClaimBatches([full, [event({ id: 'e-last', consignmentId: 'C-last' })]]);
    const handled = await consumer.poll();
    expect(handled).toBe(101);
    expect(claimCalls).toHaveLength(2);
    // LIMIT is a bound parameter: the first claim asks for 100.
    expect(claimCalls[0].params).toContain(100);
    expect(webhookSvc.handleSteadfast).toHaveBeenCalledTimes(101);
  });

  it('applies in parallel across consignments, sequentially within one', async () => {
    const { consumer, webhookSvc } = makeConsumer([
      event({
        id: 'a-1',
        consignmentId: 'A',
        payload: { n: 'a1' },
        receivedAt: new Date('2026-12-10T00:00:01Z'),
      }),
      event({
        id: 'a-2',
        consignmentId: 'A',
        payload: { n: 'a2' },
        receivedAt: new Date('2026-12-10T00:00:02Z'),
      }),
      event({
        id: 'b-1',
        consignmentId: 'B',
        payload: { n: 'b1' },
        receivedAt: new Date('2026-12-10T00:00:03Z'),
      }),
    ]);
    const order: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    webhookSvc.handleSteadfast.mockImplementation(async (body: any) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(`start-${body.n}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end-${body.n}`);
      inFlight--;
      return { status: 'success', message: 'ok' };
    });
    await consumer.poll();
    expect(maxInFlight).toBeGreaterThan(1); // A and B overlapped
    expect(order.indexOf('end-a1')).toBeLessThan(order.indexOf('start-a2'));
  });

  it('applies a claimed batch sequentially in receivedAt order', async () => {
    const order: string[] = [];
    const { consumer, webhookSvc } = makeConsumer([
      event({
        id: 'e-2',
        payload: { consignment_id: 'C-1', n: 2 },
        receivedAt: new Date('2026-12-10T00:00:02Z'),
      }),
      event({
        id: 'e-1',
        payload: { consignment_id: 'C-1', n: 1 },
        receivedAt: new Date('2026-12-10T00:00:01Z'),
      }),
    ]);
    webhookSvc.handleSteadfast.mockImplementation(async (body: any) => {
      order.push(`start-${body.n}`);
      await new Promise((r) => setTimeout(r, body.n === 1 ? 20 : 0));
      order.push(`end-${body.n}`);
      return { status: 'success', message: 'ok' };
    });
    await consumer.poll();
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });
});
