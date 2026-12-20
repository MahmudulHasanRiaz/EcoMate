import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { parseInboxChannelApps } from '../channel-apps.client';
import { InboxChannelsService } from '../inbox-channels.service';
import {
  buildGoSendJob,
  GO_SEND_REENQUEUE_LUA,
  InboxSendEnqueueService,
} from '../inbox-send-enqueue';
import {
  orderSendPartsForGo,
  parseSendParts,
  withSendPart,
} from '../inbox-send-parts';
import { InboxStuckSendSweepService } from '../inbox-stuck-send-sweep.service';

/**
 * Packet37-B (Boss inbox D3/D4/D5/D8 = A): parts unify to Go
 * {index, externalId} records in Go plan order, stuck-QUEUED
 * 5m sweep re-enqueue + alert, no SENDING, BullMQ retry
 * opts unchanged. All flag OFF by default ('inbox.claim-
 * outbox'); golden embedded-PG proof:
 * packet37b-inbox-sweep-parts.golden.spec.ts.
 */
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const entry = { owner: 'drizzle-migration', description: 't', expiry: 't' };
const REGISTRY = {
  'inbox.claim-outbox': entry,
  // Sibling inbox closures the channels service consults;
  // registered so the selector does not throw, all OFF.
  'inbox.reads': entry,
  'inbox.writes': entry,
  'inbox.webhook-ingest': entry,
  'inbox.reaction-record': entry,
  'inbox.thread-mutate': entry,
  'inbox.residue-ops': entry,
  'inbox.media-retention': entry,
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'inbox.claim-outbox',
  });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' }, fn);


describe('packet37-B D3 parts shape', () => {
  it('parses records, legacy keys and mixed arrays; drops junk', () => {
    const keys = ['text:0', 'attachment', 'catalog:0'];
    expect(
      parseSendParts(
        [{ index: 2, externalId: 'ext-c' }, { index: 0, externalId: 'ext-t' }],
        keys,
      ).records,
    ).toEqual([
      { index: 0, externalId: 'ext-t' },
      { index: 2, externalId: 'ext-c' },
    ]);
    const legacy = parseSendParts(['attachment', 'text:0'], keys, 'ext-row');
    expect(legacy.hadLegacy).toBe(true);
    expect(legacy.records).toEqual([
      { index: 0, externalId: 'ext-row' },
      { index: 1, externalId: 'ext-row' },
    ]);
    const mixed = parseSendParts(
      [
        'catalog:0',
        { index: 0, externalId: 'ext-t' },
        { index: 9, externalId: 'out-of-range' },
        { index: 'x' },
        'unknown-key',
        null,
        42,
      ],
      keys,
    );
    expect(mixed.records).toEqual([
      { index: 0, externalId: 'ext-t' },
      { index: 2, externalId: '' },
    ]);
    expect(parseSendParts(undefined, keys).records).toEqual([]);
    expect(parseSendParts('text:0', keys).records).toEqual([]);
  });

  it('withSendPart upserts sorted, one record per index', () => {
    expect(
      withSendPart([{ index: 1, externalId: 'a' }], 0, 'b'),
    ).toEqual([
      { index: 0, externalId: 'b' },
      { index: 1, externalId: 'a' },
    ]);
    expect(
      withSendPart([{ index: 0, externalId: 'old' }], 0, 'new'),
    ).toEqual([{ index: 0, externalId: 'new' }]);
  });

  it('orders plans like Go PlanWithOptions per channel', () => {
    const nodeOrder = [
      { key: 'attachment' },
      { key: 'catalog:0' },
      { key: 'catalog:1' },
      { key: 'text:0' },
      { key: 'text:1' },
    ];
    const keys = (channel: string) =>
      orderSendPartsForGo(channel, nodeOrder).map((p) => p.key);
    expect(keys('WHATSAPP')).toEqual([
      'attachment',
      'text:0',
      'text:1',
      'catalog:0',
      'catalog:1',
    ]);
    expect(keys('TIKTOK')).toEqual(keys('WHATSAPP'));
    expect(keys('MESSENGER')).toEqual([
      'text:0',
      'text:1',
      'attachment',
      'catalog:0',
      'catalog:1',
    ]);
    expect(
      orderSendPartsForGo('INSTAGRAM', [
        { key: 'attachment' },
        { key: 'text:0' },
      ]).map((p) => p.key),
    ).toEqual(['attachment', 'text:0']);
    expect(
      orderSendPartsForGo('MESSENGER', [
        { key: 'catalog:0' },
        { key: 'text:0' },
      ]).map((p) => p.key),
    ).toEqual(['text:0', 'catalog:0']);
    expect(
      orderSendPartsForGo('WHATSAPP', [{ key: 'template' }]).map((p) => p.key),
    ).toEqual(['template']);
  });
});

