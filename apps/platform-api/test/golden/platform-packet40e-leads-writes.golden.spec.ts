/**
 * Golden, Packet40 batch E platform residue: leads.writes.
 * Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: claim surface + claim-guarded mutations + convert as
 * PlatformTx leaves (leads.writes.drizzle), audited legs dual-path
 * in LeadsService under new closure 'leads.writes' (flag OFF in
 * production, claim-soak gate), claimStatus under leads.reads.
 * Audit-null legs (claim/heartbeat/release/request) are proven as
 * leaves on a real PG tx; service wiring stays Prisma until the
 * facade audit-null decision (heartbeat must not spam AuditLog).
 * Billing caller-tx leaves + media/email/sms merges were already
 * converted in prior packets (Packet32-D leaves exported, media
 * jsonb merge converted, email/sms money+settings.secret) — no
 * residue re-converted here.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
jest.mock('nodemailer', () => ({ __esModule: true, default: {} }), {
  virtual: true,
});
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  ClosureFlagsService,
  PlatformDatabaseService,
} from '../../src/database';
import { LeadsService } from '../../src/leads/leads.service';
import {
  claimLeadRow,
  heartbeatLeadRow,
  releaseLeadRow,
  requestClaimRow,
} from '../../src/leads/leads.writes.drizzle';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP_A = '22222222-2222-4222-8222-222222222222';
const OP_B = '33333333-3333-4333-8333-333333333333';
const SUPER = '11111111-1111-4111-8111-111111111111';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACTOR_A = { id: OP_A, role: 'SUPPORT' };
const ACTOR_B = { id: OP_B, role: 'BILLING' };
const ACTOR_S = { id: SUPER, role: 'SUPERADMIN' };

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;
let seq = 0;

function flags(closures: string) {
  return new ClosureFlagsService({
    env: {
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: closures,
    } as NodeJS.ProcessEnv,
    auditLog: () => undefined,
    warnLog: () => undefined,
  });
}
function prismaForbidden() {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`Prisma touched on SQL path: ${String(prop)}`);
      },
    },
  );
}
function service(closures: string, prisma: any = prismaForbidden()) {
  return new LeadsService(
    prisma,
    { isConfigured: () => false, verify: async () => ({ ok: true }) } as any,
    { assert: async () => undefined } as any,
    { isConfigured: () => false } as any,
    { record: async () => undefined } as any,
    undefined,
    db as any,
    flags(closures),
  );
}
async function seedLead(extra = ''): Promise<string> {
  seq += 1;
  const id = `lead-40e-${seq}`;
  await owner.query(
    `INSERT INTO "Lead" ("id","name","contact","contactType","status","createdAt","updatedAt" ${extra ? ',' + extra.split('=')[0] : ''})
     VALUES ($1,$2,'lead@example.com','email','NEW',now(),now() ${extra ? ',' + extra.split('=').slice(1).join('=') : ''})`,
    [id, `Lead ${seq}`],
  );
  return id;
}
/** Real PG tx adapter for audit-null leaves (facade needs audit). */
async function leafTx<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: golden.ownerUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    const tx = {
      query: async (text: string, params: unknown[] = []) =>
        (await client.query(text, params as never[])).rows,
    };
    const out = await fn(tx);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}
