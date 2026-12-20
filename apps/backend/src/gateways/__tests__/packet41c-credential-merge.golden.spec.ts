import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { GatewayConfigController } from '../gateway-config.controller';

/**
 * Golden twin-path + sentinel, packet41-C (flag OFF in prod):
 * tenant A = Prisma controller, tenant B = Drizzle controller
 * ('gateways.credential-merge'), tenant C = isolation. Stored
 * credentials carry SENTINEL values: blank=keep must preserve
 * them in the DB while no B result may contain them. Pinned:
 * merge rule (non-blank string / non-null non-string overwrite,
 * blank/null keep), create unfiltered credentialKeys vs upsert
 * filtered, settlement auto-map on genuine create only,
 * accountId tri-state, duplicate-create P2002 both paths.
 *
 * Run: PACKET41C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet41c-credential-merge.golden --runInBand
 */
const describeGolden =
  process.env.PACKET41C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-41C-SECRET';
const TABLES = ['Account', 'PaymentOption', 'PaymentGateway'];
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const STAMPS =
  `"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, ` +
  `"updatedAt" TIMESTAMP(3) NOT NULL`;
const SCHEMA_SQL = `
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE TYPE "AccountType" AS ENUM ('asset','liability','equity','income','expense');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Account" (
  ${TENANT_COL}, "id" TEXT NOT NULL, "code" TEXT NOT NULL,
  "name" TEXT NOT NULL, "type" "AccountType" NOT NULL,
  "parentId" TEXT, "description" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "isGroup" BOOLEAN NOT NULL DEFAULT false,
  "isSystem" BOOLEAN NOT NULL DEFAULT false,
  "createdBy" TEXT, "updatedBy" TEXT, ${STAMPS},
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Account_tenant_id_code_key" ON "Account"("tenant_id","code");
CREATE TABLE "PaymentOption" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "type" "PaymentOptionType" NOT NULL, "name" TEXT NOT NULL,
  "description" TEXT, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0, ${STAMPS},
  CONSTRAINT "PaymentOption_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentOption_tenant_id_type_key"
  ON "PaymentOption"("tenant_id","type");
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
  CONSTRAINT "PaymentGateway_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PaymentGateway_option_fkey"
    FOREIGN KEY ("tenant_id","paymentOptionType")
    REFERENCES "PaymentOption"("tenant_id","type")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PaymentGateway_accountId_fkey" FOREIGN KEY ("accountId")
    REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PaymentGateway_tenant_id_code_key"
  ON "PaymentGateway"("tenant_id","code");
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
  'gateways.credential-merge': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'payments.settlement-account': {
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
          DRIZZLE_CLOSURES: 'gateways.credential-merge',
        }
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
const bResults: unknown[] = [];
const W = '2026-11-30 10:00:00';

function normalized(value: unknown): unknown {
  if (value instanceof Date) return 'DATE';
  if (Array.isArray(value)) return value.map(normalized);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (['tenantId', 'id', 'createdAt', 'updatedAt'].includes(k)) continue;
      out[k] =
        k === 'accountId' && typeof v === 'string'
          ? v.replace(/-[abc]$/, '-X')
          : k === 'credentialKeys'
            ? [...(v as string[])].sort()
            : normalized(v);
    }
    return out;
  }
  return value;
}
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function controllerB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return new GatewayConfigController(
    boom as never,
    undefined,
    db,
    flags(true),
  );
}
const controllerA = () =>
  new GatewayConfigController(prismaA, undefined, db, flags(false));

async function seed(tenantId: string, s: string) {
  await db.withTenant(tenantId, async (tx) => {
    await tx.query(
      `INSERT INTO "PaymentOption" (id,type,name,description,enabled,"sortOrder","createdAt","updatedAt") VALUES ($1,'FULL_PAYMENT','Full Payment','Pay the full order amount online',true,1,$2,$2)`,
      [`opt-full-${s}`, W],
    );
    await tx.query(
      `INSERT INTO "Account" (id,code,name,type,"isActive","isGroup","isSystem","createdAt","updatedAt") VALUES ($1,'1100','Cash','asset',true,false,false,$2,$2)`,
      [`acc-leaf-${s}`, W],
    );
    await tx.query(
      `INSERT INTO "PaymentGateway" (id,code,name,type,"paymentOptionType",enabled,mode,"accountId",credentials,"sortOrder","createdAt","updatedAt") VALUES ($1,'bkash','bKash','manual','FULL_PAYMENT',true,'personal',$2,$3::jsonb,1,$4,$4)`,
      [
        `gw-bkash-${s}`,
        `acc-leaf-${s}`,
        JSON.stringify({
          appKey: `${SENTINEL}-KEY`,
          appSecret: `${SENTINEL}-SECRET`,
          blank: '',
          num: 0,
          flag: false,
          nil: null,
        }),
        W,
      ],
    );
  });
}

async function storedCredentials(tenantId: string, code: string) {
  return db.withTenant(tenantId, async (tx) => {
    const rows = await tx.query(
      `SELECT credentials FROM "PaymentGateway" WHERE tenant_id=$1 AND code=$2`,
      [tenantId, code],
    );
    return rows[0]?.credentials as Record<string, unknown>;
  });
}

describeGolden('packet41-C gateways.credential-merge golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet41c] mode=${golden.mode} server=${golden.serverVersion}`,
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
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet41c',
    };
    db = new DatabaseService({ config });
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('upsert merge blank=keep zero-diff; sentinel preserved in DB, absent in B result', async () => {
    const dto = {
      name: 'bKash',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      enabled: false,
      mode: 'agent',
      sortOrder: 2,
      credentials: {
        appKey: 'rotated-key',
        appSecret: '   ',
        extra: `${SENTINEL}-EXTRA`,
        num: '',
        flag: null,
        nil: 'now-set',
      },
    };
    const a = await inTenant(TENANT_A, () =>
      controllerA().upsertGateway('bkash', dto),
    );
    const b = await inTenant(TENANT_B, () =>
      controllerB().upsertGateway('bkash', dto),
    );
    bResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    const credsA = await storedCredentials(TENANT_A, 'bkash');
    const credsB = await storedCredentials(TENANT_B, 'bkash');
    expect(credsB).toEqual(credsA);
    expect(credsB.appSecret).toBe(`${SENTINEL}-SECRET`); // blank kept
    expect(credsB.appKey).toBe('rotated-key');
    expect(credsB.num).toBe(0);
    expect(credsB.flag).toBe(false);
    expect(credsB.nil).toBe('now-set');
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
  });

  it('upsert-create auto-maps settlement account both paths', async () => {
    const dto = {
      name: 'Nagad',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      enabled: true,
      credentials: { apiKey: `${SENTINEL}-NAGAD` },
    };
    const a = await inTenant(TENANT_A, () =>
      controllerA().upsertGateway('nagad', dto),
    );
    const b = await inTenant(TENANT_B, () =>
      controllerB().upsertGateway('nagad', dto),
    );
    bResults.push(b);
    expect(a.accountId).toBeTruthy();
    expect(b.accountId).toBeTruthy();
    // accountId is a fresh uuid both paths; compare the rest.
    const strip = (r: typeof a) => normalized({ ...r, accountId: 'X' });
    expect(strip(b)).toEqual(strip(a));
    expect(await storedCredentials(TENANT_B, 'nagad')).toEqual(
      await storedCredentials(TENANT_A, 'nagad'),
    );
  });

  it('createGateway unfiltered credentialKeys + chosen account zero-diff', async () => {
    const mk = (s: string) => ({
      code: 'rocket',
      name: 'Rocket',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      accountId: `acc-leaf-${s}`,
      credentials: { apiKey: `${SENTINEL}-ROCKET`, blank: '' },
    });
    const a = await inTenant(TENANT_A, () => controllerA().createGateway(mk('a')));
    const b = await inTenant(TENANT_B, () => controllerB().createGateway(mk('b')));
    bResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    expect([...b.credentialKeys].sort()).toEqual(['apiKey', 'blank']);
  });

  it('duplicate create is P2002 both paths', async () => {
    const dto = {
      code: 'bkash',
      name: 'bKash',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
    };
    await expect(
      inTenant(TENANT_A, () => controllerA().createGateway(dto)),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      inTenant(TENANT_B, () => controllerB().createGateway(dto)),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('accountId clear + overrides/surface, then absent stays cleared (no remap)', async () => {
    const dto = {
      name: 'bKash',
      type: 'manual',
      paymentOptionType: 'FULL_PAYMENT',
      accountId: null,
      staffAutoVerifiedOverride: true,
      showOnPos: false,
      credentials: {},
    };
    const a = await inTenant(TENANT_A, () =>
      controllerA().upsertGateway('bkash', dto),
    );
    const b = await inTenant(TENANT_B, () =>
      controllerB().upsertGateway('bkash', dto),
    );
    bResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    expect(b.accountId).toBeNull();

    const dto2 = { ...dto } as Record<string, unknown>;
    delete dto2.accountId;
    const a2 = await inTenant(TENANT_A, () =>
      controllerA().upsertGateway('bkash', dto2),
    );
    const b2 = await inTenant(TENANT_B, () =>
      controllerB().upsertGateway('bkash', dto2),
    );
    bResults.push(b2);
    expect(normalized(b2)).toEqual(normalized(a2));
    expect(b2.accountId).toBeNull();
  });

  it('tenant C isolation + sentinel absent from every B result', async () => {
    const c = await inTenant(TENANT_C, () =>
      controllerB().upsertGateway('bkash', {
        name: 'bKash C',
        type: 'manual',
        paymentOptionType: 'FULL_PAYMENT',
        credentials: { appKey: 'c-key' },
      }),
    );
    expect(c.name).toBe('bKash C');
    expect(await storedCredentials(TENANT_C, 'bkash')).toEqual({
      appKey: 'c-key',
    });
    // A/B bkash rows untouched by C.
    expect((await storedCredentials(TENANT_B, 'bkash')).appSecret).toBe(
      `${SENTINEL}-SECRET`,
    );
    expect(JSON.stringify(bResults)).not.toContain(SENTINEL);
  });
});