describe('packet37-B D4 sweep', () => {
  function makeSweep(opts: {
    flags: ClosureFlagsService;
    rows?: Array<Record<string, unknown>>;
    exhausted?: number;
    queue?: unknown;
    sendEnqueue?: unknown;
  }) {
    const query = jest.fn(async (text: string) => {
      if (text.includes('count(*)')) return [{ n: opts.exhausted ?? 0 }];
      return opts.rows ?? [];
    });
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const alerts = { sendAlert: jest.fn().mockResolvedValue({ sent: true }) };
    const registry = {
      list: () => [{ id: TENANT_ID, slug: 'test', status: 'ACTIVE' }],
    };
    const svc = new InboxStuckSendSweepService(
      registry as never,
      opts.sendEnqueue as never,
      opts.queue as never,
      alerts as never,
      { withTenant } as never,
      opts.flags);
    return { svc, query, withTenant, alerts };
  }

  it('flag OFF: SQL sweep is unconditional, no flag-off skip', async () => {
    const queue = {
      add: jest.fn().mockResolvedValue({}),
      getJob: jest.fn().mockResolvedValue(undefined),
    };
    const { svc, withTenant, alerts } = makeSweep({
      flags: disabled(),
      rows: [{ id: 'm1', senderUserId: 'u1', attempts: 0, ageSeconds: 900 }],
      queue,
      sendEnqueue: { usesGoSender: () => false },
    });
    const summary = await svc.runSweep();
    expect(summary.tenantsSkippedFlagOff).toBe(0);
    expect(summary.reenqueued).toBe(1);
    expect(withTenant).toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalled();
    expect(alerts.sendAlert).toHaveBeenCalled();
  });

  it('flag ON BullMQ: re-enqueues same jobId + D8 opts, alerts once', async () => {
    const queue = {
      add: jest.fn().mockResolvedValue({}),
      getJob: jest.fn().mockResolvedValue(undefined),
    };
    const { svc, alerts } = makeSweep({
      flags: enabled(),
      rows: [
        { id: 'm1', senderUserId: 'u1', attempts: 0, ageSeconds: 900 },
        { id: 'm2', senderUserId: null, attempts: 2, ageSeconds: 400 },
      ],
      queue,
      sendEnqueue: { usesGoSender: () => false },
    });
    const summary = await svc.runSweep();
    expect(summary).toMatchObject({
      tenantsSwept: 1,
      stuck: 2,
      reenqueued: 2,
      alreadyQueued: 0,
      exhausted: 0,
      oldestAgeSeconds: 900,
    });
    expect(queue.add).toHaveBeenCalledWith(
      'send',
      { tenantId: TENANT_ID, messageId: 'm1' },
      {
        jobId: 'inbox-send-m1',
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 1000,
      },
    );
    expect(alerts.sendAlert).toHaveBeenCalledTimes(1);
    expect(alerts.sendAlert.mock.calls[0][0]).toMatchObject({
      kind: 'inbox-stuck-queued',
    });
    expect(alerts.sendAlert.mock.calls[0][0].text).not.toContain('m1');
  });

  it('retained completed job is removed first; waiting job left alone', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    const queue = {
      add: jest.fn().mockResolvedValue({}),
      getJob: jest.fn(async (jobId: string) =>
        jobId === 'inbox-send-m1'
          ? { getState: async () => 'completed', remove }
          : { getState: async () => 'delayed', remove },
      ),
    };
    const { svc } = makeSweep({
      flags: enabled(),
      rows: [
        { id: 'm1', senderUserId: 'u1', attempts: 1, ageSeconds: 600 },
        { id: 'm2', senderUserId: 'u1', attempts: 1, ageSeconds: 600 },
      ],
      queue,
      sendEnqueue: { usesGoSender: () => false },
    });
    const summary = await svc.runSweep();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ reenqueued: 1, alreadyQueued: 1 });
  });

  it('Go tenant: force re-enqueue only, BullMQ never touched', async () => {
    const queue = { add: jest.fn(), getJob: jest.fn() };
    const sendEnqueue = {
      usesGoSender: () => true,
      reenqueueGoSend: jest.fn().mockResolvedValue({ enqueued: true }),
      enqueueGoSend: jest.fn(),
    };
    const { svc } = makeSweep({
      flags: enabled(),
      rows: [{ id: 'm1', senderUserId: 'u1', attempts: 0, ageSeconds: 600 }],
      queue,
      sendEnqueue,
    });
    const summary = await svc.runSweep();
    expect(summary.reenqueued).toBe(1);
    // Packet45-D: unstamped row defaults staff/senderUserId.
    expect(sendEnqueue.reenqueueGoSend).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      messageId: 'm1',
      actor: { kind: 'staff', userId: 'u1' },
    });
    expect(sendEnqueue.enqueueGoSend).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('exhausted rows alert-only; enqueue error isolated per row', async () => {
    const queue = {
      add: jest
        .fn()
        .mockRejectedValueOnce(new Error('redis down'))
        .mockResolvedValue({}),
      getJob: jest.fn().mockResolvedValue(undefined),
    };
    const { svc, alerts } = makeSweep({
      flags: enabled(),
      rows: [
        { id: 'm1', senderUserId: 'u1', attempts: 0, ageSeconds: 600 },
        { id: 'm2', senderUserId: 'u1', attempts: 0, ageSeconds: 600 },
      ],
      exhausted: 3,
      queue,
      sendEnqueue: { usesGoSender: () => false },
    });
    const summary = await svc.runSweep();
    expect(summary).toMatchObject({ reenqueued: 1, exhausted: 3 });
    expect(summary.errors).toHaveLength(1);
    expect(alerts.sendAlert).toHaveBeenCalledTimes(1);
  });

  it('reenqueueGoSend replaces dedupe key + RPUSH atomically', async () => {
    const evalFn = jest.fn().mockResolvedValue(1);
    const redis = { eval: evalFn, on: jest.fn() };
    const svc = new InboxSendEnqueueService(() => redis as never);
    await expect(
      svc.reenqueueGoSend({ tenantId: TENANT_ID, messageId: 'm1', userId: 'u1' }),
    ).resolves.toEqual({ enqueued: true });
    const [lua, numKeys, dedupeKey, queueKey, payload] = evalFn.mock.calls[0];
    expect(lua).toBe(GO_SEND_REENQUEUE_LUA);
    expect(lua).toContain("redis.call('SET', KEYS[1]");
    expect(lua).not.toContain('NX');
    expect(numKeys).toBe(2);
    expect(dedupeKey).toBe('inbox:send:enqueued:m1');
    expect(queueKey).toBe('inbox:send:queue');
    expect(JSON.parse(payload)).toMatchObject({
      tenantId: TENANT_ID,
      messageId: 'm1',
      idempotencyKey: 'inbox-send-m1',
      approvalState: 'approved',
    });
  });
});