async function auditRows(entityId: string) {
  const { rows } = await owner.query(
    `SELECT "actorType","actorId","tenantId",action,before,after FROM "AuditLog" WHERE "entityId"=$1 ORDER BY "createdAt", ctid`,
    [entityId],
  );
  return rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(
    fs.readFileSync(path.join(__dirname, 'platform-p1-schema.sql'), 'utf8'),
  );
  await owner.query(
    fs.readFileSync(
      path.join(
        __dirname,
        '../../prisma/migrations/20261217170000_lead_claim_lock/migration.sql',
      ),
      'utf8',
    ),
  );
  await owner.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON "LeadClaimRequest" TO platform_app`,
  );
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt") VALUES
     ($1,'a@ecomate.bd','hash-SECRET-40e','Operator A','SUPPORT',now()),
     ($2,'b@ecomate.bd','hash-SECRET-40e','Operator B','BILLING',now()),
     ($3,'s@ecomate.bd','hash-SECRET-40e','Super','SUPERADMIN',now())`,
    [OP_A, OP_B, SUPER],
  );
  await owner.query(
    `INSERT INTO "Tenant" ("id","slug","name","ownerEmail","ownerPhone","updatedAt")
     VALUES ($1,'converted-co','Converted Co','o@example.com','+8801000000000',now())`,
    [TENANT],
  );
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet40e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('audit-null claim leaves on real PG', () => {
  it('claim → re-claim (audit null, claimedAt kept) → conflict → heartbeat → request dedupe → release acks', async () => {
    const id = await seedLead();
    const first = await leafTx((tx) => claimLeadRow(tx, id, OP_A));
    expect(first.result.isHolder).toBe(true);
    expect(first.result.holderName).toBe('Operator A');
    expect(first.audit).toMatchObject({
      action: 'lead.claimed',
      before: { claimedById: null },
      after: { claimedById: OP_A },
    });
    const again = await leafTx((tx) => claimLeadRow(tx, id, OP_A));
    expect(again.audit).toBeNull();
    expect(again.result.claimedAt.getTime()).toBe(
      first.result.claimedAt.getTime(),
    );
    await expect(leafTx((tx) => claimLeadRow(tx, id, OP_B))).rejects.toMatchObject({
      response: { code: 'LEAD_CLAIMED' },
    });
    const beat = await leafTx((tx) => heartbeatLeadRow(tx, id, OP_A));
    expect(beat.audit).toBeNull();
    expect(beat.result.claimExpiresAt.getTime()).toBeGreaterThan(Date.now());
    const req1 = await leafTx((tx) => requestClaimRow(tx, id, OP_B));
    const req2 = await leafTx((tx) => requestClaimRow(tx, id, OP_B));
    expect(req1.audit).toBeNull();
    expect(req2.result.requestId).toBe(req1.result.requestId);
    // claimStatus dual-path (leads.reads): holder sees pending Notify.
    const status = await service('leads.reads').claimStatus(id, OP_A, ACTOR_A);
    expect(status.isHolder).toBe(true);
    expect(status.pendingRequests).toHaveLength(1);
    expect(status.pendingRequests[0].requestedByName).toBe('Operator B');
    const rel = await leafTx((tx) => releaseLeadRow(tx, id, OP_A));
    expect(rel.result).toEqual({ released: true });
    expect(rel.audit).toBeNull();
    const { rows } = await owner.query(
      `SELECT count(*)::int AS n FROM "LeadClaimRequest" WHERE "leadId"=$1 AND "acknowledgedAt" IS NULL`,
      [id],
    );
    expect(rows[0].n).toBe(0);
    await expect(
      leafTx((tx) => heartbeatLeadRow(tx, id, OP_A)),
    ).rejects.toMatchObject({ response: { code: 'LEAD_CLAIMED' } });
    // Idempotent release by non-holder.
    expect((await leafTx((tx) => releaseLeadRow(tx, id, OP_B))).result).toEqual({
      released: false,
    });
  });
});

