import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';
import { InboxService } from '../inbox.service';

/**
 * Packet38-D remaining inbox send-claim legs (Boss D1-D8 all
 * A, 'inbox.claim-outbox' flag OFF default, no registry/env
 * change): postMessage outbox creation whole-op, client-
 * MessageId heal lookup, send-ack sender names, DB-clock
 * terminal stamp. Golden embedded-PG concurrency:
 * packet38d-inbox-claim-remaining.golden.spec.ts.
 */
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const entry = { owner: 'drizzle-migration', description: 't', expiry: 't' };
const REGISTRY = {
  'inbox.claim-outbox': entry,
  'inbox.reads': entry,
  'inbox.writes': entry,
  'inbox.thread-mutate': entry,
  'inbox.residue-ops': entry,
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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test', status: 'ACTIVE' }, fn);

const messageRow = {
  tenantId: TENANT_ID,
  id: 'msg-1',
  conversationId: 'conv-1',
  direction: 'OUTBOUND',
  body: 'Hello',
  senderUserId: 'user-1',
  replyToMessageId: null,
  quotedBody: null,
  quotedDirection: null,
  quotedSenderLabel: null,
  externalMessageId: null,
  status: 'QUEUED',
  attempts: 0,
  lastError: null,
  metadata: { clientMessageId: 'client-123' },
  mediaStatus: 'ACTIVE',
  mediaExpiredAt: null,
  editedAt: null,
  deletedAt: null,
  createdAt: new Date('2026-12-18T00:00:00.000Z'),
  updatedAt: new Date('2026-12-18T00:00:00.000Z'),
};

/** Fake DatabaseService: records SQL, answers by shape. */
function fakeDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const database = {
    withTenant: async (
      _tenantId: string,
      fn: (tx: { query: (sql: string, params: unknown[]) => Promise<unknown[]> }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          if (sql.startsWith('INSERT INTO "InboxMessage"')) {
            return [{ createdAt: messageRow.createdAt }];
          }
          if (sql.startsWith('UPDATE "InboxConversation"')) return [{ id: 'conv-1' }];
          if (sql.includes('FROM "User"')) {
            return [{ id: 'user-1', firstName: 'Aya', lastName: 'Rahman' }];
          }
          if (sql.includes('c."customerName"')) {
            return [{ id: 'conv-1', customerName: 'Customer One' }];
          }
          if (sql.includes('FROM "InboxChannelConnection"')) return [{ id: 'conn-1', status: 'CONNECTED', channel: 'WHATSAPP' }];
          if (sql.includes('FROM "InboxConversation"')) return [{ id: 'conv-1', channel: 'WHATSAPP', connectionId: 'conn-1', customerName: 'Customer One' }];
          if (sql.includes('FROM "InboxMessage"')) return [messageRow];
          return [{ id: 'msg-1' }];
        },
      }),
  };
  return { database, calls };
}


describe('packet38-D claim repository legs (SQL shape)', () => {
  it('createPostMessage: insert + conversation update in one tx, tenant-bound', async () => {
    const { database, calls } = fakeDb();
    const repo = new InboxClaimOutboxDrizzleRepository(database as never);
    const created = await repo.createPostMessage(TENANT_ID, {
      conversationId: 'conv-1',
      direction: 'OUTBOUND',
      body: 'Hello',
      senderUserId: 'user-1',
      status: 'QUEUED',
      metadata: { clientMessageId: 'client-123' },
      preview: 'Hello',
    });
    expect(created).toMatchObject({ id: 'msg-1', status: 'QUEUED' });
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain('INSERT INTO "InboxMessage"');
    expect(calls[0].params[0]).toBe(TENANT_ID);
    expect(calls[1].sql).toContain('COALESCE(c."firstResponseAt"');
    expect(calls[1].sql).toContain('COALESCE(c."assignedToUserId"');
    expect(calls[1].sql).toContain('c.tenant_id = $1');
    // No credential columns anywhere in the leg.
    expect(calls.map((c) => c.sql).join(' ')).not.toMatch(/accessToken|refreshToken/);
  });

  it('createPostMessage note: no conversation update', async () => {
    const { database, calls } = fakeDb();
    const repo = new InboxClaimOutboxDrizzleRepository(database as never);
    await repo.createPostMessage(TENANT_ID, {
      conversationId: 'conv-1',
      direction: 'INTERNAL_NOTE',
      body: 'note',
      senderUserId: 'user-1',
      status: 'RECORDED',
      preview: 'note',
    });
    expect(calls.some((c) => c.sql.startsWith('UPDATE "InboxConversation"'))).toBe(false);
  });

  it('findByClientMessageId: tenant+conversation+client id, oldest first', async () => {
    const { database, calls } = fakeDb();
    const repo = new InboxClaimOutboxDrizzleRepository(database as never);
    const found = await repo.findByClientMessageId(TENANT_ID, 'conv-1', 'client-123');
    expect(found?.id).toBe('msg-1');
    expect(calls[0].sql).toContain(`m.metadata ->> 'clientMessageId' = $3`);
    expect(calls[0].sql).toContain('ORDER BY m."createdAt" ASC, m.id ASC');
    expect(calls[0].params).toEqual([TENANT_ID, 'conv-1', 'client-123']);
  });

  it('attachSenderNames: staff + customer + fallbacks', async () => {
    const { database } = fakeDb();
    const repo = new InboxClaimOutboxDrizzleRepository(database as never);
    const named = await repo.attachSenderNames(TENANT_ID, [
      { conversationId: 'conv-1', direction: 'OUTBOUND', senderUserId: 'user-1' },
      { conversationId: 'conv-1', direction: 'INBOUND', senderUserId: null },
      { conversationId: 'conv-1', direction: 'OUTBOUND', senderUserId: 'ghost' },
    ]);
    expect(named.map((r) => [r.senderName, r.senderRole])).toEqual([
      ['Aya Rahman', null],
      ['Customer One', 'customer'],
      ['Staff', null],
    ]);
  });

  it('terminal legs stamp updatedAt on the DB clock, owner-fenced', async () => {
    const { database, calls } = fakeDb();
    const repo = new InboxClaimOutboxDrizzleRepository(database as never);
    await repo.completeSend(TENANT_ID, 'msg-1', 'node:o1', 'ext-1');
    await repo.failSend(TENANT_ID, 'msg-1', 'node:o1', 'boom', true);
    await repo.releaseForRetry(TENANT_ID, 'msg-1', 'node:o1', '429');
    for (const call of calls) {
      expect(call.sql).toContain(`'{send,updatedAt}', to_jsonb(now())`);
      expect(call.sql).toContain(`m.metadata -> 'send' ->> 'claimOwner' = $3`);
      expect(JSON.stringify(call.params)).not.toContain('updatedAt');
    }
  });
});

