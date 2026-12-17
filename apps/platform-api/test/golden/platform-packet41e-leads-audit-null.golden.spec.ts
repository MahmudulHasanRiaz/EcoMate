/**
 * Golden, Packet41 batch E platform residue: leads audit-null facade.
 * Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: Packet40-E leaves were golden-proven but the four
 * Prisma-unaudited claim legs (re-claim/heartbeat/release/
 * request) stayed on Prisma in LeadsService because the facade
 * required an audit descriptor for every write. Packet41-E adds
 * the narrow PLATFORM_AUDIT_NULL_PURPOSES form (explicit null,
 * operator + operationClass 'write' + enumerated 'leads.write'
 * only) and wires those legs under the existing 'leads.writes'
 * closure (flag OFF in production, claim-soak/D6 + flip decision
 * still Boss/coordinator-gated). Holder change still audits
 * in-tx; audit-null legs write NO AuditLog row (parity).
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
  mintOperatorContext,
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
  const id = `lead-41e-${seq}`;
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
     ($1,'a@ecomate.bd','hash-SECRET-41e','Operator A','SUPPORT',now()),
     ($2,'b@ecomate.bd','hash-SECRET-41e','Operator B','BILLING',now()),
     ($3,'s@ecomate.bd','hash-SECRET-41e','Super','SUPERADMIN',now())`,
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
      applicationName: 'ecomate-platform-golden-packet41e',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});


describe('leads.writes claim surface via LeadsService (flag ON in golden only)', () => {
  it('claim audits holder change; re-claim/heartbeat/request/release audit-null parity', async () => {
    const id = await seedLead();
    const svc = service('leads.writes');
    const first = await svc.claim(id, OP_A, ACTOR_A);
    expect(first.isHolder).toBe(true);
    expect(first.holderName).toBe('Operator A');
    let audits = await auditRows(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'lead.claimed', actorType: 'PLATFORM', actorId: OP_A,
      before: { claimedById: null }, after: { claimedById: OP_A },
    });
    const again = await svc.claim(id, OP_A, ACTOR_A);
    expect(again.claimedAt.getTime()).toBe(first.claimedAt.getTime());
    await expect(svc.claim(id, OP_B, ACTOR_B)).rejects.toMatchObject({
      response: { code: 'LEAD_CLAIMED' },
    });
    const beat = await svc.claimHeartbeat(id, OP_A, ACTOR_A);
    expect(beat.claimExpiresAt.getTime()).toBeGreaterThan(Date.now());
    const req1 = await svc.requestClaim(id, OP_B, ACTOR_B);
    const req2 = await svc.requestClaim(id, OP_B, ACTOR_B);
    expect(req2.requestId).toBe(req1.requestId);
    expect(await svc.releaseClaim(id, OP_A, ACTOR_A)).toEqual({ released: true });
    expect(await svc.releaseClaim(id, OP_B, ACTOR_B)).toEqual({ released: false });
    const { rows } = await owner.query(
      `SELECT count(*)::int AS n FROM "LeadClaimRequest" WHERE "leadId"=$1 AND "acknowledgedAt" IS NULL`,
      [id],
    );
    expect(rows[0].n).toBe(0);
    audits = await auditRows(id);
    // Exactly the one holder-change row: no heartbeat/request/release spam.
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('SECRET');
    await expect(svc.claimHeartbeat(id, OP_A, ACTOR_A)).rejects.toMatchObject({
      response: { code: 'LEAD_CLAIMED' },
    });
  });

  it('concurrent claim: exactly one holder, exactly one audit row', async () => {
    const id = await seedLead();
    const svc = service('leads.writes');
    const settled = await Promise.allSettled([
      svc.claim(id, OP_A, ACTOR_A),
      svc.claim(id, OP_B, ACTOR_B),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(await auditRows(id)).toHaveLength(1);
  });

  it('flag ON without actor fails closed; flag OFF claim stays Prisma', async () => {
    const id = await seedLead();
    await expect(
      service('leads.writes').claim(id, OP_A, undefined),
    ).rejects.toThrow('Operator identity is required for this write');
    let prismaTouched = false;
    const prisma = {
      $queryRaw: async () => {
        prismaTouched = true;
        return [{
          claimedById: OP_A, claimedAt: new Date(),
          claimExpiresAt: new Date(Date.now() + 90_000),
          prevClaimedById: OP_A,
        }];
      },
      platformUser: { findUnique: async () => ({ name: 'Operator A' }) },
      leadClaimRequest: { findMany: async () => [] },
    };
    const off = await service('', prisma).claim(id, OP_A, ACTOR_A);
    expect(off.isHolder).toBe(true);
    expect(prismaTouched).toBe(true);
    expect(await auditRows(id)).toHaveLength(0);
  });
});

describe('audit-null facade negatives on real PG', () => {
  it('audit:null outside allowlist throws pre-tx; resolver-null rolls back', async () => {
    const id = await seedLead();
    const ctx = mintOperatorContext({
      operatorId: SUPER, role: 'SUPERADMIN', purpose: 'tenants.write',
    });
    await expect(
      db.withPlatform(ctx, async () => undefined, { audit: null }),
    ).rejects.toThrow(/audit: null is allowed only/);
    await expect(
      db.withPlatform(
        ctx,
        async (tx: any) => {
          await tx.query(`UPDATE "Lead" SET "status"='CONTACTED' WHERE "id"=$1`, [id]);
        },
        { audit: () => null },
      ),
    ).rejects.toThrow(/audit: null is allowed only/);
    const { rows } = await owner.query(
      `SELECT "status" FROM "Lead" WHERE "id"=$1`, [id],
    );
    expect(rows[0].status).toBe('NEW');
  });
});