describe('leads.writes audited legs via LeadsService (flag ON in golden only)', () => {
  it('guarded status/assign/follow-up/notes + terminal release, audit in-tx', async () => {
    const id = await seedLead();
    await leafTx((tx) => claimLeadRow(tx, id, OP_A));
    const svc = service('leads.writes');
    // Non-holder mutation 409s naming holder.
    await expect(
      svc.updateStatus(id, { status: 'CONTACTED' } as never, OP_B, ACTOR_B),
    ).rejects.toMatchObject({ response: { code: 'LEAD_CLAIMED' } });
    const contacted: any = await svc.updateStatus(
      id,
      { status: 'CONTACTED' } as never,
      OP_A,
      ACTOR_A,
    );
    expect(contacted.status).toBe('CONTACTED');
    expect(contacted.claimedBy).toEqual({ id: OP_A, name: 'Operator A' });
    await expect(
      svc.assign(id, { assignedToId: 'missing-op' } as never, OP_A, ACTOR_A),
    ).rejects.toThrow('Operator not found');
    const assigned: any = await svc.assign(
      id,
      { assignedToId: OP_B } as never,
      OP_A,
      ACTOR_A,
    );
    expect(assigned.assignedTo).toEqual({
      id: OP_B,
      name: 'Operator B',
      email: 'b@ecomate.bd',
    });
    const followed: any = await svc.updateFollowUp(
      id,
      { followUpAt: '2027-01-15T10:00:00.000Z' } as never,
      OP_A,
      ACTOR_A,
    );
    expect(followed.followUpAt.toISOString()).toBe('2027-01-15T10:00:00.000Z');
    const noted: any = await svc.updateNotes(
      id,
      { internalNotes: '  called twice  ' } as never,
      OP_A,
      ACTOR_A,
    );
    expect(noted.internalNotes).toBe('called twice');
    const won: any = await svc.updateStatus(
      id,
      { status: 'WON' } as never,
      OP_A,
      ACTOR_A,
    );
    expect(won.claimedById).toBeNull();
    const audits = await auditRows(id);
    expect(audits.map((a: any) => a.action)).toEqual([
      'lead.status.update',
      'lead.assigned',
      'lead.followup.update',
      'lead.notes.update',
      'lead.status.update',
    ]);
    expect(audits.every((a: any) => a.actorType === 'PLATFORM' && a.actorId === OP_A)).toBe(true);
    expect(JSON.stringify(audits)).not.toContain('SECRET');
  });

  it('force-open: SUPERADMIN only, audit + ack in-tx', async () => {
    const id = await seedLead();
    await leafTx((tx) => claimLeadRow(tx, id, OP_A));
    await leafTx((tx) => requestClaimRow(tx, id, OP_B));
    const svc = service('leads.writes');
    await expect(svc.forceOpenClaim(id, OP_B, 'BILLING', ACTOR_B)).rejects.toThrow(
      'Only a superadmin can force-open a claimed lead',
    );
    const opened = await svc.forceOpenClaim(id, SUPER, 'SUPERADMIN', ACTOR_S);
    expect(opened.claimedById).toBe(SUPER);
    expect(opened.pendingRequests).toEqual([]);
    const audits = await auditRows(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'lead.claim.force_open',
      actorId: SUPER,
      before: { claimedById: OP_A },
      after: { claimedById: SUPER },
    });
  });

  it('convert: exactly-once WON link, tenant audit, claim conflict', async () => {
    const svc = service('leads.writes');
    const id = await seedLead();
    await expect(
      svc.convert(id, { tenantId: 'missing-tenant' } as never, OP_A, ACTOR_A),
    ).rejects.toThrow('Tenant not found');
    await leafTx((tx) => claimLeadRow(tx, id, OP_B));
    await expect(
      svc.convert(id, { tenantId: TENANT } as never, OP_A, ACTOR_A),
    ).rejects.toMatchObject({ response: { code: 'LEAD_CLAIMED' } });
    const converted: any = await svc.convert(
      id,
      { tenantId: TENANT } as never,
      OP_B,
      ACTOR_B,
    );
    expect(converted.status).toBe('WON');
    expect(converted.convertedTenant).toEqual({
      id: TENANT,
      name: 'Converted Co',
      slug: 'converted-co',
    });
    expect(converted.claimedById).toBeNull();
    await expect(
      svc.convert(id, { tenantId: TENANT } as never, OP_B, ACTOR_B),
    ).rejects.toMatchObject({ response: { code: 'LEAD_ALREADY_CONVERTED' } });
    const audits = await auditRows(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'lead.converted',
      tenantId: TENANT,
      after: { status: 'WON', convertedTenantId: TENANT },
    });
  });

  it('flag ON without actor fails closed; flag OFF stays Prisma', async () => {
    const id = await seedLead();
    await expect(
      service('leads.writes').updateStatus(
        id,
        { status: 'CONTACTED' } as never,
        OP_A,
        undefined,
      ),
    ).rejects.toThrow('Operator identity is required for this write');
    const sentinel = { id, status: 'CONTACTED', claimedById: null };
    const prisma = {
      lead: {
        findUnique: async () => ({ id, status: 'NEW' }),
        update: async () => sentinel,
      },
    };
    const off = await service('', prisma).updateStatus(
      id,
      { status: 'CONTACTED' } as never,
      OP_A,
      ACTOR_A,
    );
    expect(off).toEqual(sentinel);
  });
});