describe('packet45-D sweep actor/approval parity (Go Packet44-D)', () => {
  // Same harness shape as packet37-B D4 above.
  function makeSweep(opts: {
    rows?: Array<Record<string, unknown>>;
    queue?: unknown;
    sendEnqueue?: unknown;
  }) {
    const query = jest.fn(async (text: string) =>
      text.includes('count(*)') ? [{ n: 0 }] : (opts.rows ?? []),
    );
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const alerts = { sendAlert: jest.fn().mockResolvedValue({ sent: true }) };
    const registry = {
      list: () => [{ id: TENANT_ID, slug: 'test', status: 'ACTIVE' }],
    };
    const svc = new InboxStuckSendSweepService(
      registry as never,
      opts.sendEnqueue as never,
      opts.queue as never,
      alerts as never,
      { withTenant } as never,
      enabled());
    return { svc, alerts, query };
  }
  const stamped = (
    id: string,
    actorKind: string,
    approvalState: string,
    actorUserId: string | null = null,
  ) => ({
    id,
    senderUserId: null,
    attempts: 0,
    ageSeconds: 600,
    actorKind,
    actorUserId,
    approvalState,
  });

  it('Go target: pending AI held, approved ai/system keep actor', async () => {
    const queue = { add: jest.fn(), getJob: jest.fn() };
    const sendEnqueue = {
      usesGoSender: () => true,
      reenqueueGoSend: jest.fn().mockResolvedValue({ enqueued: true }),
    };
    const { svc, alerts } = makeSweep({
      rows: [
        stamped('pending', 'ai', 'pending'),
        stamped('rejected', 'ai', 'rejected'),
        stamped('ai-ok', 'ai', 'approved'),
        stamped('sys-ok', 'system', 'approved'),
        stamped('staff-ok', 'staff', 'approved', 'u9'),
      ],
      queue,
      sendEnqueue,
    });
    const summary = await svc.runSweep();
    expect(summary).toMatchObject({
      stuck: 5,
      heldApproval: 2,
      reenqueued: 3,
      exhausted: 0,
    });
    expect(
      sendEnqueue.reenqueueGoSend.mock.calls.map(
        (c: Array<Record<string, unknown>>) => [c[0].messageId, c[0].actor],
      ),
    ).toEqual([
      ['ai-ok', { kind: 'ai', userId: null }],
      ['sys-ok', { kind: 'system', userId: null }],
      ['staff-ok', { kind: 'staff', userId: 'u9' }],
    ]);
    expect(queue.add).not.toHaveBeenCalled();
    expect(alerts.sendAlert).toHaveBeenCalledTimes(1);
    expect(alerts.sendAlert.mock.calls[0][0].subject).toContain(
      '2 held-approval',
    );
  });

  it('BullMQ target: pending held too (attemptSend has no approval gate)', async () => {
    const queue = {
      add: jest.fn().mockResolvedValue({}),
      getJob: jest.fn().mockResolvedValue(undefined),
    };
    const { svc } = makeSweep({
      rows: [
        stamped('pending', 'ai', 'pending'),
        { id: 'plain', senderUserId: 'u1', attempts: 0, ageSeconds: 600 },
      ],
      queue,
      sendEnqueue: { usesGoSender: () => false },
    });
    const summary = await svc.runSweep();
    expect(summary).toMatchObject({ stuck: 2, heldApproval: 1, reenqueued: 1 });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][1]).toEqual({
      tenantId: TENANT_ID,
      messageId: 'plain',
    });
  });

  it('unknown actor kind falls back staff/sender; staff stamp w/o userId backfills sender', async () => {
    const sendEnqueue = {
      usesGoSender: () => true,
      reenqueueGoSend: jest.fn().mockResolvedValue({ enqueued: true }),
    };
    const { svc } = makeSweep({
      rows: [
        { ...stamped('junk', 'robot', 'approved'), senderUserId: 'u2' },
        { ...stamped('staff-nouser', 'staff', 'approved'), senderUserId: 'u3' },
      ],
      sendEnqueue,
    });
    await svc.runSweep();
    expect(
      sendEnqueue.reenqueueGoSend.mock.calls.map(
        (c: Array<Record<string, unknown>>) => c[0].actor,
      ),
    ).toEqual([
      { kind: 'staff', userId: 'u2' },
      { kind: 'staff', userId: 'u3' },
    ]);
  });

  it('stuckQueued SQL surfaces stamp actor/approval (Go verbatim)', async () => {
    const { svc, query } = makeSweep({
      rows: [stamped('m1', 'ai', 'approved')],
      sendEnqueue: {
        usesGoSender: () => true,
        reenqueueGoSend: jest.fn().mockResolvedValue({ enqueued: true }),
      },
    });
    await svc.runSweep();
    const sql = query.mock.calls
      .map((c: Array<unknown>) => String(c[0]))
      .find((t: string) => t.includes('ageSeconds'));
    expect(sql).toContain(
      "COALESCE(m.metadata -> 'send' -> 'actor' ->> 'kind', '')",
    );
    expect(sql).toContain("m.metadata -> 'send' -> 'actor' ->> 'userId'");
    expect(sql).toContain(
      "COALESCE(m.metadata -> 'send' ->> 'approvalState', '')",
    );
    // Packet46-D eligibility (Go verbatim): held rows and
    // future-nextAttemptAt deferrals excluded in SQL, held
    // counted by its own leg — batch cannot starve.
    expect(sql).toContain("IN ('', 'approved')");
    expect(sql).toContain('pg_input_is_valid(');
    expect(sql).toContain("'nextAttemptAt'");
    const heldSql = query.mock.calls
      .map((c: Array<unknown>) => String(c[0]))
      .find(
        (t: string) =>
          t.includes('count(*)') &&
          // Packet48-D: type-guarded APPROVAL_ELIGIBLE.
          t.includes("jsonb_typeof(m.metadata -> 'send' -> 'approvalState')") &&
          t.includes("IN ('', 'approved')"),
      );
    expect(heldSql).toBeDefined();
  });

  it('buildGoSendJob carries swept actor; create path stays staff', () => {
    const now = new Date('2026-12-18T00:00:00Z');
    expect(
      buildGoSendJob({
        tenantId: TENANT_ID,
        messageId: 'm1',
        actor: { kind: 'ai', userId: null },
        now,
      }),
    ).toMatchObject({
      actor: { kind: 'ai', userId: '' },
      approvalState: 'approved',
      idempotencyKey: 'inbox-send-m1',
      attempt: 1,
    });
    expect(
      buildGoSendJob({ tenantId: TENANT_ID, messageId: 'm2', userId: 'u1', now })
        .actor,
    ).toEqual({ kind: 'staff', userId: 'u1' });
  });
});

