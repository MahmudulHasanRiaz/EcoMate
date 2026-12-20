/**
 * Golden, Packet39 batch F platform residue.
 * Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope:
 * 1. Leads claim fields in leads.drizzle.ts reads (flag OFF in
 *    production): claim scalars + claimedBy {id,name} in list/
 *    detail, scalars-only in export, and LeadsService dual-path
 *    expired-claim masking parity with the Prisma branch
 *    (presentLead on list + detail). Before this batch a
 *    leads.reads flip would have dropped the holder entirely.
 * 2. Billing caller-tx remaining census: every standalone
 *    InvoiceService.createInvoice now threads a dual-path
 *    identity (billing-mode deposit invoice was the last one);
 *    all remaining recordRedemption / applyPaidDeposit /
 *    applyDiscount / createInvoice sites are Prisma caller-tx
 *    legs whose SQL leaves exist for converted callers
 *    (Packet32-D/37-E) — pinned by source scan so a new
 *    identity-less standalone leg fails here.
 * 3. 55P04 prep verify on real PG: the enum-only prep migration
 *    (20261214115900) + applied DML migration (20261214120000)
 *    succeed from-empty as separate transactions and on an
 *    existing DB where the value already exists; the applied
 *    file ALONE in one transaction reproduces 55P04 exactly.
 *    Staging-clone migrate-deploy proof remains coordinator/
 *    Boss-gated (no live DDL here).
 *
 * Existing closures only (leads.reads, billing.money), OFF in
 * production, fail-to-Prisma. No new closure/purpose/env.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
// Mirror node_modules may lack nodemailer (platform-mail import via
// LeadsService); mail is untouched by every path under test here.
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
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP_A = '22222222-2222-4222-8222-222222222222';
const OP_B = '33333333-3333-4333-8333-333333333333';
const ACTOR = { id: OP_A, role: 'SUPPORT' };

let golden: GoldenDb;
let owner: Client;
let db: PlatformDatabaseService;

function flagsOn() {
  return new ClosureFlagsService({
    env: {
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES: 'leads.reads',
    } as NodeJS.ProcessEnv,
    auditLog: () => undefined,
    warnLog: () => undefined,
  });
}
function flagsOff() {
  return new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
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
function leadsService(flags: any, prisma: any = prismaForbidden()) {
  return new LeadsService(
    prisma,
    { isConfigured: () => false, verify: async () => ({ ok: true }) } as any,
    { assert: async () => undefined } as any,
    { isConfigured: () => false } as any,
    { record: async () => undefined } as any,
    undefined,
    db as any,
    flags,
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  const schemaSql = fs.readFileSync(
    path.join(__dirname, 'platform-p1-schema.sql'),
    'utf8',
  );
  await owner.query(schemaSql);
  await owner.query(
    `INSERT INTO "PlatformUser" ("id","email","passwordHash","name","role","updatedAt") VALUES
     ($1,'a@ecomate.bd','hash-SECRET-39f','Operator A','SUPPORT',now()),
     ($2,'b@ecomate.bd','hash-SECRET-39f','Operator B','BILLING',now())`,
    [OP_A, OP_B],
  );
  // Live claim (expires +90s), expired claim, unclaimed.
  await owner.query(
    `INSERT INTO "Lead" ("id","name","contact","contactType","status",
       "claimedById","claimedAt","claimExpiresAt","createdAt","updatedAt") VALUES
     ('lead-live','Live Claim','live@example.com','email','NEW',
       $1, now() - interval '10 seconds', now() + interval '80 seconds',
       now() - interval '3 minutes', now()),
     ('lead-expired','Expired Claim','exp@example.com','email','NEW',
       $2, now() - interval '10 minutes', now() - interval '1 second',
       now() - interval '2 minutes', now()),
     ('lead-free','Free Lead','free@example.com','email','NEW',
       NULL, NULL, NULL, now() - interval '1 minute', now())`,
    [OP_A, OP_B],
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
      applicationName: 'ecomate-platform-golden-packet39f',
    },
  } as never);
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('leads claim fields in Drizzle reads (leads.reads)', () => {
  it('list: live holder id+name only, expired masked, free null', async () => {
    const service = leadsService(flagsOn());
    const { data, meta } = await service.list({ page: 1, limit: 20 }, ACTOR);
    expect(meta.total).toBe(3);
    const byId = Object.fromEntries(data.map((l: any) => [l.id, l]));
    expect(byId['lead-live'].claimedById).toBe(OP_A);
    expect(byId['lead-live'].claimedBy).toEqual({
      id: OP_A,
      name: 'Operator A',
    });
    expect(byId['lead-live'].claimedAt).toBeInstanceOf(Date);
    expect(byId['lead-live'].claimExpiresAt.getTime()).toBeGreaterThan(
      Date.now(),
    );
    // Expired: presentLead masking parity with Prisma branch.
    expect(byId['lead-expired'].claimedById).toBeNull();
    expect(byId['lead-expired'].claimedBy).toBeNull();
    expect(byId['lead-expired'].claimedAt).toBeNull();
    expect(byId['lead-expired'].claimExpiresAt).toBeNull();
    expect(byId['lead-free'].claimedBy).toBeNull();
    expect(JSON.stringify(data)).not.toContain('SECRET');
    expect(JSON.stringify(data)).not.toContain('a@ecomate.bd');
  });

  it('detail: live kept, expired masked (dual-path parity)', async () => {
    const service = leadsService(flagsOn());
    const live: any = await service.detail('lead-live', ACTOR);
    expect(live.claimedBy).toEqual({ id: OP_A, name: 'Operator A' });
    const expired: any = await service.detail('lead-expired', ACTOR);
    expect(expired.claimedById).toBeNull();
    expect(expired.claimedBy).toBeNull();
    expect(expired.claimExpiresAt).toBeNull();
    // DB row itself is untouched by masking (stale holder kept).
    const row = await owner.query(
      'SELECT "claimedById" FROM "Lead" WHERE id=$1',
      ['lead-expired'],
    );
    expect(row.rows[0].claimedById).toBe(OP_B);
  });

  it('export: claim scalars present, no claimedBy join shape', async () => {
    const service = leadsService(flagsOn());
    const { rows, truncated, audited } = await service.exportRows(
      {},
      { id: OP_B, role: 'BILLING' },
    );
    expect(truncated).toBe(false);
    expect(audited).toBe(true);
    const live = rows.find((r: any) => r.id === 'lead-live') as any;
    expect(live.claimedById).toBe(OP_A);
    expect(live.claimExpiresAt).toBeInstanceOf(Date);
    expect(live).not.toHaveProperty('claimedBy');
  });

  it('flag OFF: Prisma fallback untouched (sentinel rows pass through)', async () => {
    const sentinel = [{ id: 'prisma-row', claimedById: OP_B }];
    const prisma = {
      $transaction: async (ops: any) => Promise.all(ops),
      lead: {
        findMany: async () => sentinel,
        count: async () => 1,
      },
    };
    const service = leadsService(flagsOff(), prisma);
    const { data } = await service.list({ page: 1, limit: 20 }, ACTOR);
    // Prisma branch masking: no claimExpiresAt = inactive claim.
    expect(data).toEqual([
      {
        id: 'prisma-row',
        claimedById: null,
        claimedBy: null,
        claimedAt: null,
        claimExpiresAt: null,
      },
    ]);
  });
});

describe('billing caller-tx remaining census (source pin)', () => {
  const srcRoot = path.join(__dirname, '../../src');
  function calls(name: string): Array<{ file: string; text: string }> {
    const out: Array<{ file: string; text: string }> = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts')) {
          const t = fs.readFileSync(full, 'utf8');
          const re = new RegExp(`\\.${name}\\(`, 'g');
          let m: RegExpExecArray | null;
          while ((m = re.exec(t))) {
            let i = m.index + m[0].length - 1;
            let d = 0;
            let j = i;
            for (; j < t.length; j++) {
              if (t[j] === '(') d++;
              else if (t[j] === ')' && --d === 0) break;
            }
            out.push({
              file: path.relative(srcRoot, full),
              text: t.slice(m.index, j + 1),
            });
          }
        }
      }
    };
    walk(srcRoot);
    return out;
  }
  const isTxBound = (text: string) =>
    /(^|[,\s(])tx(\s+as\s+\w+)?\s*[,)]/.test(text) ||
    text.includes('(tx,') ||
    text.includes('(tx as');
  const hasIdentity = (text: string) =>
    text.includes('{ actor }') || text.includes('systemJob:');

  it('every standalone createInvoice threads identity; rest caller-tx', () => {
    // billing.controller -> BillingService.createInvoice(dto,id,user)
    // is the operator whole-op (SQL form createInvoiceRow), not an
    // InvoiceService primitive leg.
    const all = calls('createInvoice').filter(
      (c) => c.file !== 'billing/billing.controller.ts',
    );
    const standalone = all.filter((c) => !isTxBound(c.text));
    const txBound = all.filter((c) => isTxBound(c.text));
    // 6 standalone (billing-mode, email, jobs, add-ons, purchases,
    // sms) all identity-threaded; 5 Prisma caller-tx (billing
    // operator tx, ceiling, provisioning, tenants x2).
    expect(standalone.map((c) => c.file).sort()).toEqual([
      'billing/billing-mode.service.ts',
      'email-balance/email-balance.service.ts',
      'jobs/billing-jobs.service.ts',
      'pricing/add-ons.service.ts',
      'pricing/purchases.service.ts',
      'sms-balance/sms-balance.service.ts',
    ]);
    for (const c of standalone) expect(hasIdentity(c.text)).toBe(true);
    expect(txBound).toHaveLength(5);
  });

  it('recordRedemption/applyPaidDeposit/applyDiscount: caller-tx + standalone whole-ops', () => {
    // SQL leaves exist (recordRedemptionRow / applyPaidDepositRow /
    // applyDiscountRow, Packet32-D); Prisma legs only inside a
    // caller-owned Prisma tx — never split across pools.
    // Packet44-E/45-E promoted the jobs standalone legs to
    // tx=null whole-ops with threaded identity (one each); the
    // ptx legs are the services' own Prisma-fallback recursion.
    const txBound = (text: string) =>
      isTxBound(text) || text.includes('(ptx,');
    const standalone = (name: string) =>
      calls(name).filter((c) => !txBound(c.text));
    expect(calls('recordRedemption')).toHaveLength(5);
    expect(calls('applyPaidDeposit')).toHaveLength(5);
    expect(calls('applyDiscount')).toHaveLength(1);
    expect(standalone('applyDiscount')).toHaveLength(0);
    for (const name of ['recordRedemption', 'applyPaidDeposit']) {
      const legs = standalone(name);
      expect(legs).toHaveLength(1);
      expect(legs[0].file).toBe('jobs/billing-jobs.service.ts');
      expect(hasIdentity(legs[0].text)).toBe(true);
    }
  });
});

describe('55P04 prep verify (real PG, separate transactions)', () => {
  const migrations = path.join(__dirname, '../../prisma/migrations');
  const prep = fs.readFileSync(
    path.join(migrations, '20261214115900_payment_pending_enum_values/migration.sql'),
    'utf8',
  );
  const applied = fs.readFileSync(
    path.join(migrations, '20261214120000_payment_pending_status/migration.sql'),
    'utf8',
  );

  async function scenario(schema: string, preAddValue: boolean) {
    await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await owner.query(`CREATE SCHEMA ${schema}`);
    const c = new Client({ connectionString: golden.ownerUrl });
    await c.connect();
    try {
      await c.query(`SET search_path TO ${schema}`);
      await c.query(`
        CREATE TYPE "TenantStatus" AS ENUM ('TRIAL','ACTIVE','PAST_DUE');
        CREATE TYPE "SubscriptionStatus" AS ENUM ('ACTIVE','PAST_DUE');
        CREATE TYPE "InvoiceStatus" AS ENUM ('OPEN','PAID');
        CREATE TYPE "InvoiceKind" AS ENUM ('SUBSCRIPTION','ONE_TIME','TOPUP');
        CREATE TABLE "Tenant" (id TEXT PRIMARY KEY,
          status "TenantStatus" NOT NULL, "graceEndsAt" TIMESTAMP(3));
        CREATE TABLE "Subscription" (id TEXT PRIMARY KEY, "tenantId" TEXT,
          status "SubscriptionStatus" NOT NULL);
        CREATE TABLE "Invoice" (id TEXT PRIMARY KEY, "tenantId" TEXT,
          status "InvoiceStatus", kind "InvoiceKind");
        INSERT INTO "Tenant" VALUES ('t1','PAST_DUE',NULL),('t2','PAST_DUE',now());
        INSERT INTO "Subscription" VALUES ('s1','t1','PAST_DUE'),('s2','t2','PAST_DUE');
      `);
      if (preAddValue) {
        // Existing DB: value committed in an earlier transaction.
        await c.query(
          `ALTER TYPE "TenantStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING'`,
        );
        await c.query(
          `ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'PAYMENT_PENDING'`,
        );
      }
      return c;
    } catch (e) {
      await c.end().catch(() => undefined);
      throw e;
    }
  }

  it('applied file ALONE in one transaction reproduces 55P04', async () => {
    const c = await scenario('p39f_55p04_alone', false);
    try {
      // Multi-statement simple query = one implicit transaction,
      // exactly how migrate deploy applies a migration file.
      await expect(c.query(applied)).rejects.toMatchObject({
        code: '55P04',
      });
    } finally {
      await c.end().catch(() => undefined);
    }
  });

  it('prep then applied (separate txs) succeeds from-empty, rows move', async () => {
    const c = await scenario('p39f_55p04_prep', false);
    try {
      await c.query(prep);
      await c.query(applied);
      const t = await c.query('SELECT id,status::text AS s FROM "Tenant" ORDER BY id');
      const s = await c.query(
        'SELECT id,status::text AS s FROM "Subscription" ORDER BY id',
      );
      // t1/s1: unpaid initial buyer -> PAYMENT_PENDING.
      // t2/s2: grace window set (renewal PAST_DUE) -> untouched.
      expect(t.rows).toEqual([
        { id: 't1', s: 'PAYMENT_PENDING' },
        { id: 't2', s: 'PAST_DUE' },
      ]);
      expect(s.rows).toEqual([
        { id: 's1', s: 'PAYMENT_PENDING' },
        { id: 's2', s: 'PAST_DUE' },
      ]);
      // Re-apply prep on existing value: IF NOT EXISTS no-op.
      await c.query(prep);
    } finally {
      await c.end().catch(() => undefined);
    }
  });

  it('existing DB (value pre-committed): prep+applied are safe', async () => {
    const c = await scenario('p39f_55p04_existing', true);
    try {
      await c.query(prep);
      await c.query(applied);
      const t = await c.query(
        `SELECT count(*)::text AS n FROM "Tenant" WHERE status='PAYMENT_PENDING'`,
      );
      expect(t.rows[0].n).toBe('1');
    } finally {
      await c.end().catch(() => undefined);
    }
  });

  it('all platform ADD VALUE migrations classified, none unprepped', () => {
    const names = fs
      .readdirSync(migrations)
      .filter((n) => fs.existsSync(path.join(migrations, n, 'migration.sql')))
      .sort();
    const withAddValue = names.filter((n) =>
      /ALTER TYPE[^;]*ADD VALUE/.test(
        fs.readFileSync(path.join(migrations, n, 'migration.sql'), 'utf8'),
      ),
    );
    expect(withAddValue).toEqual([
      '20261118085100_lead_status_values',
      '20261211210000_pricing_flexibility',
      '20261214115900_payment_pending_enum_values',
      '20261214120000_payment_pending_status',
    ]);
    for (const n of withAddValue) {
      const sql = fs
        .readFileSync(path.join(migrations, n, 'migration.sql'), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n');
      const values = [...sql.matchAll(/ADD VALUE(?: IF NOT EXISTS)? '(\w+)'/g)].map(
        (m) => m[1],
      );
      const dmlUsingValue = values.some((v) =>
        new RegExp(`(UPDATE|INSERT)[\\s\\S]*'${v}'`).test(sql),
      );
      if (n === '20261214120000_payment_pending_status') {
        // The one DML file: safe ONLY because the enum-only prep
        // sorts immediately before it (asserted in Packet37-E too).
        expect(dmlUsingValue).toBe(true);
        expect(names.indexOf('20261214115900_payment_pending_enum_values')).toBe(
          names.indexOf(n) - 1,
        );
      } else {
        // lead_status: enum-only. pricing_flexibility: ADD VALUE +
        // ADD COLUMN, no DML using ONE_TIME. prep: enum-only.
        expect(dmlUsingValue).toBe(false);
      }
    }
  });
});
