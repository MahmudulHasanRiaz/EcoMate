// Pin TZ before Date/pg parsing (same reason as leads-reads golden).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import { AuditService } from '../../src/common/audit.service';
import { LeadsService } from '../../src/leads/leads.service';
import { PlatformDatabaseService } from '../../src/database';
import type { DatabaseConfig } from '../../src/database/database.config';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Lead claim lock (D5) golden proof on real embedded PostgreSQL:
 * the actual LeadsService (Drizzle path) against the pilot schema +
 * the shipped claim-lock migration (applied twice — idempotent
 * guards). No mocks for the database; only captcha/rate-limit/mail
 * are stubbed (untouched by claim paths).
 *
 * NOTE for platform P1 integration: platform-p1-schema.sql predates
 * the claim columns / LeadClaimRequest — this spec applies the real
 * migration on top and grants platform_app on the new table itself.
 * The pilot schema + grants should absorb both when P1 lands.
 */

const SUPER = '11111111-1111-4111-8111-111111111111';
const OP_A = '22222222-2222-4222-8222-222222222222';
const OP_B = '33333333-3333-4333-8333-333333333333';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let golden: GoldenDb;
let owner: Client;
let platformDb: PlatformDatabaseService;
let service: LeadsService;
let leadSeq = 0;

async function seedLead(): Promise<string> {
  leadSeq += 1;
  const id = `dddddddd-dddd-4ddd-8ddd-${String(leadSeq).padStart(12, '0')}`;
  await owner.query(
    `INSERT INTO "Lead" ("id","name","contact","contactType","status","updatedAt")
     VALUES ($1,$2,'lead@example.com','email','NEW',now())`,
    [id, `Lead ${leadSeq}`],
  );
  return id;
}

async function leadRow(id: string) {
  const { rows } = await owner.query(
    `SELECT "status","claimedById","claimExpiresAt","convertedTenantId"
     FROM "Lead" WHERE "id" = $1`,
    [id],
  );
  return rows[0];
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  const pilotSchema = fs.readFileSync(
    path.join(__dirname, 'platform-p1-schema.sql'),
    'utf8',
  );
  await owner.query(pilotSchema);
  const migration = fs.readFileSync(
    path.join(
      __dirname,
      '../../prisma/migrations/20261217170000_lead_claim_lock/migration.sql',
    ),
    'utf8',
  );
  // Twice: the migration's idempotent guards must make re-apply a no-op.
  await owner.query(migration);
  await owner.query(migration);
  await owner.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON "LeadClaimRequest" TO platform_app`,
  );
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt") VALUES
     ($1,'super@ecomate.bd','x','Super Admin','SUPERADMIN',now()),
     ($2,'a@ecomate.bd','x','Operator A','SUPPORT',now()),
     ($3,'b@ecomate.bd','x','Operator B','BILLING',now())`,
    [SUPER, OP_A, OP_B],
  );
  await owner.query(
    `INSERT INTO "Tenant" ("id","slug","name","ownerEmail","updatedAt")
     VALUES ($1,'claim-store','Claim Store','o@example.com',now())`,
    [TENANT],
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
    applicationName: 'ecomate-platform-golden-lead-claim',
  };
  platformDb = new PlatformDatabaseService({ config });
  service = new LeadsService(
    { isConfigured: () => false, verify: async () => ({ ok: true }) } as any,
    { assert: async () => undefined } as any,
    { isConfigured: () => false } as any,
    new AuditService(platformDb),
    undefined,
    platformDb,
  );
});

