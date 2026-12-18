import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet37-A inbox claim core
 * (Boss D1-D8 all A; 'inbox.claim-outbox' flag OFF in prod):
 * conditional claim exactly-once under 16-way concurrency,
 * 120s lease extended per part on DB clock, Go-shape part
 * records, expired-lease reclaim + stale-owner fencing,
 * ownerless markFailed vs live claim, tenant isolation.
 * No SENDING status (D5): row stays QUEUED while claimed.
 *
 * Run: PACKET37A_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet37a-inbox-claim-core.golden --runInBand
 */
const describeGolden =
  process.env.PACKET37A_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;

const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "InboxConversation" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL, "channel" TEXT NOT NULL,
  "externalThreadId" TEXT NOT NULL, "customerId" TEXT,
  "customerName" TEXT, "customerPhone" TEXT,
  "status" TEXT NOT NULL DEFAULT 'OPEN', "assignedToUserId" TEXT,
  "unreadCount" INT NOT NULL DEFAULT 0, "lastMessageAt" TIMESTAMP(3),
  "lastMessagePreview" TEXT, "firstResponseAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3), "customerReadThroughAt" TIMESTAMP(3),
  "staffReadThroughAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "InboxMessage" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "conversationId" TEXT NOT NULL REFERENCES "InboxConversation"("id") ON DELETE CASCADE,
  "direction" TEXT NOT NULL, "body" TEXT NOT NULL, "senderUserId" TEXT,
  "replyToMessageId" TEXT, "quotedBody" TEXT, "quotedDirection" TEXT,
  "quotedSenderLabel" TEXT, "externalMessageId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'RECORDED',
  "attempts" INT NOT NULL DEFAULT 0, "lastError" TEXT, "metadata" JSONB,
  "mediaStatus" TEXT NOT NULL DEFAULT 'ACTIVE', "mediaExpiredAt" TIMESTAMP(3),
  "editedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id, "externalMessageId"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['InboxConversation','InboxMessage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

let golden: GoldenDb;
let db: DatabaseService;
let repo: InboxClaimOutboxDrizzleRepository;

