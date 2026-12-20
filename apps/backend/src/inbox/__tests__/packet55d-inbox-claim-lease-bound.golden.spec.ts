import { Client } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { InboxClaimOutboxDrizzleRepository } from '../inbox-claim-outbox-drizzle.repository';

/**
 * Golden embedded-PG proof, packet55-D lease-duration
 * bound fence (Node + standalone Go identical semantics,
 * flag OFF, Go 0 live traffic): Packet54-D clamped a
 * non-positive lease, but a tiny positive lease (1ms)
 * stamped a fence that expired before the winner reached
 * the provider — the next parallel copy reclaimed and
 * both sent — and a huge lease wedged a crashed owner's
 * row beyond claim/sweep/markFailed recovery (all refuse
 * a live lease, sweep counts exclude it: silent QUEUED
 * forever). D1 fixed the lease at 120s extended per
 * part, so the stamped duration is now exactly that
 * whatever the caller hands in (claim + part-progress
 * extension).
 *
 * Run: PACKET55D_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet55d-inbox-claim-lease-bound.golden --runInBand
 */
const describeGolden =
  process.env.PACKET55D_GOLDEN === '1' ? describe : describe.skip;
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

function stampOf(stored: Record<string, unknown> | undefined) {
  return (stored?.metadata as Record<string, unknown>).send as Record<
    string,
    unknown
  >;
}


describeGolden('packet55-D inbox claim lease-duration bound golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet55d] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet55d',
    };
    db = new DatabaseService({ config });
    repo = new InboxClaimOutboxDrizzleRepository(db);
  }, 120_000);

  afterAll(async () => {
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  const expectD1Lease = async (tenantId: string, id: string, before: number) => {
    const until = Date.parse(String(stampOf(await row(tenantId, id)).claimUntil));
    expect(until - before).toBeGreaterThan(100_000);
    expect(until - before).toBeLessThan(140_000);
  };

  it('tiny/huge lease stamps exactly D1 120s; duplicate fenced', async () => {
    for (const [id, lease] of [
      ['lease-tiny', 0.001],
      ['lease-one-sec', 1],
      ['lease-day', 86_400],
      ['lease-huge', 1e12],
    ] as const) {
      await seed(TENANT_A, id, { attempts: 0 });
      const before = Date.now();
      expect((await repo.claimSend(TENANT_A, id, 'node:p55', lease)).outcome).toBe(
        'claimed',
      );
      await expectD1Lease(TENANT_A, id, before);
      // Tiny lease pre-fix expired before the duplicate
      // arrived, so it also claimed and both sent.
      expect((await repo.claimSend(TENANT_A, id, 'node:other')).outcome).toBe(
        'already_claimed',
      );
    }
  });

  it('part-progress extension bounds tiny/huge lease to D1 120s', async () => {
    await seed(TENANT_B, 'extend-bound', { attempts: 0 });
    expect(
      (await repo.claimSend(TENANT_B, 'extend-bound', 'node:p55')).outcome,
    ).toBe('claimed');
    for (const lease of [0.001, 86_400]) {
      const before = Date.now();
      expect(
        await repo.recordPartProgress(
          TENANT_B,
          'extend-bound',
          'node:p55',
          [{ index: 0, externalId: 'e0', key: 'text:0' }],
          'e0',
          lease,
        ),
      ).toBe(true);
      await expectD1Lease(TENANT_B, 'extend-bound', before);
    }
    const sent = await repo.completeSend(TENANT_B, 'extend-bound', 'node:p55', 'ext-1');
    expect(sent?.status).toBe('SENT');
  });

  it('16 parallel tiny-lease claims -> exactly 1 winner; huge likewise', async () => {
    await seed(TENANT_C, 'race-tiny', { attempts: 1 });
    const tiny = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-tiny', `node:p55-w${i}`, 0.001),
      ),
    );
    expect(tiny.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(tiny.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
    expect((await row(TENANT_C, 'race-tiny'))?.attempts).toBe(1);

    await seed(TENANT_C, 'race-huge', { attempts: 1 });
    const before = Date.now();
    const huge = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        repo.claimSend(TENANT_C, 'race-huge', `node:p55-w${i}`, 86_400),
      ),
    );
    expect(huge.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
    expect(huge.filter((r) => r.outcome === 'already_claimed')).toHaveLength(15);
    await expectD1Lease(TENANT_C, 'race-huge', before);
  });
});
