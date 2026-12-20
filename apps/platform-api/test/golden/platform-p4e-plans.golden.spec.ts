// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type DatabaseConfig,
} from '../../src/database';
import {
  planById,
  setDefaultPlanVersion,
  updatePlanMetadata,
} from '../../src/plans/plans.drizzle';
import {
  consolePlanChangeRequest,
  insertPlanChangeRequest,
  rejectPlanChangeRequest,
} from '../../src/plan-change-requests/plan-change-requests.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden proof, platform P4-E safe writes (plans.writes +
 * plan-change-requests.writes): real embedded PostgreSQL, the
 * actual drizzle write functions inside
 * PlatformDatabaseService.withPlatform (operationClass 'write',
 * audit descriptor in-tx, D1 fail-closed) as platform_app.
 *
 * PRE-REGISTRATION BYPASS (honest scope): 'plans.write' /
 * 'plan-change-requests.write' purposes + the two closure flags
 * are coordinator-owned shared files, not yet registered, so
 * minting them throws today. This spec therefore drives the same
 * facade + audit machinery under the already-registered
 * 'leads.write' purpose (operator + system identities). The SQL,
 * shapes, audit rows and rollback proven here are the shipped
 * functions/descriptors; the coordinator MUST rerun this spec
 * with the real purposes after registration, before any flag ON.
 *
 * Schema: platform-p2-schema.sql (Plan/PlanVersion/Tenant/AddOn/
 * AuditLog/PlatformUser) + PlanChangeRequest DDL mirroring
 * prisma/schema.prisma + the PlanVersion_single_default_idx
 * partial unique index + write grants for platform_app.
 */

const OP = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLAN1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PLAN2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PV1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PV2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ADDON = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const REQ = '99999999-9999-4999-8999-999999999999';
const SEED_AT = '2026-12-01T00:00:00.000Z';

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

const operatorCtx = (purpose: 'plans.write' | 'plan-change-requests.write' = 'plans.write') =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose,
    operationClass: 'write',
  });
const systemCtx = () =>
  mintSystemContext({
    job: 'internal-plan-change-requests',
    purpose: 'plan-change-requests.write',
    operationClass: 'write',
    tenantIds: [TENANT],
  });