describe('packet37-B attemptSend flag-ON parts', () => {
  it('WhatsApp text+catalog sends in Go order, writes records', async () => {
    const apps = parseInboxChannelApps({
      stored: true,
      meta: {
        enabled: true, appId: 'app', appSecret: 'secret', configId: 'cfg',
        verifyToken: 'vt', graphVersion: 'v23.0',
      },
      whatsapp: { enabled: true, configId: 'wcfg' },
      tiktok: { enabled: true, clientId: 'cid', clientSecret: 'tsecret', authUrl: 'https://x' },
    } as never);
    const fetchBodies: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (_url: unknown, init: { body: string }) => {
      fetchBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: `wamid.${fetchBodies.length}` }] }),
      };
    }) as never;

    const messageRow = {
      tenantId: TENANT_ID, id: 'msg-1', conversationId: 'conv-1',
      direction: 'OUTBOUND', body: 'hello', senderUserId: 'user-1',
      replyToMessageId: null, quotedBody: null, quotedDirection: null,
      quotedSenderLabel: null, externalMessageId: null, status: 'QUEUED',
      attempts: 0, lastError: null,
      metadata: {
        catalog: { products: [{ productId: 'p1', name: 'Panjabi', price: 100 }] },
        // Legacy Node progress: catalog already delivered.
        send: { parts: ['catalog:0'] },
      },
      mediaStatus: 'ACTIVE', mediaExpiredAt: null, editedAt: null,
      deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
    };
    const conversationRow = {
      tenantId: TENANT_ID, id: 'conv-1', connectionId: 'conn-1',
      channel: 'WHATSAPP', externalThreadId: '8801712345678',
      customerId: null, customerName: 'Customer', customerPhone: null,
      status: 'OPEN', assignedToUserId: null, unreadCount: 0,
      lastMessageAt: null, lastMessagePreview: null, firstResponseAt: null,
      resolvedAt: null, customerReadThroughAt: null, staffReadThroughAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    };
    const progressPatches: Array<Record<string, unknown>> = [];
    const query = jest.fn(async (text: string, params: unknown[]) => {
      if (text.includes('dbNow')) return [{ dbNow: new Date() }];
      if (text.includes('FOR UPDATE')) return [messageRow];
      if (text.includes('FROM "InboxConversation"')) return [conversationRow];
      if (text.includes("direction = 'INBOUND'")) {
        return [{ createdAt: new Date() }];
      }
      if (text.includes("status = 'SENT'")) {
        progressPatches.push(JSON.parse(params[4] as string));
        return [{ ...messageRow, status: 'SENT', attempts: 1 }];
      }
      if (text.includes("claimOwner' <>")) return [{ id: 'msg-1' }];
      if (text.includes('claimOwner')) {
        progressPatches.push(JSON.parse(params[4] as string));
        return [{ id: 'msg-1' }];
      }
      return [];
    });
    const withTenant = jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    );
    const prisma: any = {
      inboxMessage: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      inboxChannelConnection: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'conn-1', channel: 'WHATSAPP', status: 'CONNECTED',
          externalAccountId: 'acct-1', accessTokenEnc: 'enc:tok',
          refreshTokenEnc: null, tokenExpiresAt: null, metadata: {},
        }),
      },
      userProfile: { findMany: jest.fn().mockResolvedValue([]) },
      inboxConversation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new InboxChannelsService( attachSqlFake(prisma) as never,
      { getApps: jest.fn().mockResolvedValue(apps) } as never,
      {
        encrypt: (v: string) => `enc:${v}`,
        decrypt: (v: string) => v.replace(/^enc:/, ''),
      } as never,
      { publish: jest.fn(), publishMessage: jest.fn() } as never,
      { canUse: () => true } as never,
      undefined, undefined, undefined, undefined, undefined, undefined,
      withSqlWriteFallback({ withTenant } as never, prisma) as never,
      enabled());
    await expect(inTenant(() => svc.attemptSend('msg-1'))).resolves.toBe(true);
    // Go order is text(0) then catalog(1); legacy catalog:0
    // maps to index 1 and is skipped — only text is sent.
    expect(fetchBodies).toHaveLength(1);
    expect(fetchBodies[0]).toMatchObject({
      type: 'text',
      text: { body: 'hello' },
    });
    expect(prisma.inboxMessage.update).not.toHaveBeenCalled();
    // Progress + complete stamps carry unified records only.
    expect(progressPatches.length).toBeGreaterThanOrEqual(2);
    for (const patch of progressPatches) {
      expect(patch.parts).toEqual([
        { index: 0, externalId: 'wamid.1' },
        { index: 1, externalId: '' },
      ]);
    }
  });
});
