import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { GatewayConfigController } from '../gateway-config.controller';
import { GatewayBankGatewayPresenceDrizzleRepository } from '../gateway-bank-gateway-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet57-C (flag OFF in
 * prod): tenant A = Prisma requireBankGateway probe
 * (exact pre-packet findFirst, full row incl. the stored
 * credentials JSON secret loaded), tenants B/C =
 * 'gateways.bank-gateway-presence' presence-only probe
 * (Prisma paymentGateway delegate booby-trapped on B),
 * the Prisma bankAccount legs after the probe unchanged
 * on both paths. List/create/update/delete responses
 * match A vs B (ids normalised), missing-gateway and
 * denied errors match exactly, DB state verified
 * owner-side (stored credentials untouched). No seeded
 * sentinel may appear in any presence-path result or log.
 *
 * Run: PACKET57C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet57c-bank-gateway-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET57C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-57C-SECRET';
const TABLES = ['PaymentGateway', 'BankAccount'];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const SCHEMA_SQL = `
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "BankAccountType" AS ENUM ('SAVINGS','CURRENT','OTHERS');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "PaymentGateway" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" TEXT NOT NULL DEFAULT 'personal', "phoneNumber" TEXT,
  "accountId" TEXT, "credentials" JSONB DEFAULT '{}',
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true,
  "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT, ${STAMPS},
  CONSTRAINT "PaymentGateway_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentGateway_tenant_id_code_key"
  ON "PaymentGateway"("tenant_id","code");
CREATE TABLE "BankAccount" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "gatewayId" TEXT NOT NULL,
  "bankName" TEXT NOT NULL, "accountHolderName" TEXT NOT NULL,
  "accountNumber" TEXT NOT NULL, "branchName" TEXT NOT NULL,
  "routingNumber" TEXT NOT NULL,
  "accountType" "BankAccountType" NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "BankAccount_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BankAccount_gatewayId_fkey" FOREIGN KEY ("gatewayId")
    REFERENCES "PaymentGateway"("id") ON DELETE CASCADE
);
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
  // Precedence keys checked before the probe on bank routes.
  'gateways.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'gateways.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'gateways.bank-gateway-presence': {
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
          DRIZZLE_CLOSURES: 'gateways.bank-gateway-presence',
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
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

/** B/C Prisma with the gateway delegate booby-trapped. */
function trappedPrisma(tenantId: string) {
  const real = prismas[tenantId];
  return new Proxy(real, {
    get: (target, prop) => {
      if (prop === 'paymentGateway') {
        throw new Error('Prisma gateway read must not run on probe path');
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const controller = (
  tenantId: string,
  on: boolean,
  canUse: (feature: string) => boolean = () => true,
) =>
  new GatewayConfigController(
    on ? trappedPrisma(tenantId) : prismas[tenantId],
    { canUse } as never,
    db,
    flags(on),
    undefined,
  );
const controllerA = () => controller(TENANT_A, false);
const controllerB = () => controller(TENANT_B, true);
const controllerC = () => controller(TENANT_C, true);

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

async function seedBankGateway(tenantId: string, suffix: string) {
  await ownerQuery(
    tenantId,
    `INSERT INTO "PaymentGateway"
       (id,code,name,type,"paymentOptionType",enabled,mode,credentials,
        "sortOrder","createdAt","updatedAt")
     VALUES ($1,'bank','Bank (Manual)','manual','FULL_PAYMENT',false,
             'personal',$2::jsonb,8,$3,$3)
     ON CONFLICT (id) DO UPDATE SET credentials=EXCLUDED.credentials`,
    [
      `gw-${suffix}`,
      JSON.stringify({ apiKey: `${SENTINEL}-${suffix.toUpperCase()}` }),
      W,
    ],
  );
  await ownerQuery(
    tenantId,
    `INSERT INTO "BankAccount"
       (id,"gatewayId","bankName","accountHolderName","accountNumber",
        "branchName","routingNumber","accountType","isActive","sortOrder",
        "createdAt","updatedAt")
     VALUES ($1,$2,'Dutch-Bangla Bank','EcoMate Ltd','1234567890',
             'Motijheel','090123456','SAVINGS',true,0,$3,$3)
     ON CONFLICT (id) DO NOTHING`,
    [`ba-${suffix}`, `gw-${suffix}`, W],
  );
}

async function storedState(tenantId: string) {
  const gw = await ownerQuery(
    tenantId,
    `SELECT id, credentials->>'apiKey' AS key FROM "PaymentGateway"
     WHERE code='bank'`,
  );
  const accounts = await ownerQuery(
    tenantId,
    `SELECT id, "gatewayId", "bankName", "accountNumber"
     FROM "BankAccount" ORDER BY "sortOrder", id`,
  );
  return { gw: gw.rows, accounts: accounts.rows };
}

const normalize = (value: unknown, suffix: string) =>
  JSON.parse(
    JSON.stringify(value)
      .split(`gw-${suffix}`)
      .join('gw-X')
      .split(`ba-${suffix}`)
      .join('ba-X'),
  );

describeGolden('packet57-C bank-gateway-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet57c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seedBankGateway(TENANT_A, 'a');
    await seedBankGateway(TENANT_B, 'b');
    // Tenant C starts with NO bank gateway (missing-gateway twin).
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet57c',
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
    // Presence-path results only: sentinel never selected.
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  });

  it('direct probe: boolean only; credential shapes pin presence', async () => {
    const repo = new GatewayBankGatewayPresenceDrizzleRepository(db);
    const row = await repo.findBankGatewayExistence(TENANT_B);
    drizzleResults.push(row);
    expect(row).toEqual({ id: 'gw-b', code: 'bank', hasCredentials: true });

    const shapes: Array<[string, boolean]> = [
      [`'{}'::jsonb`, false],
      [`'{"apiKey":"  "}'::jsonb`, false],
      [`'{"apiKey":null}'::jsonb`, false],
      [`'null'::jsonb`, false],
      [`NULL`, false],
      [`'{"retries":3}'::jsonb`, true],
    ];
    for (const [literal, expected] of shapes) {
      await ownerQuery(
        TENANT_B,
        `UPDATE "PaymentGateway" SET credentials=${literal} WHERE code='bank'`,
      );
      const probe = await repo.findBankGatewayExistence(TENANT_B);
      drizzleResults.push(probe);
      expect(probe?.hasCredentials).toBe(expected);
    }
    await seedBankGateway(TENANT_B, 'b');
    expect((await storedState(TENANT_B)).gw).toEqual([
      { id: 'gw-b', key: `${SENTINEL}-B` },
    ]);
  }, 60_000);

  it('twin list/create/update/delete: responses + state match, credentials untouched', async () => {
    const listA = await inTenant(TENANT_A, () =>
      controllerA().findAllBankAccounts(),
    );
    const listB = await inTenant(TENANT_B, () =>
      controllerB().findAllBankAccounts(),
    );
    drizzleResults.push(listB);
    expect(normalize(listB, 'b')).toEqual(normalize(listA, 'a'));
    expect(listB).toHaveLength(1);

    const dto = {
      bankName: 'BRAC Bank',
      accountHolderName: 'EcoMate Ltd',
      accountNumber: '9876543210',
      branchName: 'Gulshan',
      routingNumber: '060123456',
      accountType: 'CURRENT',
      sortOrder: 1,
    } as never;
    const createdA: any = await inTenant(TENANT_A, () =>
      controllerA().createBankAccount(dto),
    );
    const createdB: any = await inTenant(TENANT_B, () =>
      controllerB().createBankAccount(dto),
    );
    drizzleResults.push(createdB);
    // Prisma-generated ids differ; every other field twins.
    const { id: _idA, ...restA } = createdA;
    const { id: _idB, ...restB } = createdB;
    expect(restB).toEqual(restA);

    const updatedA: any = await inTenant(TENANT_A, () =>
      controllerA().updateBankAccount(createdA.id, {
        bankName: 'BRAC Bank Ltd',
      } as never),
    );
    const updatedB: any = await inTenant(TENANT_B, () =>
      controllerB().updateBankAccount(createdB.id, {
        bankName: 'BRAC Bank Ltd',
      } as never),
    );
    drizzleResults.push(updatedB);
    expect({ ...updatedB, id: 'x' }).toEqual({ ...updatedA, id: 'x' });

    const deletedA = await inTenant(TENANT_A, () =>
      controllerA().deleteBankAccount(createdA.id),
    );
    const deletedB = await inTenant(TENANT_B, () =>
      controllerB().deleteBankAccount(createdB.id),
    );
    drizzleResults.push(deletedB);
    expect(deletedB).toEqual(deletedA);

    const stateA = await storedState(TENANT_A);
    const stateB = await storedState(TENANT_B);
    expect(stateA.gw).toEqual([{ id: 'gw-a', key: `${SENTINEL}-A` }]);
    expect(stateB.gw).toEqual([{ id: 'gw-b', key: `${SENTINEL}-B` }]);
    expect(normalize(stateB.accounts, 'b')).toEqual(
      normalize(stateA.accounts, 'a'),
    );
    expect(stateB.accounts).toHaveLength(1);
  }, 60_000);

  it('missing bank gateway: twin NotFound (Prisma vs presence), nothing created', async () => {
    const errPrisma: any = await inTenant(TENANT_C, () =>
      controller(TENANT_C, false).findAllBankAccounts(),
    ).catch((e) => e);
    const errPresence: any = await inTenant(TENANT_C, () =>
      controllerC().findAllBankAccounts(),
    ).catch((e) => e);
    expect(errPrisma?.message).toBe(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    expect(errPresence?.message).toBe(errPrisma?.message);
    expect(JSON.stringify(errPresence?.message ?? '')).not.toContain(SENTINEL);
    await expect(
      inTenant(TENANT_C, () =>
        controllerC().createBankAccount({
          bankName: 'BRAC Bank',
          accountHolderName: 'EcoMate Ltd',
          accountNumber: '9876543210',
          branchName: 'Gulshan',
          routingNumber: '060123456',
          accountType: 'CURRENT',
        } as never),
      ),
    ).rejects.toThrow(
      'Bank gateway is not configured yet (run the gateway seed)',
    );
    expect(await storedState(TENANT_C)).toEqual({ gw: [], accounts: [] });
  }, 60_000);

  it('denied tenant: twin Forbidden before probe, state untouched', async () => {
    const denied = (feature: string) => feature !== 'gateway_manual';
    await expect(
      inTenant(TENANT_A, () =>
        controller(TENANT_A, false, denied).findAllBankAccounts(),
      ),
    ).rejects.toThrow(/gateway_manual/);
    await expect(
      inTenant(TENANT_B, () =>
        controller(TENANT_B, true, denied).findAllBankAccounts(),
      ),
    ).rejects.toThrow(/gateway_manual/);
    expect((await storedState(TENANT_B)).accounts).toHaveLength(1);
  }, 60_000);

  it('isolation: tenant C gateway/accounts never leak into B probe or list', async () => {
    await seedBankGateway(TENANT_C, 'c');
    const repo = new GatewayBankGatewayPresenceDrizzleRepository(db);
    const probeB = await repo.findBankGatewayExistence(TENANT_B);
    const probeC = await repo.findBankGatewayExistence(TENANT_C);
    drizzleResults.push(probeB, probeC);
    expect(probeB?.id).toBe('gw-b');
    expect(probeC).toEqual({ id: 'gw-c', code: 'bank', hasCredentials: true });

    const listB = await inTenant(TENANT_B, () =>
      controllerB().findAllBankAccounts(),
    );
    const listC = await inTenant(TENANT_C, () =>
      controllerC().findAllBankAccounts(),
    );
    drizzleResults.push(listB, listC);
    expect(listB.map((r: any) => r.id)).toEqual(['ba-b']);
    expect(listC.map((r: any) => r.id)).toEqual(['ba-c']);

    // B deleting C's account id scopes to B's gateway: 404, C untouched.
    await expect(
      inTenant(TENANT_B, () => controllerB().deleteBankAccount('ba-c')),
    ).rejects.toThrow('Bank account "ba-c" not found');
    expect((await storedState(TENANT_C)).accounts).toHaveLength(1);
    expect((await storedState(TENANT_C)).gw).toEqual([
      { id: 'gw-c', key: `${SENTINEL}-C` },
    ]);
  }, 60_000);
});
