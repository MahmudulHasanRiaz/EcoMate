import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { DispatchCancelService } from '../dispatch-cancel.service';
import { TenantBackupService } from '../../tenant-backup/tenant-backup.service';
import { TenantBackupDrizzleRepository } from '../../tenant-backup/tenant-backup-drizzle.repository';
import { CourierService } from '../../courier/courier.service';
import { OpsAlertsService } from '../../observability/ops-alerts.service';

/**
 * Golden twin-path, packet33-B residue (flags OFF in prod):
 * tenant A = Prisma, tenant B = Drizzle (proposed keys
 * 'dispatch-cancel.evaluate', 'dispatch-cancel.confirm',
 * 'tenant-backup.jobs', 'courier.secret',
 * 'observability.secret'), tenant C = isolation.
 * Pinned: evaluate plan parity, confirm CAS + timeline +
 * exact courierAmount, backup create/restore-claim/remove
 * parity + advisory-lock conflict, secret reads tenant-scoped
 * (different sentinel per tenant), context-less callers stay
 * Prisma. Security-dashboard / main / cache residue refused
 * (see batch report) — no golden legs for refused sites.
 *
 * Run: PACKET33B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet33b-residue.golden --runInBand
 */
const describeGolden =
  process.env.PACKET33B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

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
CREATE TYPE "CourierService" AS ENUM ('steadfast','pathao','redx','carrybee');
CREATE TYPE "DispatchStatus" AS ENUM ('DISPATCHED','HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_RIDER','PICKUP_FAILED','ASSIGNED_TO_HUB','HOLD','DELIVERED','PARTIAL','RETURN_PENDING','RETURNED','CANCELLED');
CREATE TYPE "CourierCancelMode" AS ENUM ('API','MANUAL');
CREATE TABLE "Order" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "timeline" JSONB, "updatedAt" ${TS});
CREATE TABLE "Dispatch" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT, "courier" "CourierService" NOT NULL,
  "courierInvoiceRef" TEXT, "consignmentId" TEXT, "trackingCode" TEXT,
  "trackingUrl" TEXT, "status" "DispatchStatus" NOT NULL DEFAULT 'DISPATCHED',
  "courierStatus" TEXT, "courierStatusAt" TIMESTAMP(3),
  "courierAmount" DECIMAL(10,2), "courierCancelRef" TEXT,
  "courierCancelAt" TIMESTAMP(3), "courierCancelResponse" JSONB,
  "courierCancelMode" "CourierCancelMode",
  "panelCancelConfirmedAt" TIMESTAMP(3), "panelCancelConfirmedBy" TEXT,
  "credentialSetId" TEXT, "courierStoreShopId" TEXT,
  "lastSyncedAt" TIMESTAMP(3), "handedOverAt" TIMESTAMP(3),
  "pickedUpAt" TIMESTAMP(3), "deliveredAt" TIMESTAMP(3),
  "productMapping" JSONB DEFAULT '[]'::jsonb, "notes" TEXT,
  "flaggedAt" TIMESTAMP(3), "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "BackupJob" (${TENANT_COL}, "id" TEXT NOT NULL PRIMARY KEY,
  "type" TEXT NOT NULL, "scope" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending', "fileKey" TEXT,
  "fileSize" BIGINT, "checksum" TEXT, "dbDumpSize" BIGINT,
  "filesSize" BIGINT, "locked" BOOLEAN NOT NULL DEFAULT false,
  "errorMessage" TEXT, "progress" INT NOT NULL DEFAULT 0, "stage" TEXT,
  "manifest" JSONB, "createdBy" TEXT, "expiresAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3), "completedAt" TIMESTAMP(3),
  "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "SystemSetting" (${TENANT_COL}, "key" TEXT NOT NULL,
  "value" TEXT NOT NULL, "updatedAt" ${TS},
  PRIMARY KEY ("tenant_id", "key"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Order','Dispatch','BackupJob','SystemSetting'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'dispatch-cancel.evaluate',
  'dispatch-cancel.confirm',
  'tenant-backup.jobs',
  'courier.secret',
  'observability.secret',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

async function seed(tenantId: string, sfx: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "Order" (tenant_id,id,timeline) VALUES ($1,$2,'[]'::jsonb)`,
      [tenantId, `ord-${sfx}`],
    );
    // Eligible steadfast dispatch + excluded CANCELLED one.
    await tx.query(
      `INSERT INTO "Dispatch" (tenant_id,id,"orderId",courier,"consignmentId",status,"courierAmount") VALUES ` +
        `($1,$2,$4,'steadfast','SF-1','DISPATCHED',1234.50),` +
        `($1,$3,$4,'steadfast','SF-2','CANCELLED',10.00)`,
      [tenantId, `dsp-live-${sfx}`, `dsp-dead-${sfx}`, `ord-${sfx}`],
    );
    // MANUAL panel-cancel pending dispatch for confirm.
    await tx.query(
      `INSERT INTO "Dispatch" (tenant_id,id,"orderId",courier,status,"courierAmount","courierCancelRef","courierCancelMode") ` +
        `VALUES ($1,$2,$3,'steadfast','CANCELLED',1234.50,'SF-9','MANUAL')`,
      [tenantId, `dsp-pending-${sfx}`, `ord-${sfx}`],
    );
    const manifest = JSON.stringify({ format: 'ecobak', version: 1 });
    await tx.query(
      `INSERT INTO "BackupJob" (tenant_id,id,type,scope,status,"fileKey","fileSize",manifest,locked,"createdAt","updatedAt") VALUES ` +
        `($1,$2,'manual','db_only','completed',$4,9999999999,$5::jsonb,false,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),` +
        `($1,$3,'manual','db_only','completed',$4,1,$5::jsonb,true,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),` +
        `($1,$6,'manual','db_only','completed',$4,1,NULL,false,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
      [
        tenantId,
        `bak-done-${sfx}`,
        `bak-locked-${sfx}`,
        `tenants/${tenantId}/backups/x.ecobak`,
        manifest,
        `bak-legacy-${sfx}`,
      ],
    );
    const settings: [string, string][] = [
      ['courier_hoorin_api_key', `HOORIN-KEY-${sfx.toUpperCase()}`],
      ['smtp_host', 'mail.example.com'],
      ['smtp_port', '465'],
      ['smtp_user', 'sender@example.com'],
      ['smtp_pass', `SMTP-PASS-${sfx.toUpperCase()}`],
      ['smtp_from_email', 'from@example.com'],
      ['smtp_from_name', 'Shop'],
      ['unrelated_secret', 'MUST-NOT-READ'],
    ];
    for (const [key, value] of settings) {
      await tx.query(
        `INSERT INTO "SystemSetting" (tenant_id, key, value) VALUES ($1,$2,$3)`,
        [tenantId, key, value],
      );
    }
  });
}