async function seed(tenantId: string, msgId: string, over: Record<string, unknown> = {}) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
       VALUES ($1, $2, 'conn-1', 'WHATSAPP', 'thread-1')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, `conv-${msgId}`],
    );
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, metadata)
       VALUES ($1, $2, $3, $4, 'hello', 'user-1', $5, $6::jsonb)`,
      [tenantId, msgId, `conv-${msgId}`,
        (over.direction as string) ?? 'OUTBOUND',
        (over.status as string) ?? 'QUEUED',
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' })],
    );
  });
}

async function row(tenantId: string, msgId: string) {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.query(`SELECT * FROM "InboxMessage" WHERE tenant_id = $1 AND id = $2`,
      [tenantId, msgId]));
  return rows[0] as Record<string, unknown> | undefined;
}
const stampOf = (r: Record<string, unknown> | undefined) =>
  ((r?.metadata as Record<string, unknown>)?.send ?? {}) as Record<string, unknown>;

describeGolden('packet37-A inbox claim core golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    console.log(`[golden-packet37a] mode=${golden.mode} server=${golden.serverVersion}`);
    const owner = new Client({ connectionString: golden.ownerUrl });
    try { await owner.connect(); await owner.query(SCHEMA_SQL); }
    finally { await owner.end().catch(() => undefined); }
    const config: DatabaseConfig = {
      enabled: true, connectionString: golden.appUrl, poolMax: 16,
      idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000, lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet37a',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('concurrency: 16 parallel claims -> exactly one winner, QUEUED, ~120s lease', async () => {
    await seed(TENANT_A, 'm-race');
    const before = Date.now();
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'm-race', `node:w${i}`)),
    );
    expect(results.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
    const stored = await row(TENANT_A, 'm-race');
    expect(stored?.status).toBe('QUEUED'); // D5: no SENDING
    const stamp = stampOf(stored);
    const leaseMs = Date.parse(String(stamp.claimUntil)) - before;
    expect(leaseMs).toBeGreaterThan(100_000);
    expect(leaseMs).toBeLessThan(140_000);
    expect(stamp).toMatchObject({ v: 1, idempotencyKey: 'inbox-send-m-race',
      actor: { kind: 'staff', userId: 'user-1' }, approvalState: 'approved' });
  });

  it('lease extends per part (DB clock, RFC3339) + Go-shape records sorted', async () => {
    await seed(TENANT_A, 'm-parts');
    const claim = await repo.claimSend(TENANT_A, 'm-parts', 'node:o1', 30);
    expect(claim.outcome).toBe('claimed');
    const until0 = Date.parse(String(stampOf(await row(TENANT_A, 'm-parts')).claimUntil));
    expect(await repo.recordPartProgress(TENANT_A, 'm-parts', 'node:o1',
      [{ index: 1, externalId: 'e1', key: 'text:0' },
       { index: 0, externalId: 'e0', key: 'attachment' },
       { index: 1, externalId: 'e1', key: 'text:0' }], 'e1')).toBe(true);
    const stamp = stampOf(await row(TENANT_A, 'm-parts'));
    expect(stamp.parts).toEqual([
      { index: 0, externalId: 'e0', key: 'attachment' },
      { index: 1, externalId: 'e1', key: 'text:0' },
    ]);
    // Extended from 30s claim lease to ~120s (D1 default per part).
    expect(Date.parse(String(stamp.claimUntil))).toBeGreaterThan(until0 + 60_000);
    expect(String(stamp.claimUntil)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
    expect(String(stamp.updatedAt)).toMatch(/T.*([+-]\d{2}:\d{2}|Z)$/);
  });

  it('expired lease reclaim; stale owner fenced on every ledger leg', async () => {
    // Packet54-D: seed the expired lease directly (a
    // non-positive leaseSeconds now clamps to D1 default).
    await seed(TENANT_A, 'm-expire', {
      metadata: {
        send: {
          actor: { kind: 'staff', userId: 'user-1' },
          approvalState: 'approved',
          claimOwner: 'node:slow',
          claimUntil: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });
    expect((await repo.claimSend(TENANT_A, 'm-expire', 'node:next')).outcome).toBe('claimed');
    expect(await repo.recordPartProgress(TENANT_A, 'm-expire', 'node:slow',
      [{ index: 0, externalId: 'x', key: 'text:0' }], 'x')).toBe(false);
    expect(await repo.completeSend(TENANT_A, 'm-expire', 'node:slow', 'x')).toBeNull();
    expect(await repo.failSend(TENANT_A, 'm-expire', 'node:slow', 'x', true)).toBe(false);
    expect(await repo.releaseForRetry(TENANT_A, 'm-expire', 'node:slow', 'x')).toBe(false);
    // Ownerless markFailed cannot flip the live claim...
    expect(await repo.failSend(TENANT_A, 'm-expire', null, 'exhausted', false)).toBe(false);
    expect((await row(TENANT_A, 'm-expire'))?.status).toBe('QUEUED');
    // ...but after release it flips exactly once.
    expect(await repo.releaseForRetry(TENANT_A, 'm-expire', 'node:next', '429')).toBe(true);
    expect(await repo.failSend(TENANT_A, 'm-expire', null, 'exhausted', false)).toBe(true);
    expect(await repo.failSend(TENANT_A, 'm-expire', null, 'again', false)).toBe(false);
    expect(await row(TENANT_A, 'm-expire')).toMatchObject(
      { status: 'FAILED', attempts: 1, lastError: 'exhausted' });
  });

  it('concurrent complete (same owner) -> exactly one SENT, attempts=1', async () => {
    await seed(TENANT_A, 'm-complete');
    await repo.claimSend(TENANT_A, 'm-complete', 'node:o2');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        repo.completeSend(TENANT_A, 'm-complete', 'node:o2', 'ext-9')),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await row(TENANT_A, 'm-complete')).toMatchObject(
      { status: 'SENT', attempts: 1, externalMessageId: 'ext-9' });
    expect((await repo.claimSend(TENANT_A, 'm-complete', 'node:o3')).outcome).toBe('not_queued');
  });

  it('legacy string parts + Go index-only parts preserved verbatim on claim', async () => {
    await seed(TENANT_A, 'm-legacy', { metadata: { send: { parts: ['attachment'] } } });
    const a = await repo.claimSend(TENANT_A, 'm-legacy', 'node:o4');
    expect(a.outcome).toBe('claimed');
    expect(stampOf(await row(TENANT_A, 'm-legacy')).parts).toEqual(['attachment']);
    await seed(TENANT_A, 'm-go', { metadata: { send: {
      parts: [{ index: 0, externalId: 'go-e0' }] } } });
    expect((await repo.claimSend(TENANT_A, 'm-go', 'node:o5')).outcome).toBe('claimed');
    expect(stampOf(await row(TENANT_A, 'm-go')).parts).toEqual(
      [{ index: 0, externalId: 'go-e0' }]);
  });

  it('isolation: cross-tenant claim/ledger see nothing; inbound not_queued', async () => {
    await seed(TENANT_A, 'm-iso');
    expect((await repo.claimSend(TENANT_B, 'm-iso', 'node:x')).outcome).toBe('not_found');
    expect(await repo.recordPartProgress(TENANT_B, 'm-iso', 'node:x', [], null)).toBe(false);
    expect(await repo.completeSend(TENANT_B, 'm-iso', 'node:x', null)).toBeNull();
    expect(await repo.failSend(TENANT_B, 'm-iso', null, 'x', false)).toBe(false);
    expect((await row(TENANT_A, 'm-iso'))?.status).toBe('QUEUED');
    await seed(TENANT_A, 'm-in', { direction: 'INBOUND' });
    expect((await repo.claimSend(TENANT_A, 'm-in', 'node:x')).outcome).toBe('not_queued');
  });
});
