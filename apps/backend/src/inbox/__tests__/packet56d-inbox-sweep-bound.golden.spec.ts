import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet56-D sweep-parameter
 * bound fence (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): Go stuckDefaults mapped
 * <=0 to the D4 300s/100 defaults while Node took the
 * sweep params verbatim — explicit 0 relayed every fresh
 * QUEUED row (duplicate jobs for in-flight sends) yet
 * relayed none at limit 0, and a negative limit threw a
 * PG error that failed the leg every tick. Both engines
 * also honored a tiny positive threshold (premature
 * relay), a huge threshold (recovery wedged, counts
 * silently 0), and a huge limit (bounded 100-row batch
 * defeated). D4 fixed the stuck age at 300s and both
 * callers pass exactly 300/100, so the threshold is now
 * exactly D4 whatever the caller hands in and the batch
 * is capped at 100; a smaller positive limit is honored.
 *
 * Run: PACKET56D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet56d-inbox-sweep-bound.golden --runInBand
 */
const describeGolden =
  process.env.PACKET56D_GOLDEN === '1' ? describe : describe.skip;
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



describeGolden('packet56-D inbox sweep-parameter bound golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet56d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet56d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('out-of-bound threshold/limit resolve to D4 300s/100', async () => {
    await seed(TENANT_A, 'fresh', { ageSeconds: 10 });
    await seed(TENANT_A, 'stuck', { ageSeconds: 600, attempts: 1 });
    await seed(TENANT_A, 'held', {
      ageSeconds: 600,
      metadata: {
        send: { actor: { kind: 'ai' }, approvalState: 'pending' },
      },
    });
    await seed(TENANT_A, 'exhausted', { ageSeconds: 600, attempts: 5 });
    await seed(TENANT_A, 'fresh-held', {
      ageSeconds: 10,
      metadata: {
        send: { actor: { kind: 'ai' }, approvalState: 'pending' },
      },
    });
    await seed(TENANT_A, 'fresh-exhausted', {
      ageSeconds: 10,
      attempts: 5,
    });
    // Pre-fix: (0,0) relayed none (LIMIT 0), (0,100)
    // relayed the fresh row too, (-5,-1) threw a PG
    // LIMIT error, (1,100000) relayed fresh, and a huge
    // threshold relayed none with counts silently 0.
    for (const [olderThan, limit] of [
      [0, 0],
      [0, 100],
      [-5, -1],
      [1, 100_000],
      [1e12, 100_000],
      [Number.NaN, Number.NaN],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [null, null],
      [300, 100],
    ] as const) {
      const rows = await repo.stuckQueued(
        TENANT_A,
        olderThan as number,
        limit as number,
      );
      expect(rows.map((r) => r.id)).toEqual(['stuck']);
    }
    for (const olderThan of [0, -5, 1, 1e12, Number.NaN]) {
      expect(await repo.stuckExhaustedCount(TENANT_A, olderThan)).toBe(1);
      expect(await repo.stuckHeldApprovalCount(TENANT_A, olderThan)).toBe(1);
    }
  });

  it('batch capped at 100 oldest-first; smaller limit honored', async () => {
    for (let i = 0; i < 105; i++) {
      await seed(TENANT_B, `batch-${String(i).padStart(3, '0')}`, {
        ageSeconds: 600 + i,
      });
    }
    for (const limit of [0, -1, 100_000, Number.NaN]) {
      const rows = await repo.stuckQueued(TENANT_B, 1, limit);
      expect(rows).toHaveLength(100);
      expect(rows[0].id).toBe('batch-104');
    }
    expect(await repo.stuckQueued(TENANT_B, 300, 2)).toHaveLength(2);
    expect(await repo.stuckQueued(TENANT_B, 300, 2.9)).toHaveLength(2);
  });

  it('16 parallel claims on sweep row -> exactly 1 winner', async () => {
    await seed(TENANT_C, 'race', { ageSeconds: 600, attempts: 1 });
    const swept = await repo.stuckQueued(TENANT_C, 0, 0);
    expect(swept.map((r) => r.id)).toEqual(['race']);
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race', `node:p56-w${i}`),
      ),
    );
    expect(outcomes.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(
      outcomes.filter((r) => r.outcome === 'already_claimed'),
    ).toHaveLength(15);
    expect((await row(TENANT_C, 'race'))?.attempts).toBe(1);
    // Live lease excludes it from the sweep again.
    expect(await repo.stuckQueued(TENANT_C, 0, 0)).toEqual([]);
  });
});