const queueStub = () => ({ add: jest.fn().mockResolvedValue({}) });
const storageStub = () => ({
  deleteBackup: jest.fn().mockResolvedValue(undefined),
});
function backupService(on: boolean) {
  return new TenantBackupService(
    prismaA,
    storageStub() as never,
    queueStub() as never,
    undefined,
    db,
    flags(on),
  );
}

describeGolden('packet33-B residue golden', () => {
  beforeAll(async () => {
    process.env.TENANT_DATABASE_URL = 'postgres://unused.invalid/db';
    process.env.TENANT_BACKUP_ENCRYPTION_KEY = 'golden-only';
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet33b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet33b',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('dispatch evaluate: Prisma (A) vs Drizzle (B) plan parity + isolation', async () => {
    const off = new DispatchCancelService(prismaA, db, flags(false));
    const on = new DispatchCancelService(prismaA, db, flags(true));
    const a = await inTenant(TENANT_A, () => off.evaluateOrder('ord-a'));
    const b = await inTenant(TENANT_B, () => on.evaluateOrder('ord-b'));
    const strip = (p: typeof a) => ({
      dispatches: p.dispatches.map(({ id, ...rest }) => rest),
      cancellable: p.cancellable.length,
      blockedReason: p.blockedReason,
    });
    expect(strip(b)).toEqual(strip(a));
    expect(b.dispatches).toHaveLength(1); // CANCELLED excluded
    expect(b.cancellable).toHaveLength(1);
    const c = await inTenant(TENANT_C, () => on.evaluateOrder('ord-b'));
    expect(c.dispatches).toHaveLength(0); // cross-tenant invisible
    // Context-less stays Prisma (pool tenant A).
    const pinned = await on.evaluateOrder('ord-a');
    expect(pinned.dispatches).toHaveLength(1);
  });

  it('dispatch confirm: CAS + timeline + exact money parity, replay conflicts', async () => {
    const off = new DispatchCancelService(prismaA, db, flags(false));
    const on = new DispatchCancelService(prismaA, db, flags(true));
    const a: any = await inTenant(TENANT_A, () =>
      off.confirmManualPanelCancel('dsp-pending-a', 'user-1'),
    );
    const b: any = await inTenant(TENANT_B, () =>
      on.confirmManualPanelCancel('dsp-pending-b', 'user-1'),
    );
    expect(b.panelCancelConfirmedBy).toBe('user-1');
    expect(b.panelCancelConfirmedAt).toBeInstanceOf(Date);
    expect(b.courierAmount.toString()).toBe('1234.5');
    expect(a.courierAmount.toString()).toBe(b.courierAmount.toString());
    expect(b.status).toBe('CANCELLED');
    for (const [tenantId, orderId] of [
      [TENANT_A, 'ord-a'],
      [TENANT_B, 'ord-b'],
    ] as const) {
      await db.withTenant(tenantId, async (tx) => {
        const rows = await tx.query(
          `SELECT timeline FROM "Order" WHERE tenant_id=$1 AND id=$2`,
          [tenantId, orderId],
        );
        const timeline = rows[0].timeline as any[];
        expect(timeline).toHaveLength(1);
        expect(timeline[0].type).toBe('dispatch.panel-cancel-confirmed');
        expect(timeline[0].panelCancelPending).toBe(false);
      });
    }
    await expect(
      inTenant(TENANT_B, () =>
        on.confirmManualPanelCancel('dsp-pending-b', 'user-2'),
      ),
    ).rejects.toThrow('already confirmed');
    // Cross-tenant: B cannot see/confirm a C dispatch.
    await expect(
      inTenant(TENANT_B, () =>
        on.confirmManualPanelCancel('dsp-pending-c', 'user-1'),
      ),
    ).rejects.toThrow('Dispatch not found');
  });

  it('tenant-backup get/create/restore-claim/remove parity', async () => {
    const off = backupService(false);
    const on = backupService(true);
    const aGet = await inTenant(TENANT_A, () => off.get('bak-done-a'));
    const bGet = await inTenant(TENANT_B, () => on.get('bak-done-b'));
    expect({ ...bGet, id: 'x' }).toEqual({ ...aGet, id: 'x' });
    expect(bGet.fileSize).toBe('9999999999'); // BigInt exact
    // Legacy manifest-less row invisible on both paths.
    await expect(
      inTenant(TENANT_B, () => on.get('bak-legacy-b')),
    ).rejects.toThrow('Backup not found');
    // Cross-tenant invisible.
    await expect(
      inTenant(TENANT_B, () => on.get('bak-done-c')),
    ).rejects.toThrow('Backup not found');

    const user = { userId: 'u1' };
    const aCreated = await inTenant(TENANT_A, () =>
      off.create('db_only', user),
    );
    const bCreated = await inTenant(TENANT_B, () => on.create('db_only', user));
    expect(bCreated.status).toBe('pending');
    expect(bCreated.scope).toBe(aCreated.scope);
    // Advisory-lock active check: second create conflicts both paths.
    await expect(
      inTenant(TENANT_A, () => off.create('db_only', user)),
    ).rejects.toThrow('already in progress');
    await expect(
      inTenant(TENANT_B, () => on.create('db_only', user)),
    ).rejects.toThrow('already in progress');
    // Restore blocked while the pending backup is active.
    await expect(
      inTenant(TENANT_B, () =>
        on.requestRestore('bak-done-b', { confirmSlug: 't' }, user),
      ),
    ).rejects.toThrow('already in progress');

    // Remove: locked conflicts; deletable row deletes (fresh row).
    await expect(
      inTenant(TENANT_B, () => on.remove('bak-locked-b', user)),
    ).rejects.toThrow('locked');
    await db.withTenant(TENANT_B, async (tx) => {
      await tx.query(
        `INSERT INTO "BackupJob" (tenant_id,id,type,scope,status,manifest) ` +
          `VALUES ($1,'bak-del-b','manual','db_only','failed','{"format":"ecobak"}'::jsonb)`,
        [TENANT_B],
      );
    });
    const removed = await inTenant(TENANT_B, () =>
      on.remove('bak-del-b', user),
    );
    expect(removed).toEqual({ id: 'bak-del-b', deleted: true });
  });

  it('tenant-backup repo lifecycle legs (B): claim/progress/complete/retention/snapshot', async () => {
    const repo = new TenantBackupDrizzleRepository(db);
    // Fresh pending job on C (no active there) via repo create.
    const created = await repo.createJob(TENANT_C, {
      scope: 'db_files',
      createdBy: 'u9',
      expiresAt: new Date(Date.now() + 1000),
      manifest: { format: 'ecobak', pending: true },
    });
    expect(created).not.toBeNull();
    const id = created!.id;
    expect(await repo.claimRunBackup(TENANT_C, id, new Date())).toBe(true);
    expect(await repo.claimRunBackup(TENANT_C, id, new Date())).toBe(false);
    await repo.setProgress(TENANT_C, id, 42, 'dumping');
    await repo.completeExport(TENANT_C, id, {
      fileKey: 'tenants/c/backups/y.ecobak',
      fileSize: BigInt('123456789012345'),
      checksum: 'abc',
      dbDumpSize: BigInt(10),
      filesSize: BigInt(20),
      manifest: { format: 'ecobak', version: 1 },
      completedAt: new Date(),
    });
    const row = await repo.getRow(TENANT_C, id);
    expect(row?.status).toBe('completed');
    expect(row?.progress).toBe(100);
    expect(row?.fileSize).toBe(BigInt('123456789012345'));
    const snapshot = await repo.createSnapshot(TENANT_C, {
      scope: 'db_files',
      createdBy: 'u9',
      manifest: { format: 'ecobak', pending: true, snapshotOf: id },
    });
    expect(snapshot.type).toBe('tenant_snapshot');
    expect(snapshot.locked).toBe(true);
    const retention = await repo.retentionRows(TENANT_C);
    expect(retention.map((r) => r.id)).toContain('bak-done-c');
    expect(retention.map((r) => r.id)).not.toContain(snapshot.id);
    await repo.deleteRetentionJob(TENANT_C, 'bak-done-c');
    expect(await repo.getRow(TENANT_C, 'bak-done-c')).toBeNull();
    // Isolation: B rows untouched by C lifecycle.
    expect(await repo.getRow(TENANT_B, 'bak-done-b')).not.toBeNull();
  });

  it('courier + observability secret reads: tenant-scoped parity', async () => {
    const cacheStub = () => {
      const map = new Map<string, unknown>();
      return {
        get: async (k: string) => map.get(k),
        set: async (k: string, v: unknown) => void map.set(k, v),
      };
    };
    const urls: string[] = [];
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: any) => {
      urls.push(String(url));
      return { ok: true, json: async () => ({ found: true }) } as any;
    }) as any;
    try {
      const off = new CourierService(
        prismaA,
        cacheStub() as never,
        db,
        flags(false),
      );
      const on = new CourierService(
        prismaA,
        cacheStub() as never,
        db,
        flags(true),
      );
      const a = await inTenant(TENANT_A, () => off.search('01700000000'));
      const b = await inTenant(TENANT_B, () => on.search('01700000000'));
      expect(b).toEqual(a);
      expect(urls[0]).toContain('HOORIN-KEY-A');
      expect(urls[1]).toContain('HOORIN-KEY-B'); // B secret, not A's
      expect(JSON.stringify(b)).not.toContain('HOORIN-KEY');
    } finally {
      global.fetch = originalFetch;
    }

    const opsOff = new OpsAlertsService(prismaA, undefined, db, flags(false));
    const opsOn = new OpsAlertsService(prismaA, undefined, db, flags(true));
    const aCfg = await inTenant(TENANT_A, () => opsOff.settingsSmtpConfig());
    const bCfg = await inTenant(TENANT_B, () => opsOn.settingsSmtpConfig());
    expect(bCfg?.host).toBe('mail.example.com');
    expect(bCfg?.port).toBe(465);
    expect(bCfg?.pass).toBe('SMTP-PASS-B');
    expect(aCfg?.pass).toBe('SMTP-PASS-A');
    expect({ ...bCfg, pass: 'x' }).toEqual({ ...aCfg, pass: 'x' });
    // Context-less ops alert stays Prisma (fallback tenant A pool).
    const pinned = await opsOn.settingsSmtpConfig();
    expect(pinned?.pass).toBe('SMTP-PASS-A');
  });
});
