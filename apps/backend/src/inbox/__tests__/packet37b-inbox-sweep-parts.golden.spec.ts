import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet37-B (Boss inbox
 * D3/D4/D5/D8 = A, 'inbox.claim-outbox' flag OFF in prod):
 * stuck-QUEUED sweep selection (5m age, no live claim,
 * attempts budget, direction/status, tenant isolation,
 * oldest-first + limit, exhausted count) and unified
 * {index, externalId} part records through progress /
 * complete / release / fail stamps. Status stays QUEUED
 * while claimed (D5, no SENDING).
 *
 * Run: PACKET37B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet37b-inbox-sweep-parts.golden --runInBand
 */
const describeGolden =
  process.env.PACKET37B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_D = '44444444-4444-4444-8444-444444444444';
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

async function seed(
  tenantId: string,
  msgId: string,
  over: {
    direction?: string;
    status?: string;
    attempts?: number;
    ageSeconds?: number;
    metadata?: unknown;
  } = {},
) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "InboxConversation" (tenant_id, id, "connectionId", channel, "externalThreadId")
       VALUES ($1, $2, 'conn-1', 'WHATSAPP', 'thread-1')
       ON CONFLICT (id) DO NOTHING`,
      [tenantId, `conv-${msgId}`],
    );
    await tx.query(
      `INSERT INTO "InboxMessage" (tenant_id, id, "conversationId", direction, body,
         "senderUserId", status, attempts, metadata, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'hello', 'user-1', $5, $6, $7::jsonb,
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8),
         (now() AT TIME ZONE 'UTC') - make_interval(secs => $8))`,
      [
        tenantId,
        msgId,
        `conv-${msgId}`,
        over.direction ?? 'OUTBOUND',
        over.status ?? 'QUEUED',
        over.attempts ?? 0,
        JSON.stringify(over.metadata ?? { clientMessageId: 'cm-1' }),
        over.ageSeconds ?? 0,
      ],
    );
  });
}

async function row(tenantId: string, msgId: string) {
  const rows = await db.withTenant(tenantId, (tx) =>
    tx.query(`SELECT * FROM "InboxMessage" WHERE tenant_id = $1 AND id = $2`, [
      tenantId,
      msgId,
    ]),
  );
  return rows[0] as Record<string, unknown> | undefined;
}

function stampOf(stored: Record<string, unknown> | undefined) {
  return (stored?.metadata as Record<string, unknown>).send as Record<
    string,
    unknown
  >;
}

describeGolden('packet37-B inbox sweep+parts golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet37b] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet37b',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('stuck selection: 5m + no live claim + budget, oldest first', async () => {
    const live = {
      send: {
        claimOwner: 'node:live',
        claimUntil: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    const expired = {
      send: {
        claimOwner: 'node:dead',
        claimUntil: new Date(Date.now() - 60_000).toISOString(),
        parts: [{ index: 0, externalId: 'ext-0' }],
        // Packet45-D: stamp actor/approval surfaced verbatim.
        actor: { kind: 'system' },
        approvalState: 'approved',
      },
    };
    await seed(TENANT_A, 'stuck-oldest', { ageSeconds: 3600 });
    await seed(TENANT_A, 'stuck-retry', { ageSeconds: 600, attempts: 4 });
    await seed(TENANT_A, 'stuck-expired-claim', {
      ageSeconds: 900,
      metadata: expired,
    });
    await seed(TENANT_A, 'young', { ageSeconds: 60 });
    await seed(TENANT_A, 'live-claim', { ageSeconds: 3600, metadata: live });
    await seed(TENANT_A, 'inbound', { ageSeconds: 3600, direction: 'INBOUND' });
    await seed(TENANT_A, 'sent', { ageSeconds: 3600, status: 'SENT' });
    await seed(TENANT_A, 'exhausted', { ageSeconds: 3600, attempts: 5 });
    await seed(TENANT_A, 'exhausted-live', {
      ageSeconds: 3600,
      attempts: 7,
      metadata: live,
    });
    await seed(TENANT_B, 'stuck-other-tenant', { ageSeconds: 3600 });

    const stuck = await repo.stuckQueued(TENANT_A);
    expect(stuck.map((r) => r.id)).toEqual([
      'stuck-oldest',
      'stuck-expired-claim',
      'stuck-retry',
    ]);
    expect(stuck[0].ageSeconds).toBeGreaterThanOrEqual(3595);
    expect(stuck[0].senderUserId).toBe('user-1');
    expect(stuck[2].attempts).toBe(4);
    // Packet45-D (Go Packet44-D parity): never-stamped row
    // surfaces ''/null; stamped row surfaces its original
    // actor/approval so the sweep cannot forge staff.
    expect(stuck[0]).toMatchObject({
      actorKind: '',
      actorUserId: null,
      approvalState: '',
    });
    expect(stuck[1]).toMatchObject({
      actorKind: 'system',
      actorUserId: null,
      approvalState: 'approved',
    });
    // Exhausted-but-QUEUED: alert-only count, live claim excluded.
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(1);
    // Limit bounds the relay batch.
    expect(
      (await repo.stuckQueued(TENANT_A, 300, 2)).map((r) => r.id),
    ).toEqual(['stuck-oldest', 'stuck-expired-claim']);
    // Tenant isolation: B sees only its own stuck row.
    expect((await repo.stuckQueued(TENANT_B)).map((r) => r.id)).toEqual([
      'stuck-other-tenant',
    ]);
    expect(await repo.stuckExhaustedCount(TENANT_B)).toBe(0);
  });

  it('parts records through progress + complete; QUEUED while claimed', async () => {
    await seed(TENANT_A, 'parts-legacy', {
      metadata: { send: { parts: ['catalog:0'] } },
    });
    const claimed = await repo.claimSend(TENANT_A, 'parts-legacy', 'node:p37');
    expect(claimed.outcome).toBe('claimed');
    // D5: claimed row is still QUEUED, never SENDING.
    expect((await row(TENANT_A, 'parts-legacy'))?.status).toBe('QUEUED');
    const records = [
      { index: 0, externalId: 'ext-text' },
      { index: 1, externalId: 'ext-catalog' },
    ];
    expect(
      await repo.recordPartProgress(
        TENANT_A,
        'parts-legacy',
        'node:p37',
        records,
        'ext-catalog',
      ),
    ).toBe(true);
    expect(stampOf(await row(TENANT_A, 'parts-legacy')).parts).toEqual(
      records,
    );
    const sent = await repo.completeSend(
      TENANT_A,
      'parts-legacy',
      'node:p37',
      'ext-catalog',
      records,
    );
    expect(sent?.status).toBe('SENT');
    expect(stampOf(await row(TENANT_A, 'parts-legacy'))).toMatchObject({
      outcome: 'sent',
      claimOwner: null,
      parts: records,
    });
  });

  it('release/fail carry normalized records (Go-decodable stamp)', async () => {
    await seed(TENANT_A, 'parts-release', {
      metadata: { send: { parts: ['text:0'] } },
    });
    await repo.claimSend(TENANT_A, 'parts-release', 'node:p37');
    const records = [{ index: 0, externalId: 'ext-text' }];
    expect(
      await repo.releaseForRetry(
        TENANT_A,
        'parts-release',
        'node:p37',
        '429',
        records,
      ),
    ).toBe(true);
    let stored = await row(TENANT_A, 'parts-release');
    expect(stored).toMatchObject({ status: 'QUEUED', attempts: 1 });
    expect(stampOf(stored).parts).toEqual(records);

    await repo.claimSend(TENANT_A, 'parts-release', 'node:p37b');
    expect(
      await repo.failSend(
        TENANT_A,
        'parts-release',
        'node:p37b',
        'bad number',
        true,
        records,
      ),
    ).toBe(true);
    stored = await row(TENANT_A, 'parts-release');
    expect(stored).toMatchObject({ status: 'FAILED', attempts: 2 });
    expect(stampOf(stored)).toMatchObject({
      outcome: 'failed',
      parts: records,
    });
  });

  it('packet46-D eligibility: held/deferred never starve batch; 16 claims -> 1', async () => {
    // Held rows are OLDEST: pre-46 they consumed the bounded
    // batch and starved recoverable rows behind them.
    await seed(TENANT_C, 'held-pending', {
      ageSeconds: 7200,
      metadata: { send: { actor: { kind: 'ai' }, approvalState: 'pending' } },
    });
    await seed(TENANT_C, 'held-rejected', {
      ageSeconds: 7100,
      metadata: { send: { actor: { kind: 'ai' }, approvalState: 'rejected' } },
    });
    await seed(TENANT_C, 'held-exhausted', {
      ageSeconds: 7050,
      attempts: 5,
      metadata: { send: { approvalState: 'pending' } },
    });
    // Future nextAttemptAt (Go backoff stamp): not relayed early.
    await seed(TENANT_C, 'deferred', {
      ageSeconds: 7000,
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    await seed(TENANT_C, 'deferral-past', {
      ageSeconds: 800,
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          nextAttemptAt: '2000-01-01T00:00:00.000Z',
        },
      },
    });
    // Malformed nextAttemptAt: sweepable, no cast-poison.
    await seed(TENANT_C, 'deferral-bad', {
      ageSeconds: 700,
      attempts: 1,
      metadata: {
        send: { approvalState: 'approved', nextAttemptAt: 'not-a-date' },
      },
    });
    await seed(TENANT_C, 'recoverable', { ageSeconds: 600 });

    expect(
      (await repo.stuckQueued(TENANT_C, 300, 2)).map((r) => r.id),
    ).toEqual(['deferral-past', 'deferral-bad']);
    expect((await repo.stuckQueued(TENANT_C)).map((r) => r.id)).toEqual([
      'deferral-past',
      'deferral-bad',
      'recoverable',
    ]);
    // Held counted by leg; exhausted-held counts exhausted only.
    expect(await repo.stuckHeldApprovalCount(TENANT_C)).toBe(2);
    expect(await repo.stuckExhaustedCount(TENANT_C)).toBe(1);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(0);

    // Claim fence on a sweep-selected row: 16 -> exactly 1.
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'recoverable', `node:p46-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
    // Live claim leaves the sweep; held count unchanged.
    expect((await repo.stuckQueued(TENANT_C)).map((r) => r.id)).toEqual([
      'deferral-past',
      'deferral-bad',
    ]);
    expect(await repo.stuckHeldApprovalCount(TENANT_C)).toBe(2);
  });

  it('packet47-D malformed stamp times: not a live lease, no cast-poison; 16 claims -> 1', async () => {
    // Garbage/empty/non-string claimUntil: JS claim check
    // already said not-live, but LIVE_CLAIM cast threw and
    // poisoned claim + every sweep leg for the tenant.
    await seed(TENANT_D, 'bad-claim', {
      ageSeconds: 900,
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:dead',
          claimUntil: 'not-a-date',
          nextAttemptAt: 'garbage',
          updatedAt: '',
        },
      },
    });
    await seed(TENANT_D, 'bad-claim-num', {
      ageSeconds: 850,
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:dead',
          claimUntil: 12345,
        },
      },
    });
    await seed(TENANT_D, 'live-valid', {
      ageSeconds: 3600,
      attempts: 1,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:live',
          claimUntil: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    await seed(TENANT_D, 'exhausted-bad', {
      ageSeconds: 500,
      attempts: 5,
      metadata: {
        send: {
          approvalState: 'approved',
          claimOwner: 'node:dead',
          claimUntil: '',
        },
      },
    });

    expect((await repo.stuckQueued(TENANT_D)).map((r) => r.id)).toEqual([
      'bad-claim',
      'bad-claim-num',
    ]);
    expect(await repo.stuckExhaustedCount(TENANT_D)).toBe(1);
    expect(await repo.stuckHeldApprovalCount(TENANT_D)).toBe(0);

    // failSend(owner=null) flips a malformed-lease row,
    // still fences the valid live lease.
    expect(
      await repo.failSend(TENANT_D, 'bad-claim-num', null, 'dead stamp', false),
    ).toBe(true);
    expect(
      await repo.failSend(TENANT_D, 'live-valid', null, 'stale', false),
    ).toBe(false);

    // 16 claims on the malformed-stamp row -> exactly 1,
    // stamp healed to a parseable DB-clock lease.
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_D, 'bad-claim', `node:p47-${i}`),
      ),
    );
    expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((o) => o.outcome === 'already_claimed'),
    ).toHaveLength(15);
    const stored = await row(TENANT_D, 'bad-claim');
    expect(
      Number.isFinite(Date.parse(stampOf(stored).claimUntil as string)),
    ).toBe(true);
    expect(stampOf(stored).nextAttemptAt).toBeUndefined();
    // Live claim leaves the sweep.
    expect((await repo.stuckQueued(TENANT_D)).map((r) => r.id)).toEqual([]);
  });

  it('isolation: no-GUC sees 0 rows', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    await client.connect();
    try {
      const r = await client.query(
        `SELECT count(*)::int AS n FROM "InboxMessage"`,
      );
      expect(r.rows[0].n).toBe(0);
    } finally {
      await client.end().catch(() => undefined);
    }
  });
});
