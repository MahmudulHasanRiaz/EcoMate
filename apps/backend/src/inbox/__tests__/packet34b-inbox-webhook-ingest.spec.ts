import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { InboxChannelsService } from '../inbox-channels.service';

/**
 * Packet34-B dual-path unit tests ('inbox.webhook-ingest' +
 * 'inbox.reaction-record', flags OFF default): Prisma legs
 * flag-OFF, tenant-scoped SQL flag-ON, no secret columns,
 * enabled-but-unwired throws. Golden embedded-PG proof:
 * packet34b-inbox-webhook-ingest.golden.spec.ts (DEC-22).
 */
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const REGISTRY = {
  'inbox.webhook-ingest': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'inbox.reaction-record': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = (closures: string) =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: closures });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeService(opts: {
  flags: ClosureFlagsService;
  database?: unknown;
  bare?: boolean;
}) {
  const prisma: any = {
    inboxMessage: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn(),
    },
    inboxConversation: { findFirst: jest.fn().mockResolvedValue(null) },
    inboxAutoReplyRule: { findMany: jest.fn().mockResolvedValue([]) },
    inboxMessageReaction: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const svc = new InboxChannelsService( (opts.bare ? undefined : attachSqlFake(prisma)) as never,
    { getApps: jest.fn() } as never,
    { encrypt: (v: string) => v, decrypt: (v: string) => v } as never,
    { publish: jest.fn(), publishMessage: jest.fn() } as never,
    { canUse: () => true } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (opts.database ? withSqlWriteFallback(opts.database, prisma) : undefined) as never,
    opts.flags);
  return { svc: svc as any, prisma };
}

const fakeDb = (rows: unknown[][]) => {
  const query = jest.fn();
  for (const r of rows) query.mockResolvedValueOnce(r);
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { query, withTenant, database: { withTenant } };
};


describe('packet34-B inbox webhook-ingest', () => {
  it('flag OFF: ingestStatus still serves SQL updateMany', async () => {
    const { svc, prisma } = makeService({ flags: disabled() });
    await inTenant(() => svc.ingestStatus('ext-1', 'READ'));
    expect(prisma.inboxMessage.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        tenantId: TENANT_ID,
        externalMessageId: 'ext-1',
      }),
      data: expect.objectContaining({ status: 'READ' }),
    });
    expect(prisma.__sqlCalls.length).toBeGreaterThan(0);
  });

  it('flag ON: ingestStatus is one rank-guarded UPDATE, Prisma untouched, no secrets', async () => {
    const { query, database } = fakeDb([[]]);
    const { svc, prisma } = makeService({
      flags: enabled('inbox.webhook-ingest'),
      database,
    });
    await inTenant(() => svc.ingestStatus('ext-1', 'DELIVERED', 'err'));
    const [sql, params] = query.mock.calls.find((c: any[]) =>
      String(c[0]).includes('UPDATE "InboxMessage"'),
    ) as unknown as [string, unknown[]];
    expect(sql).toMatch(/UPDATE "InboxMessage" m SET status = \$3/);
    expect(sql).toMatch(/m\.tenant_id = \$1 AND m\."externalMessageId" = \$2/);
    expect(sql).toMatch(/m\.status = ANY\(\$4::text\[\]\)/);
    expect(sql).not.toMatch(/accessTokenEnc|refreshTokenEnc|credentialRef/);
    expect(params[0]).toBe(TENANT_ID);
    expect(params[2]).toBe('DELIVERED');
    expect(params[4]).toBe('err');
  });

  it('flag ON: auto-reply no-rule is SQL rules read, Prisma untouched', async () => {
    const { query, database } = fakeDb([[{ id: 'conv-1' }], []]);
    const { svc, prisma } = makeService({
      flags: enabled('inbox.webhook-ingest'),
      database,
    });
    const res = await inTenant(() =>
      svc.maybeAutoReply({
        conversationId: 'conv-1',
        channel: 'WHATSAPP',
        body: 'price?',
        inboundMessageId: 'in-1',
      }),
    );
    expect(res).toBe(false);
    expect(prisma.inboxAutoReplyRule.findMany).not.toHaveBeenCalled();
    const [lockSql] = query.mock.calls[0] as unknown as [string];
    expect(lockSql).toMatch(/FOR UPDATE OF c/);
    const [rulesSql, rulesParams] = query.mock.calls[1] as unknown as [string, unknown[]];
    expect(rulesSql).toMatch(/"InboxAutoReplyRule" r/);
    expect(rulesSql).toMatch(/r\.tenant_id = \$1/);
    expect(rulesParams).toEqual([TENANT_ID, 'WHATSAPP']);
  });

  it('reaction key ON only: recordReaction upserts SQL, webhook legs SQL too', async () => {
    const { query, database } = fakeDb([[]]);
    const { svc, prisma } = makeService({
      flags: enabled('inbox.reaction-record'),
      database,
    });
    await inTenant(() =>
      svc.recordReaction({
        messageId: 'msg-1',
        actorType: 'CUSTOMER',
        actorKey: 'cust-1',
        emoji: '👍',
      }),
    );
    expect(prisma.inboxMessageReaction.findFirst).not.toHaveBeenCalled();
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO "InboxMessageReaction" AS r/);
    expect(sql).toMatch(/ON CONFLICT \(tenant_id, "messageId", "actorKey"\)/);
    expect(params[0]).toBe(TENANT_ID);
    // Webhook key OFF: status still SQL (unconditional).
    await inTenant(() => svc.ingestStatus('ext-1', 'READ'));
    expect(prisma.inboxMessage.updateMany).toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired throws, never silent Prisma', async () => {
    const { svc } = makeService({ flags: enabled('inbox.webhook-ingest'), bare: true });
    await expect(
      inTenant(() => svc.ingestStatus('ext-1', 'READ')),
    ).rejects.toThrow(/inbox\.webhook-ingest.*not wired/);
  });
});
