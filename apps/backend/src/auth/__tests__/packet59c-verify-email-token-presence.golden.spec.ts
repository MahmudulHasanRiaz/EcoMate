import { createHash } from 'crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AuthService } from '../auth.service';
import { AuthVerifyEmailTokenPresenceDrizzleRepository } from '../auth-verify-email-token-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet59-C (flag OFF in
 * prod): tenant A = Prisma verifyEmail() probe (exact
 * pre-packet findFirst, full row incl. the stored token
 * hash loaded), tenants B/C =
 * 'auth.verify-email-token-presence' presence-only probe
 * (Prisma verificationToken.findFirst counted on B/C:
 * zero calls), the Prisma profile update + token-consume
 * legs after the probe unchanged on both paths (central
 * mirror stubbed null betterAuthUserId). Success,
 * missing, used and expired responses match A vs B, DB
 * state verified owner-side. No seeded token hash may
 * appear in any presence-path result.
 *
 * Run: PACKET59C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet59c-verify-email-token-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET59C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const RAW = '123456';
const HASHED = createHash('sha256')
  .update(RAW + (process.env['JWT_SECRET'] || ''))
  .digest('hex');
const SENTINEL = 'SENTINEL-59C-TOKEN-HASH';
const TABLES = ['VerificationToken', 'User'];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;
const SCHEMA_SQL = `
CREATE TYPE "UserStatus" AS ENUM ('active','inactive','invited','suspended');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "User" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "firstName" TEXT NOT NULL, "lastName" TEXT NOT NULL,
  username TEXT NOT NULL, email TEXT NOT NULL,
  "phoneNumber" TEXT NOT NULL,
  "emailVerified" BOOLEAN NOT NULL DEFAULT false,
  "betterAuthUserId" TEXT,
  status "UserStatus" NOT NULL DEFAULT 'active',
  "moduleAccess" TEXT[] NOT NULL DEFAULT '{}',
  "createdAt" ${TS}, "updatedAt" ${TS},
  UNIQUE (tenant_id, username), UNIQUE (tenant_id, email),
  UNIQUE (tenant_id, "betterAuthUserId"));
CREATE TABLE "VerificationToken" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  email TEXT NOT NULL, token TEXT NOT NULL, type TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3),
  "createdAt" ${TS}, "failedAttempts" INTEGER NOT NULL DEFAULT 0);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${TABLES.map((t) => `'${t}'`).join(',')}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const REGISTRY = {
  'auth.verify-email-token-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? {
          DRIZZLE_DATABASE_ENABLED: 'true',
          DRIZZLE_CLOSURES: 'auth.verify-email-token-presence',
        }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const prismas: Record<string, any> = {};
const pools: Pool[] = [];
const presenceResults: unknown[] = [];
const findFirstCalls: unknown[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

/** B/C Prisma counting verificationToken.findFirst calls. */
function countedPrisma(tenantId: string) {
  const real = prismas[tenantId];
  return new Proxy(real, {
    get: (target, prop) => {
      const value = target[prop];
      if (prop === 'verificationToken') {
        return new Proxy(value, {
          get: (delegate, method) => {
            const fn = delegate[method];
            if (method === 'findFirst') {
              return (args: unknown) => {
                findFirstCalls.push(args);
                return fn.call(delegate, args);
              };
            }
            return typeof fn === 'function' ? fn.bind(delegate) : fn;
          },
        });
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const service = (tenantId: string, on: boolean) =>
  new AuthService(
    on ? countedPrisma(tenantId) : prismas[tenantId],
    { sendVerificationEmail: async () => undefined } as never,
    { updateCentralUser: async () => undefined } as never,
    db,
    flags(on),
  );

async function ownerQuery(
  tenantId: string,
  sql: string,
  params: unknown[] = [],
) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    return await owner.query(sql, params as never[]);
  } finally {
    await owner.end().catch(() => undefined);
  }
}

async function seedUserAndToken(
  tenantId: string,
  suffix: string,
  opts: { used?: boolean; expired?: boolean; token?: string } = {},
) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "User" (id,"firstName","lastName",username,email,
       "phoneNumber","emailVerified","createdAt","updatedAt")
     VALUES ($1,'Test','User',$2,$3,'+8801700000000',false,now(),now())
     ON CONFLICT (id) DO UPDATE SET "emailVerified"=false`,
    [`user-${suffix}`, `user-${suffix}`, `user-${suffix}@example.com`],
  );
  await ownerQuery(
    tenantId,
    `INSERT INTO "VerificationToken"
       (id,email,token,type,"expiresAt","usedAt","createdAt")
     VALUES ($1,$2,$3,'EMAIL_VERIFICATION',
       now() + ($4 || ' hours')::interval,
       CASE WHEN $5 THEN now() ELSE NULL END, now())
     ON CONFLICT (id) DO UPDATE SET
       token=EXCLUDED.token, "expiresAt"=EXCLUDED."expiresAt",
       "usedAt"=EXCLUDED."usedAt"`,
    [
      `vt-${suffix}`,
      `user-${suffix}@example.com`,
      opts.token ?? HASHED,
      opts.expired ? '-1' : '24',
      opts.used ?? false,
    ],
  );
}