async function auditRows(action: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,entity,"entityId",before,after
     FROM "AuditLog" WHERE action = $1 ORDER BY "createdAt" ASC`,
    [action],
  );
  return rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-platform-p4e] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(
    fs.readFileSync(path.join(__dirname, 'platform-p2-schema.sql'), 'utf8'),
  );
  await owner.query(`
    -- PlanChangeRequestStatus type comes from platform-p2-schema.sql
    CREATE TABLE "PlanChangeRequest" (
      "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL,
      "targetPlanId" TEXT NOT NULL, "targetPlanVersionId" TEXT NOT NULL,
      "status" "PlanChangeRequestStatus" NOT NULL DEFAULT 'PENDING',
      "note" TEXT, "rejectionReason" TEXT,
      "requestedAddOnIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      "addOnChoiceMade" BOOLEAN NOT NULL DEFAULT false,
      "requestedBy" TEXT, "decidedBy" TEXT, "decidedAt" TIMESTAMP(3),
      "paymentStatus" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
      "couponCode" TEXT, "paymentProofId" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "PlanChangeRequest_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "PlanChangeRequest_tenantId_fkey" FOREIGN KEY ("tenantId")
        REFERENCES "Tenant"("id") ON DELETE CASCADE,
      CONSTRAINT "PlanChangeRequest_targetPlanId_fkey" FOREIGN KEY ("targetPlanId")
        REFERENCES "Plan"("id"),
      CONSTRAINT "PlanChangeRequest_targetPlanVersionId_fkey"
        FOREIGN KEY ("targetPlanVersionId") REFERENCES "PlanVersion"("id")
    );
    CREATE UNIQUE INDEX "PlanVersion_single_default_idx"
      ON "PlanVersion" ("isDefault") WHERE "isDefault" = true;
    GRANT UPDATE ON "Plan", "PlanVersion" TO platform_app;
    GRANT SELECT, INSERT, UPDATE ON "PlanChangeRequest" TO platform_app;
  `);
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt")
     VALUES ($1,'op@example.com','x','Op','SUPERADMIN',$2)`,
    [OP, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Plan" ("id","slug","name","description","isActive","isPublic","isFree","sortOrder","badge","createdAt","updatedAt") VALUES
     ($1,'starter','Starter','Start',true,true,false,1,NULL,$3,$3),
     ($2,'growth','Growth',NULL,true,true,false,2,'Popular',$3,$3)`,
    [PLAN1, PLAN2, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "PlanVersion" ("id","planId","version","price","currency","interval","trialDays","features","limits","pricing","graceDays","effectiveFrom","isDefault","createdAt","updatedAt") VALUES
     ($1,$3,1,'999.00','BDT','MONTHLY',14,ARRAY['storefront'],'{"orders":330}','{"baseFee":{"amount":999}}',7,$5,true,$5,$5),
     ($2,$4,1,'2499.00','BDT','MONTHLY',14,ARRAY['storefront','inbox'],'{"orders":1000}','{"baseFee":{"amount":2499}}',7,$5,false,$5,$5)`,
    [PV1, PV2, PLAN1, PLAN2, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "Tenant" ("id","slug","name","status","ownerEmail","planVersionId","createdAt","updatedAt")
     VALUES ($1,'zammam','ZAMMAM','ACTIVE','o@example.com',$2,$3,$3)`,
    [TENANT, PV1, SEED_AT],
  );
  await owner.query(
    `INSERT INTO "AddOn" ("id","slug","name","price","currency","interval","features","limits","createdAt","updatedAt")
     VALUES ($1,'inbox','Unified Inbox','499.00','BDT','MONTHLY',ARRAY['inbox'],'{}',$2,$2)`,
    [ADDON, SEED_AT],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p4e',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('plans.writes (P4-E)', () => {
  it('metadata update: exact shape, audit in-tx, price untouched', async () => {
    const data = { name: 'Starter X', badge: null, sortOrder: 3 };
    const { plan, updated } = await db.withPlatform(
      operatorCtx(),
      async (tx) => {
        const plan = await planById(tx, PLAN1);
        const updated = await updatePlanMetadata(tx, PLAN1, data);
        return { plan: plan!, updated: updated! };
      },
      {
        audit: ({ plan, updated }) => ({
          action: 'plan.update',
          entity: 'Plan',
          entityId: updated.id,
          before: {
            name: plan.name,
            isActive: plan.isActive,
            isPublic: plan.isPublic,
            isFree: plan.isFree,
            sortOrder: plan.sortOrder,
          },
          after: data,
        }),
      },
    );
    expect(plan.name).toBe('Starter');
    assertZeroDiff(
      'plan update shape',
      {
        id: PLAN1, slug: 'starter', name: 'Starter X',
        description: 'Start', isActive: true, isPublic: true,
        isFree: false, sortOrder: 3, badge: null,
        createdAt: new Date(SEED_AT), updatedAt: new Date(SEED_AT),
      },
      { ...updated, updatedAt: new Date(SEED_AT) },
    );
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      new Date(SEED_AT).getTime(),
    );
    const audits = await auditRows('plan.update');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM', actorId: OP, entity: 'Plan', entityId: PLAN1,
      before: { name: 'Starter', sortOrder: 1 },
      after: data,
    });
    const { rows } = await owner.query(
      `SELECT price::text AS price FROM "PlanVersion" WHERE id = $1`,
      [PV1],
    );
    expect(rows[0].price).toBe('999.00');
  });

  it('archive: isActive/isPublic false + audit', async () => {
    const updated = await db.withPlatform(
      operatorCtx(),
      (tx) =>
        updatePlanMetadata(tx, PLAN2, { isActive: false, isPublic: false }),
      {
        audit: (row) => ({
          action: 'plan.archive',
          entity: 'Plan',
          entityId: row!.id,
          before: { isActive: true, isPublic: true },
          after: { isActive: false, isPublic: false },
        }),
      },
    );
    expect(updated).toMatchObject({ isActive: false, isPublic: false });
    expect(await auditRows('plan.archive')).toHaveLength(1);
  });

  it('setDefault flip: exactly one default, audit; missing version rolls clear back', async () => {
    await db.withPlatform(
      operatorCtx(),
      async (tx) => {
        expect(await setDefaultPlanVersion(tx, PV2)).toBe(true);
        return { version: 1 };
      },
      {
        audit: () => ({
          action: 'plan.version.setDefault',
          entity: 'PlanVersion',
          entityId: PV2,
          before: { previousDefaultId: PV1 },
          after: { planId: PLAN2, version: 1, isDefault: true },
        }),
      },
    );
    let { rows } = await owner.query(
      `SELECT id FROM "PlanVersion" WHERE "isDefault" = true`,
    );
    expect(rows).toEqual([{ id: PV2 }]);
    expect(await auditRows('plan.version.setDefault')).toHaveLength(1);

    // Service guard shape: flip returns false -> throw inside tx ->
    // the clear-all must roll back, PV2 stays default, no audit.
    await expect(
      db.withPlatform(
        operatorCtx(),
        async (tx) => {
          const flipped = await setDefaultPlanVersion(
            tx,
            '00000000-0000-4000-8000-000000000000',
          );
          if (!flipped) throw new Error('Plan version not found');
          return {};
        },
        {
          audit: () => ({
            action: 'plan.version.setDefault',
            entity: 'PlanVersion',
            entityId: PV2,
          }),
        },
      ),
    ).rejects.toThrow('Plan version not found');
    ({ rows } = await owner.query(
      `SELECT id FROM "PlanVersion" WHERE "isDefault" = true`,
    ));
    expect(rows).toEqual([{ id: PV2 }]);
    expect(await auditRows('plan.version.setDefault')).toHaveLength(1);
  });

  it('audit failure rolls the metadata update back (D1 fail-closed)', async () => {
    await owner.query(`
      CREATE OR REPLACE FUNCTION fail_p4e_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit boom'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_p4e_audit_trg BEFORE INSERT ON "AuditLog"
        FOR EACH ROW WHEN (NEW.action = 'plan.update')
        EXECUTE FUNCTION fail_p4e_audit();
    `);
    try {
      await expect(
        db.withPlatform(
          operatorCtx(),
          (tx) => updatePlanMetadata(tx, PLAN1, { name: 'Should Not Stick' }),
          {
            audit: (row) => ({
              action: 'plan.update',
              entity: 'Plan',
              entityId: row!.id,
              after: { name: 'Should Not Stick' },
            }),
          },
        ),
      ).rejects.toThrow();
    } finally {
      await owner.query(
        `DROP TRIGGER IF EXISTS fail_p4e_audit_trg ON "AuditLog";
         DROP FUNCTION IF EXISTS fail_p4e_audit();`,
      );
    }
    const { rows } = await owner.query(
      `SELECT name FROM "Plan" WHERE id = $1`,
      [PLAN1],
    );
    expect(rows[0].name).toBe('Starter X');
    expect(await auditRows('plan.update')).toHaveLength(1);
  });
});

describe('plan-change-requests.writes (P4-E)', () => {
  it('create INSERT: VIEW shape zero-diff, SYSTEM audit in-tx', async () => {
    const created = await db.withPlatform(
      systemCtx(),
      (tx) =>
        insertPlanChangeRequest(tx, {
          id: REQ,
          tenantId: TENANT,
          targetPlanId: PLAN2,
          targetPlanVersionId: PV2,
          note: 'upgrade please',
          paymentStatus: 'PENDING_APPROVAL',
          paymentProofId: null,
          couponCode: null,
          requestedAddOnIds: [ADDON],
          addOnChoiceMade: true,
          requestedBy: 'tenant-user-1',
        }),
      {
        audit: (row) => ({
          action: 'plan-change-request.created',
          entity: 'PlanChangeRequest',
          entityId: row.id,
          tenantId: TENANT,
          after: {
            status: 'PENDING',
            targetPlanId: PLAN2,
            targetPlanVersionId: PV2,
            paymentStatus: 'PENDING_APPROVAL',
            couponCode: null,
            requestedBy: 'tenant-user-1',
          },
        }),
      },
    );
    assertZeroDiff(
      'pcr create shape',
      {
        id: REQ, tenantId: TENANT, targetPlanId: PLAN2,
        targetPlanVersionId: PV2, status: 'PENDING',
        note: 'upgrade please', rejectionReason: null,
        requestedAddOnIds: [ADDON], addOnChoiceMade: true,
        requestedBy: 'tenant-user-1', decidedBy: null, decidedAt: null,
        paymentStatus: 'PENDING_APPROVAL', paymentProofId: null,
        couponCode: null, createdAt: new Date(SEED_AT),
        updatedAt: new Date(SEED_AT), targetPlan: { name: 'Growth' },
      },
      {
        ...created,
        createdAt: new Date(SEED_AT),
        updatedAt: new Date(SEED_AT),
      },
    );
    const audits = await auditRows('plan-change-request.created');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'SYSTEM', actorId: null, tenantId: TENANT,
      entity: 'PlanChangeRequest', entityId: REQ,
    });
  });

  it('reject claim: console shape + audit; second claim loses, no extra audit', async () => {
    const decidedAt = new Date('2026-12-17T12:00:00.000Z');
    const { row, addOnRows } = await db.withPlatform(
      operatorCtx('plan-change-requests.write'),
      async (tx) => {
        const claimed = await rejectPlanChangeRequest(tx, {
          id: REQ,
          reason: 'Payment proof unclear',
          decidedBy: OP,
          decidedAt,
        });
        expect(claimed).toBe(true);
        const decided = await consolePlanChangeRequest(tx, REQ);
        return { ...decided!, tenantId: TENANT };
      },
      {
        audit: (result) => ({
          action: 'plan-change-request.rejected',
          entity: 'PlanChangeRequest',
          entityId: REQ,
          tenantId: result.tenantId,
          before: { status: 'PENDING' },
          after: {
            status: 'REJECTED',
            rejectionReason: 'Payment proof unclear',
          },
        }),
      },
    );
    expect(row).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Payment proof unclear',
      decidedBy: OP,
      tenant: { id: TENANT, name: 'ZAMMAM', slug: 'zammam' },
    });
    expect(row.decidedAt).toEqual(decidedAt);
    expect(row.updatedAt).toEqual(decidedAt);
    expect(addOnRows).toHaveLength(1);
    expect(addOnRows[0].price.toString()).toBe('499');
    expect(await auditRows('plan-change-request.rejected')).toHaveLength(1);

    // Lost claim, service shape: throw inside the tx -> rollback,
    // no second audit row.
    await expect(
      db.withPlatform(
        operatorCtx(),
        async (tx) => {
          const claimed = await rejectPlanChangeRequest(tx, {
            id: REQ,
            reason: 'again',
            decidedBy: OP,
            decidedAt: new Date(),
          });
          if (!claimed) throw new Error('already decided');
          return {};
        },
        {
          audit: () => ({
            action: 'plan-change-request.rejected',
            entity: 'PlanChangeRequest',
            entityId: REQ,
            tenantId: TENANT,
          }),
        },
      ),
    ).rejects.toThrow('already decided');
    expect(await auditRows('plan-change-request.rejected')).toHaveLength(1);
    const { rows } = await owner.query(
      `SELECT "rejectionReason" FROM "PlanChangeRequest" WHERE id = $1`,
      [REQ],
    );
    expect(rows[0].rejectionReason).toBe('Payment proof unclear');
  });
});
