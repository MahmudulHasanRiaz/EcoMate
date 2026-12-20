import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxService } from '../inbox.service';
import { InboxChannelsService } from '../inbox-channels.service';

/**
 * Dual-path write tests (packet19c, 'inbox.writes'). Real flags +
 * injected registry (registry entry lands in packet19
 * integration); fakes for Prisma/db. Golden embedded-PG proof:
 * packet19c (DEC-22). Sends/ingest/provider/OAuth stay Prisma.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-02T11:30:00.000Z');
const REGISTRY = {
  'inbox.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'inbox.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'inbox.writes' });
const disabled = () => makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true' });

type Handler = (sql: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}

const tagRow = {
  'tag__tenantId': TENANT_ID, 'tag__id': 'tag-1', 'tag__name': 'VIP',
  'tag__color': '#111111', 'tag__createdAt': NOW, 'tag__updatedAt': NOW,
};
const savedRow = {
  tenantId: TENANT_ID, id: 'sr-1', title: 'Hi', body: 'Hello', channel: null,
  isActive: true, createdByUserId: null, createdAt: NOW, updatedAt: NOW,
};
const autoRow = {
  tenantId: TENANT_ID, id: 'ar-1', name: 'Hours', triggerKeywords: ['hours'],
  replyBody: '9-5', channel: null, isEnabled: false, createdAt: NOW, updatedAt: NOW,
};
const connRow = {
  tenantId: TENANT_ID, id: 'conn-web', channel: 'WEBSITE', status: 'CONNECTED',
  externalAccountId: 'website', displayName: 'Website chat',
  salesChannelEntityId: null, metadata: null, lastError: null,
  connectedAt: NOW, createdAt: NOW, updatedAt: NOW,
};
const convRow = {
  tenantId: TENANT_ID, id: 'conv-1', connectionId: 'conn-1', channel: 'WEBSITE',
  externalThreadId: 't-1', customerId: null, customerName: 'A', customerPhone: null,
  status: 'RESOLVED', assignedToUserId: null, unreadCount: 0, lastMessageAt: NOW,
  lastMessagePreview: 'x', firstResponseAt: null, resolvedAt: NOW,
  customerReadThroughAt: null, staffReadThroughAt: null, createdAt: NOW, updatedAt: NOW,
};

function makePrisma() {
  return {
    inboxConversation: {
      findFirst: jest.fn().mockResolvedValue({ ...convRow, status: 'OPEN' }),
      update: jest.fn().mockResolvedValue({ ...convRow, tags: [], connection: null }),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    inboxTag: { upsert: jest.fn().mockResolvedValue({ id: 'tag-1' }) },
    inboxConversationTag: {
      upsert: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    inboxSavedReply: {
      create: jest.fn().mockResolvedValue(savedRow),
      update: jest.fn().mockResolvedValue(savedRow),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue({ id: 'sr-1' }),
    },
    inboxAutoReplyRule: {
      create: jest.fn().mockResolvedValue(autoRow),
      update: jest.fn().mockResolvedValue(autoRow),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(autoRow),
    },
    inboxChannelConnection: {
      upsert: jest.fn().mockResolvedValue(connRow),
      findFirst: jest.fn().mockResolvedValue({ ...connRow, channel: 'MESSENGER', status: 'CONNECTED', metadata: null }),
      update: jest.fn().mockResolvedValue({ ...connRow, salesChannelEntity: null }),
    },
    inboxAuditLog: { create: jest.fn().mockResolvedValue({}) },
    salesChannelEntity: {
      create: jest.fn().mockResolvedValue({ id: 'ent-1' }),
      findFirst: jest.fn().mockResolvedValue({ id: 'ent-1', channel: 'MESSAGING', platform: 'facebook' }),
    },
    userProfile: { findFirst: jest.fn().mockResolvedValue({ id: 'u-1' }) },
    inboxMessage: { findFirst: jest.fn(), update: jest.fn() },
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new InboxService( attachSqlFake(prisma as never) as never, undefined, { publish: jest.fn() } as never,
    undefined, undefined, undefined,
    (database ? withSqlWriteFallback(database, prisma as never) : undefined) as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);


describe('InboxService writes closure (packet19c)', () => {
  it('default off: tag/saved/auto/bulk still serve SQL', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, disabled());
    await inTenant(() => svc.addConversationTag('conv-1', { name: 'VIP' } as never));
    await inTenant(() => svc.createSavedReply({ title: 'Hi', body: 'Hello' } as never));
    await inTenant(() => svc.deleteAutoReplyRule('ar-1'));
    const bulk = await inTenant(() =>
      svc.bulkConversations({ ids: ['a', 'b'], action: 'markRead' } as never));
    expect(bulk.updated).toBe(2);
    expect(prisma.inboxTag.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).toHaveBeenCalled();
  });

  it('enabled: tag upserts + saved/auto CRUD one tx each, tenant $1, AS alias, no secrets', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((sql) => {
      if (sql.includes('FROM "InboxConversation" c')) return [{ id: 'conv-1' }];
      if (sql.includes('"InboxTag"')) return [tagRow];
      if (sql.includes('"InboxSavedReply"')) return [savedRow];
      if (sql.includes('"InboxAutoReplyRule"')) return [autoRow];
      return [{ id: 'x' }];
    });
    const svc = makeService(prisma, database, enabled());
    const tag = await inTenant(() =>
      svc.addConversationTag('conv-1', { name: 'VIP', color: '#111111' } as never));
    expect(tag).toMatchObject({ id: 'tag-1', name: 'VIP', color: '#111111' });
    await inTenant(() => svc.createSavedReply({ title: 'Hi', body: 'Hello' } as never));
    await inTenant(() => svc.updateSavedReply('sr-1', { title: 'Hi2' } as never));
    await inTenant(() => svc.createAutoReplyRule(
      { name: 'Hours', replyBody: '9-5', triggerKeywords: ['Hours'] } as never));
    const removed = await inTenant(() => svc.removeConversationTag('conv-1', 'tag-1'));
    expect(removed).toEqual({ removed: true });
    expect(options.some((o) =>
      JSON.stringify(o) === JSON.stringify({ accessMode: 'read-write', operationClass: 'write' }))).toBe(true);
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toContain('INSERT INTO "InboxTag" AS t');
    expect(sql).toContain('ON CONFLICT (tenant_id, name)');
    expect(sql).toContain('DELETE FROM "InboxConversationTag" AS ct');
    expect(sql).not.toMatch(/credentialRef|accessTokenEnc|refreshTokenEnc/);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
    expect(prisma.inboxTag.upsert).not.toHaveBeenCalled();
    expect(prisma.inboxSavedReply.create).not.toHaveBeenCalled();
  });

  it('enabled: bulk + updateConversation + markCustomerRead monotonic', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.startsWith('UPDATE "InboxConversation" AS c SET "unreadCount"'))
        return [{ id: 'a' }, { id: 'b' }];
      if (sql.startsWith('UPDATE "InboxConversation" AS c')) return [convRow];
      if (sql.includes('"InboxConversationTag" ct')) return [];
      if (sql.includes('customerReadThroughAt') && sql.startsWith('SELECT'))
        return [{ channel: 'WEBSITE', customerReadThroughAt: NOW }];
      if (sql.startsWith('SELECT') && sql.includes('"InboxConversation"')) return [convRow];
      if (sql.includes('conn__id') || sql.includes('LEFT JOIN "InboxChannelConnection"')) return [];
      return [];
    });
    const svc = makeService(prisma, database, enabled());
    const bulk = await inTenant(() =>
      svc.bulkConversations({ ids: ['a', 'b', 'a'], action: 'markRead' } as never));
    expect(bulk).toEqual({ updated: 2, requested: 2 });
    const view = await inTenant(() =>
      svc.updateConversation('conv-1', { status: 'RESOLVED' } as never));
    expect(view.status).toBe('RESOLVED');
    // already read through NOW: no UPDATE, changed=false path
    const read = await inTenant(() =>
      svc.markCustomerRead('conv-1', new Date(NOW.getTime() - 1000)));
    expect(read.customerReadThroughAt).toBe(NOW.toISOString());
    expect(calls.some((c) => c.sql.includes('ANY($2::text[])'))).toBe(true);
    expect(prisma.inboxConversation.updateMany).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.update).not.toHaveBeenCalled();
  });

  it('enabled: missing saved reply delete -> NotFound; 23505 -> P2002 raw', async () => {
    const prisma = makePrisma();
    const missing = makeDatabase(() => []);
    prisma.inboxSavedReply.findFirst.mockResolvedValue(null);
    prisma.inboxSavedReply.deleteMany.mockResolvedValue({ count: 0 });
    const svc = makeService(prisma, missing.database, enabled());
    await expect(inTenant(() => svc.deleteSavedReply('nope')))
      .rejects.toBeInstanceOf(NotFoundException);
    const race = makeDatabase(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const svc2 = makeService(makePrisma(), race.database, enabled());
    await expect(inTenant(() =>
      svc2.createSavedReply({ title: 'Hi', body: 'Hello' } as never)))
      .rejects.toMatchObject({ code: 'P2002' });
  });

  it('enabled channels: website upsert + audit insert, no secret columns', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((sql) => {
      if (sql.includes('"InboxChannelConnection"')) return [connRow];
      return [{ id: 'x' }];
    });
    const channels = new InboxChannelsService( attachSqlFake(prisma as never) as never,
      { getApps: jest.fn() } as never,
      {} as never,
      { publish: jest.fn() } as never,
      { canUse: jest.fn().mockReturnValue(true) } as never,
      undefined, undefined, undefined, undefined, undefined, undefined,
      database as never,
      enabled());
    jest.spyOn(channels, 'hasStorefront').mockReturnValue(true);
    jest.spyOn(channels, 'websiteChatEnabled').mockResolvedValue(true);
    const view = await inTenant(() => channels.setWebsite('CONNECTED'));
    expect(view).toMatchObject({ status: 'CONNECTED', connectionId: 'conn-web' });
    await channels.audit(TENANT_ID, 'test.action', 'WEBSITE', 'conn-web');
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toContain('INSERT INTO "InboxChannelConnection" AS conn');
    expect(sql).toContain('INSERT INTO "InboxAuditLog" AS al');
    expect(sql).not.toMatch(/credentialRef|accessTokenEnc|refreshTokenEnc/);
    expect(prisma.inboxChannelConnection.upsert).not.toHaveBeenCalled();
    expect(prisma.inboxAuditLog.create).not.toHaveBeenCalled();
  });
});