describe('packet38-D postMessage dual-path wiring', () => {
  function makeService(flags: ClosureFlagsService) {
    const { database, calls } = fakeDb();
    const prisma = {
      inboxConversation: {
        findFirst: jest.fn(async () => ({
          id: 'conv-1',
          channel: 'WHATSAPP',
          connectionId: 'conn-1',
          firstResponseAt: null,
          assignedToUserId: null,
        })),
        update: jest.fn(async () => ({})),
        findMany: jest.fn(async () => [{ id: 'conv-1', customerName: 'Customer One' }]),
      },
      inboxChannelConnection: {
        findFirst: jest.fn(async () => ({ id: 'conn-1', status: 'CONNECTED' })),
      },
      inboxMessage: {
        create: jest.fn(async () => ({ ...messageRow })),
        findFirst: jest.fn(async () => null),
      },
      userProfile: { findMany: jest.fn(async () => [{ id: 'user-1', firstName: 'Aya', lastName: 'Rahman' }]) },
    };
    const channels = {
      assertChannelFeature: jest.fn(),
      cleanClientMessageId: (v?: string) => v,
      findByClientMessageId: jest.fn(async () => null),
      websiteChatEnabled: jest.fn(async () => true),
    };
    const queue = { add: jest.fn(async () => ({})) };
    const events = { publishMessage: jest.fn() };
    const svc = new InboxService( attachSqlFake(prisma as never) as never,
      channels as never,
      events as never,
      queue as never,
      undefined,
      undefined,
      withSqlWriteFallback(database, prisma as never) as never,
      flags);
    return { svc, prisma, queue, calls };
  }

  it('flag ON: SQL outbox create, no Prisma create/update, enqueue once', async () => {
    const { svc, prisma, queue, calls } = makeService(enabled());
    const result = (await inTenant(() =>
      svc.postMessage(
        'conv-1',
        { direction: 'OUTBOUND', body: 'Hello', clientMessageId: 'client-123' } as never,
        'user-1',
      ),
    )) as { id: string; senderName: string };
    expect(result.id).toBe('msg-1');
    expect(result.senderName).toBe('Aya Rahman');
    expect(prisma.inboxMessage.create).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.update).not.toHaveBeenCalled();
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO "InboxMessage"'))).toBe(true);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][2]).toMatchObject({ jobId: 'inbox-send-msg-1' });
  });

  it('flag OFF: SQL create + conversation update exactly as today', async () => {
    const { svc, prisma, queue, calls } = makeService(makeFlags({}));
    const result = (await inTenant(() =>
      svc.postMessage('conv-1', { direction: 'OUTBOUND', body: 'Hello' } as never, 'user-1'),
    )) as { id: string };
    expect(result.id).toBe('msg-1');
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO "InboxMessage"'))).toBe(true);
    expect(calls.some((c) => c.sql.startsWith('UPDATE "InboxConversation"'))).toBe(true);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});
