import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet57-D far-future
 * stamp-time horizon fence (Node + standalone Go
 * identical semantics, flag OFF, Go 0 live traffic):
 * Packet55-D bounded the lease duration at write, but a
 * stamp already on the row with claimUntil far in the
 * future read as a live lease forever — claim refused
 * already_claimed, sweep and both counts excluded it,
 * markFailed refused (silent QUEUED forever); a
 * far-future nextAttemptAt deferred forever, counted
 * nowhere. No D1 lease has >300s remaining and no D8
 * backoff exceeds 40s, so beyond-horizon stamp times
 * are malformed in effect (Packet47-D precedent): not
 * live, not deferred, healed by the next claim stamp.
 * In-horizon stamps behave exactly as before.
 *
 * Run: PACKET57D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet57d-inbox-stamp-horizon.golden --runInBand
 */
const describeGolden =
  process.env.PACKET57D_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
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



describeGolden('packet57-D inbox stamp-time horizon golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet57d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet57d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const far = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const near = () => new Date(Date.now() + 60 * 1000).toISOString();
  const leaseStamp = (owner: string, until: string) => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      claimOwner: owner,
      claimUntil: until,
    },
  });
  const deferStamp = (until: string) => ({
    send: {
      actor: { kind: 'staff', userId: 'user-1' },
      approvalState: 'approved',
      nextAttemptAt: until,
    },
  });

  it('beyond-horizon stamps are sweepable/counted; in-horizon are not', async () => {
    await seed(TENANT_A, 'far-lease', {
      ageSeconds: 600, attempts: 1, metadata: leaseStamp('go:old', far()),
    });
    await seed(TENANT_A, 'far-deferred', {
      ageSeconds: 600, attempts: 1, metadata: deferStamp(far()),
    });
    await seed(TENANT_A, 'near-lease', {
      ageSeconds: 600, attempts: 1, metadata: leaseStamp('go:live', near()),
    });
    await seed(TENANT_A, 'near-deferred', {
      ageSeconds: 600, attempts: 1, metadata: deferStamp(near()),
    });
    await seed(TENANT_A, 'far-exhausted', {
      ageSeconds: 600, attempts: 5, metadata: leaseStamp('go:old', far()),
    });
    await seed(TENANT_A, 'far-held', {
      ageSeconds: 600,
      metadata: {
        send: {
          actor: { kind: 'ai' },
          approvalState: 'pending',
          claimOwner: 'go:old',
          claimUntil: far(),
        },
      },
    });
    const ids = (await repo.stuckQueued(TENANT_A)).map((r) => r.id);
    expect(ids).toContain('far-lease');
    expect(ids).toContain('far-deferred');
    expect(ids).not.toContain('near-lease');
    expect(ids).not.toContain('near-deferred');
    expect(ids).not.toContain('far-exhausted');
    expect(ids).not.toContain('far-held');
    expect(await repo.stuckExhaustedCount(TENANT_A)).toBe(1);
    expect(await repo.stuckHeldApprovalCount(TENANT_A)).toBe(1);
  });

  it('16 parallel claims on far-lease row -> exactly 1 winner, stamp healed', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_A, 'far-lease', `node:p57-w${i}`),
      ),
    );
    expect(outcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((r) => r.outcome === 'already_claimed'),
    ).toHaveLength(15);
    const healed = await row(TENANT_A, 'far-lease');
    expect(healed?.attempts).toBe(1);
    const send = (healed?.metadata as { send: { claimUntil: string } }).send;
    const remainingMs = Date.parse(send.claimUntil) - Date.now();
    expect(remainingMs).toBeGreaterThan(0);
    expect(remainingMs).toBeLessThanOrEqual(120_000);
    // Healed live lease excludes it from the sweep again.
    const ids = (await repo.stuckQueued(TENANT_A)).map((r) => r.id);
    expect(ids).not.toContain('far-lease');
  });

  it('far-deferred claimable; near stamps keep their gates; markFailed horizon', async () => {
    expect(
      (await repo.claimSend(TENANT_A, 'far-deferred', 'node:p57')).outcome,
    ).toBe('claimed');
    expect(
      (await repo.claimSend(TENANT_A, 'near-lease', 'node:p57')).outcome,
    ).toBe('already_claimed');
    expect(
      (await repo.claimSend(TENANT_A, 'near-deferred', 'node:p57')).outcome,
    ).toBe('deferred');
    await seed(TENANT_A, 'far-lease-mf', {
      ageSeconds: 600, attempts: 1, metadata: leaseStamp('go:old', far()),
    });
    await seed(TENANT_A, 'far-deferred-mf', {
      ageSeconds: 600, attempts: 1, metadata: deferStamp(far()),
    });
    expect(
      await repo.failSend(TENANT_A, 'far-lease-mf', null, 'exhausted', false),
    ).toBe(true);
    expect(
      await repo.failSend(TENANT_A, 'far-deferred-mf', null, 'exhausted', false),
    ).toBe(true);
    expect(
      await repo.failSend(TENANT_A, 'near-lease', null, 'exhausted', false),
    ).toBe(false);
    expect((await row(TENANT_A, 'far-lease-mf'))?.status).toBe('FAILED');
    expect((await row(TENANT_A, 'near-lease'))?.status).toBe('QUEUED');
  });
});