afterAll(async () => {
  // Destroy the Drizzle pool BEFORE the embedded server stops, or the
  // pool's idle clients surface 57P01 as an unhandled error.
  await platformDb?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('lead claim lock (D5) — real PostgreSQL', () => {
  it('concurrent claim: exactly one operator wins, loser 409s with holder name', async () => {
    const id = await seedLead();
    const results = await Promise.allSettled([
      service.claim(id, OP_A),
      service.claim(id, OP_B),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const err: any = (lost[0] as PromiseRejectedResult).reason;
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: 'LEAD_CLAIMED' });
    expect(err.getResponse().message).toMatch(/Operator [AB] is working/);
    const row = await leadRow(id);
    expect([OP_A, OP_B]).toContain(row.claimedById);
  });

  it('expired claim is reclaimable; list/detail present expired as unclaimed', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    const detail = await service.detail(id);
    expect(detail.claimedBy).toEqual({ id: OP_A, name: 'Operator A' });
    await owner.query(
      `UPDATE "Lead" SET "claimExpiresAt" = now() - interval '1 second' WHERE "id" = $1`,
      [id],
    );
    const expiredDetail = await service.detail(id);
    expect(expiredDetail.claimedById).toBeNull();
    expect(expiredDetail.claimedBy).toBeNull();
    const reclaimed = await service.claim(id, OP_B);
    expect(reclaimed.isHolder).toBe(true);
    expect((await leadRow(id)).claimedById).toBe(OP_B);
  });

  it('heartbeat is holder-only and extends the window', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await expect(service.claimHeartbeat(id, OP_B)).rejects.toMatchObject({
      status: 409,
    });
    const before = (await leadRow(id)).claimExpiresAt as Date;
    await new Promise((r) => setTimeout(r, 1100));
    const beat = await service.claimHeartbeat(id, OP_A);
    expect(new Date(beat.claimExpiresAt).getTime()).toBeGreaterThan(
      new Date(before).getTime(),
    );
  });

  it('non-holder mutations 409 server-side (status/assign/follow-up/notes)', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await expect(
      service.updateStatus(id, { status: 'CONTACTED' } as any, OP_B),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.assign(id, { assignedToId: OP_B } as any, OP_B),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.updateFollowUp(id, { followUpAt: null } as any, OP_B),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      service.updateNotes(id, { internalNotes: 'sneaky' } as any, OP_B),
    ).rejects.toMatchObject({ status: 409 });
    // Holder mutations still work.
    const updated = await service.updateNotes(
      id,
      { internalNotes: 'holder note' } as any,
      OP_A,
    );
    expect(updated.internalNotes).toBe('holder note');
  });

  it('Notify: request persists, dedupes, holder sees it, release frees the lead', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    const first = await service.requestClaim(id, OP_B);
    const second = await service.requestClaim(id, OP_B);
    expect(second.requestId).toBe(first.requestId);
    const status = await service.claimStatus(id, OP_A);
    expect(status.isHolder).toBe(true);
    expect(status.pendingRequests).toHaveLength(1);
    expect(status.pendingRequests[0].requestedByName).toBe('Operator B');
    const beat = await service.claimHeartbeat(id, OP_A);
    expect(beat.pendingRequests).toHaveLength(1);
    // Requester does not see the holder's request list.
    expect((await service.claimStatus(id, OP_B)).pendingRequests).toEqual(
      [],
    );
    await service.releaseClaim(id, OP_A);
    expect((await service.claimStatus(id, OP_B)).claimedById).toBeNull();
    const claimed = await service.claim(id, OP_B);
    expect(claimed.isHolder).toBe(true);
    expect(claimed.pendingRequests).toEqual([]);
  });

  it('force-open: SUPERADMIN only, audit row in-tx, previous holder loses claim', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await expect(
      service.forceOpenClaim(id, OP_B, 'BILLING'),
    ).rejects.toMatchObject({ status: 403 });
    const opened = await service.forceOpenClaim(id, SUPER, 'SUPERADMIN');
    expect(opened.isHolder).toBe(true);
    const { rows } = await owner.query(
      `SELECT "actorId","before","after" FROM "AuditLog"
       WHERE "action" = 'lead.claim.force_open' AND "entityId" = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe(SUPER);
    expect(rows[0].before).toEqual({ claimedById: OP_A });
    expect(rows[0].after).toEqual({ claimedById: SUPER });
    await expect(service.claimHeartbeat(id, OP_A)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      service.updateStatus(id, { status: 'CONTACTED' } as any, OP_A),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('force-open audit failure rolls the whole force-open back (fail-closed)', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await owner.query(`
      CREATE OR REPLACE FUNCTION fail_force_open_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW."action" = 'lead.claim.force_open' THEN
          RAISE EXCEPTION 'audit boom';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_force_open_audit_trg
        BEFORE INSERT ON "AuditLog"
        FOR EACH ROW EXECUTE FUNCTION fail_force_open_audit();`);
    try {
      await expect(
        service.forceOpenClaim(id, SUPER, 'SUPERADMIN'),
      ).rejects.toThrow();
      expect((await leadRow(id)).claimedById).toBe(OP_A);
    } finally {
      await owner.query(
        `DROP TRIGGER IF EXISTS fail_force_open_audit_trg ON "AuditLog";
         DROP FUNCTION IF EXISTS fail_force_open_audit();`,
      );
    }
  });

  it('terminal status releases the claim', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await service.updateStatus(id, { status: 'LOST' } as any, OP_A);
    const row = await leadRow(id);
    expect(row.status).toBe('LOST');
    expect(row.claimedById).toBeNull();
  });

  it('convert race under claim: holder converts once, other 409s, claim cleared', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    const results = await Promise.allSettled([
      service.convert(id, { tenantId: TENANT } as any, OP_A),
      service.convert(id, { tenantId: TENANT } as any, OP_B),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason.getStatus()).toBe(409);
    const row = await leadRow(id);
    expect(row.status).toBe('WON');
    expect(row.convertedTenantId).toBe(TENANT);
    expect(row.claimedById).toBeNull();
    await expect(
      service.convert(id, { tenantId: TENANT } as any, OP_A),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('convert race after claim expiry: exactly one convert wins', async () => {
    const id = await seedLead();
    await service.claim(id, OP_A);
    await owner.query(
      `UPDATE "Lead" SET "claimExpiresAt" = now() - interval '1 second' WHERE "id" = $1`,
      [id],
    );
    const results = await Promise.allSettled([
      service.convert(id, { tenantId: TENANT } as any, OP_A),
      service.convert(id, { tenantId: TENANT } as any, OP_B),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.filter((r) => r.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason.getStatus()).toBe(409);
    const { rows } = await owner.query(
      `SELECT count(*)::int AS n FROM "AuditLog"
       WHERE "action" = 'lead.converted' AND "entityId" = $1`,
      [id],
    );
    expect(rows[0].n).toBe(1);
  });
});