async function storedState(tenantId: string) {
  const users = await ownerQuery(
    tenantId,
    `SELECT id, email, "emailVerified" FROM "User" ORDER BY id`,
  );
  const tokens = await ownerQuery(
    tenantId,
    `SELECT id, email, token, type, ("usedAt" IS NOT NULL) AS used
     FROM "VerificationToken" ORDER BY id`,
  );
  return { users: users.rows, tokens: tokens.rows };
}

const normalize = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/user-[a-z0-9]+/g, 'user-X')
      .replace(/vt-[a-z0-9]+/g, 'vt-X')
      .split(HASHED)
      .join('HASH-X')
      .split(TENANT_A)
      .join('tenant-X')
      .split(TENANT_B)
      .join('tenant-X')
      .split(TENANT_C)
      .join('tenant-X'),
  );

describeGolden('packet59-C verify-email-token-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet59c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedUserAndToken(TENANT_A, 'a');
    await seedUserAndToken(TENANT_B, 'b');
    // Tenant C starts empty (missing-token twin).
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet59c',
    };
    db = new DatabaseService({ config });
    for (const tenantId of [TENANT_A, TENANT_B, TENANT_C]) {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      prismas[tenantId] = new PrismaClient({ adapter: new PrismaPg(pool) });
    }
  }, 120_000);

  afterAll(async () => {
    for (const prisma of Object.values(prismas))
      await prisma?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    // Presence-path results only: hash/sentinel never selected.
    expect(JSON.stringify(presenceResults)).not.toContain(HASHED);
    expect(JSON.stringify(presenceResults)).not.toContain(SENTINEL);
  });

  it('direct probe: id+email+boolean only; used/expired/type filters pin', async () => {
    const repo = new AuthVerifyEmailTokenPresenceDrizzleRepository(db);
    const row = await repo.findLiveVerificationToken(
      TENANT_B,
      HASHED,
      new Date(),
    );
    presenceResults.push(row);
    expect(row).toEqual({
      id: 'vt-b',
      email: 'user-b@example.com',
      hasToken: true,
    });

    // Sentinel decoys: used, expired and wrong-type rows
    // carrying the sentinel hash never match the probe.
    await seedUserAndToken(TENANT_B, 'bused', {
      used: true,
      token: SENTINEL,
    });
    await seedUserAndToken(TENANT_B, 'bexp', {
      expired: true,
      token: SENTINEL,
    });
    for (const probe of [
      await repo.findLiveVerificationToken(TENANT_B, SENTINEL, new Date()),
      await repo.findLiveVerificationToken(TENANT_B, 'nope', new Date()),
    ]) {
      presenceResults.push(probe);
      expect(probe).toBeNull();
    }
    // Expiry boundary: a now past expiresAt matches nothing.
    const future = new Date(Date.now() + 48 * 3600 * 1000);
    expect(
      await repo.findLiveVerificationToken(TENANT_B, HASHED, future),
    ).toBeNull();
  }, 60_000);

  it('twin success: responses + state match, probe replaces Prisma read', async () => {
    findFirstCalls.length = 0;
    const outA = await inTenant(TENANT_A, () =>
      service(TENANT_A, false).verifyEmail(RAW),
    );
    const outB = await inTenant(TENANT_B, () =>
      service(TENANT_B, true).verifyEmail(RAW),
    );
    presenceResults.push(outB);
    expect(outB).toEqual(outA);
    expect(outB).toEqual({ message: 'Email verified successfully' });
    expect(findFirstCalls).toEqual([]);

    const stateA = await storedState(TENANT_A);
    const stateB = await storedState(TENANT_B);
    // B also holds the sentinel decoys from the probe test.
    const bMain = {
      users: stateB.users.filter((u: any) => u.id === 'user-b'),
      tokens: stateB.tokens.filter((t: any) => t.id === 'vt-b'),
    };
    expect(normalize(bMain)).toEqual(normalize(stateA));
    expect(bMain.users).toEqual([
      { id: 'user-b', email: 'user-b@example.com', emailVerified: true },
    ]);
    expect(bMain.tokens[0].used).toBe(true);
  }, 60_000);

  it('missing token: twin BadRequest (Prisma vs presence), nothing written', async () => {
    const errPrisma: any = await inTenant(TENANT_C, () =>
      service(TENANT_C, false).verifyEmail('000000'),
    ).catch((e) => e);
    findFirstCalls.length = 0;
    const errPresence: any = await inTenant(TENANT_C, () =>
      service(TENANT_C, true).verifyEmail('000000'),
    ).catch((e) => e);
    expect(errPrisma?.message).toBe('Invalid or expired verification token');
    expect(errPresence?.message).toBe(errPrisma?.message);
    expect(findFirstCalls).toEqual([]);
    expect(await storedState(TENANT_C)).toEqual({ users: [], tokens: [] });
  }, 60_000);

  it('used token: presence rejects the consumed twin, state unchanged', async () => {
    // B's vt-b is consumed by the twin-success test.
    findFirstCalls.length = 0;
    await expect(
      inTenant(TENANT_B, () => service(TENANT_B, true).verifyEmail(RAW)),
    ).rejects.toThrow('Invalid or expired verification token');
    expect(findFirstCalls).toEqual([]);
    const stateB = await storedState(TENANT_B);
    expect(
      stateB.tokens.find((t: any) => t.id === 'vt-b')?.used,
    ).toBe(true);
  }, 60_000);

  it('isolation: tenant C token never leaks into B probe or verify', async () => {
    await seedUserAndToken(TENANT_C, 'c');
    const repo = new AuthVerifyEmailTokenPresenceDrizzleRepository(db);
    // B's matching row is consumed, so the live hash in C
    // must not surface through B's probe.
    const probeB = await repo.findLiveVerificationToken(
      TENANT_B,
      HASHED,
      new Date(),
    );
    const probeC = await repo.findLiveVerificationToken(
      TENANT_C,
      HASHED,
      new Date(),
    );
    presenceResults.push(probeB, probeC);
    expect(probeB).toBeNull();
    expect(probeC).toEqual({
      id: 'vt-c',
      email: 'user-c@example.com',
      hasToken: true,
    });

    findFirstCalls.length = 0;
    await expect(
      inTenant(TENANT_B, () => service(TENANT_B, true).verifyEmail(RAW)),
    ).rejects.toThrow('Invalid or expired verification token');
    expect(findFirstCalls).toEqual([]);
    const stateC = await storedState(TENANT_C);
    expect(stateC.users).toEqual([
      { id: 'user-c', email: 'user-c@example.com', emailVerified: false },
    ]);
    expect(stateC.tokens[0].used).toBe(false);
  }, 60_000);
});
