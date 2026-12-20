import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { GatewayConfigController } from '../gateway-config.controller';
import { GatewayPublicListPresenceDrizzleRepository } from '../gateway-public-list-presence-drizzle.repository';

/**
 * Golden twin-path + sentinel, packet64-C (flag OFF in
 * prod): tenant A = Prisma findAll (exact pre-packet
 * include leg, full credentials JSON loaded), tenant B =
 * 'gateways.public-list-presence' presence-only (Prisma
 * booby-trapped), tenant C = isolation with its own
 * sentinel. Identical seeded gateways (bank + active/
 * inactive bank accounts, configured PipraPay, bKash PGW
 * secret, partial-option COD, disabled + storefront-
 * hidden rows): storefront and POS responses must match
 * A vs B and no sentinel may appear in any B/C result
 * or log line.
 *
 * Run: PACKET64C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet64c-public-list-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET64C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-64C-SECRET';
const TABLES = ['PaymentOption', 'PaymentGateway', 'BankAccount'];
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
  'gateways.public-list-presence': {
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
          DRIZZLE_CLOSURES: 'gateways.public-list-presence',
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
const presenceResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function controllerPresence() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the presence path');
      },
    },
  );
  return new GatewayConfigController(boom as never, undefined, db, flags(true));
}
const controllerA = () =>
  new GatewayConfigController(prismaA, undefined, db, flags(false));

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

async function seed(tenantId: string, s: string) {
  // FULL enabled, PARTIAL disabled (storefront hides its
  // gateways, POS still lists them — D7), COD enabled.
  for (const [type, name, enabled, sort] of [
    ['FULL_PAYMENT', 'Full Payment', true, 1],
    ['PARTIAL_PAYMENT', 'Partial Payment', false, 2],
    ['CASH_ON_DELIVERY', 'Cash on Delivery', true, 3],
  ] as const) {
    await ownerQuery(
      tenantId,
      `INSERT INTO "PaymentOption" (id,type,name,enabled,"sortOrder","createdAt","updatedAt") VALUES ($1,$2::"PaymentOptionType",$3,$4,$5,$6,$6)`,
      [`opt-${type}-${s}`, type, name, enabled, sort, W],
    );
  }
  const gateways: Array<Record<string, unknown>> = [
    {
      code: 'bank', type: 'manual', option: 'FULL_PAYMENT', sort: 1,
      credentials: { note: SENTINEL },
    },
    {
      code: 'piprapay', type: 'api', option: 'FULL_PAYMENT', sort: 2,
      credentials: {
        baseUrl: 'https://pay.example.com',
        apiKey: `${SENTINEL}-PIPRA-${s.toUpperCase()}`,
      },
    },
    {
      code: 'bkash_pgw', type: 'api', option: 'FULL_PAYMENT', sort: 3,
      credentials: { appSecret: `${SENTINEL}-BKASH-${s.toUpperCase()}` },
    },
    {
      code: 'cod', type: 'cash', option: 'PARTIAL_PAYMENT', sort: 4,
      credentials: {},
    },
    {
      code: 'nagad', type: 'manual', option: 'FULL_PAYMENT', sort: 5,
      enabled: false, credentials: { secret: SENTINEL },
    },
    {
      code: 'rocket', type: 'manual', option: 'FULL_PAYMENT', sort: 6,
      showOnStorefront: false, credentials: { secret: SENTINEL },
    },
  ];
  for (const g of gateways) {
    await ownerQuery(
      tenantId,
      `INSERT INTO "PaymentGateway" (id,code,name,type,"paymentOptionType",enabled,mode,credentials,"sortOrder","showOnStorefront","showOnPos","createdAt","updatedAt")
       VALUES ($1,$2,$2,$3,$4,$5,'personal',$6::jsonb,$7,$8,true,$9,$9)`,
      [
        `gw-${g.code}-${s}`, g.code, g.type, g.option,
        g.enabled ?? true, JSON.stringify(g.credentials), g.sort,
        g.showOnStorefront ?? true, W,
      ],
    );
  }
  for (const [suffix, active, sort] of [
    ['on', true, 0],
    ['off', false, 1],
  ] as const) {
    await ownerQuery(
      tenantId,
      `INSERT INTO "BankAccount" (id,"gatewayId","bankName","accountHolderName","accountNumber","branchName","routingNumber","accountType","isActive","sortOrder","createdAt","updatedAt")
       VALUES ($1,$2,'Bank','Holder','123','Branch','456','SAVINGS',$3,$4,$5,$5)`,
      [`ba-${suffix}-${s}`, `gw-bank-${s}`, active, sort, W],
    );
  }
}

const normalize = (rows: unknown) =>
  JSON.parse(JSON.stringify(rows).replace(/-(a|b|c)"/g, '-X"'));

async function twin(surface?: string) {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, () => controllerA().findAll(surface));
    const b = await inTenant(TENANT_B, () =>
      controllerPresence().findAll(surface),
    );
    presenceResults.push(b);
    expect(normalize(b)).toEqual(normalize(a));
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return b as Array<Record<string, unknown>>;
  } finally {
    spies.forEach((spy) => spy.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

describeGolden('packet64-C public-list-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet64c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_A, 'a');
    await seed(TENANT_B, 'b');
    await seed(TENANT_C, 'c');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet64c',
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
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
    expect(JSON.stringify(presenceResults)).not.toContain(SENTINEL);
  });

  it('twin storefront: bank+pipra+bkash only, active bank account, no sentinel', async () => {
    const b = await twin(undefined);
    expect(b.map((g) => g.code)).toEqual(['bank', 'piprapay', 'bkash_pgw']);
    expect(b[0].paymentOptionName).toBe('Full Payment');
    expect(b[0].bankAccounts).toEqual([
      {
        id: 'ba-on-b',
        bankName: 'Bank',
        accountHolderName: 'Holder',
        accountNumber: '123',
        branchName: 'Branch',
        routingNumber: '456',
        accountType: 'SAVINGS',
        isActive: true,
        sortOrder: 0,
      },
    ]);
    expect(b[1].bankAccounts).toEqual([]);
  }, 60_000);

  it('twin POS: partial-option COD + storefront-hidden rocket listed (D6/D7)', async () => {
    const b = await twin('pos');
    expect(b.map((g) => g.code)).toEqual([
      'bank',
      'piprapay',
      'bkash_pgw',
      'cod',
      'rocket',
    ]);
    expect(b.find((g) => g.code === 'cod')?.paymentOptionName).toBe(
      'Partial Payment',
    );
  }, 60_000);

  it('direct probe: pipra credential shapes pin configured boolean', async () => {
    const repo = new GatewayPublicListPresenceDrizzleRepository(db);
    const shapes: Array<[unknown, boolean]> = [
      [{ baseUrl: 'https://pay.example.com', apiKey: '  ' }, false],
      [{ baseUrl: 'ftp://pay.example.com', apiKey: 'k' }, false],
      [{ baseUrl: 'https://pay.example.com' }, false],
      ['not-an-object', false],
      [null, false],
      [
        {
          baseUrl: ' https://pay.example.com/x ',
          apiKey: ` ${SENTINEL}-PIPRA-B `,
        },
        true,
      ],
    ];
    for (const [credentials, configured] of shapes) {
      await ownerQuery(
        TENANT_B,
        `UPDATE "PaymentGateway" SET credentials = $1::jsonb WHERE id = 'gw-piprapay-b'`,
        [JSON.stringify(credentials)],
      );
      const rows = await repo.findAllPublic(TENANT_B, false);
      presenceResults.push(rows);
      expect(
        rows.find((r) => r.code === 'piprapay')?.pipraPayConfigured,
      ).toBe(configured);
    }
    // Restore configured shape; stored secret untouched by reads.
    await ownerQuery(
      TENANT_B,
      `UPDATE "PaymentGateway" SET credentials = $1::jsonb WHERE id = 'gw-piprapay-b'`,
      [
        JSON.stringify({
          baseUrl: 'https://pay.example.com',
          apiKey: `${SENTINEL}-PIPRA-B`,
        }),
      ],
    );
    const stored = await ownerQuery(
      TENANT_B,
      `SELECT credentials FROM "PaymentGateway" WHERE id = 'gw-piprapay-b'`,
    );
    expect(stored.rows[0].credentials.apiKey).toBe(`${SENTINEL}-PIPRA-B`);
  }, 60_000);

  it('isolation: C lists only its own rows, B unaffected', async () => {
    const c = await inTenant(TENANT_C, () =>
      controllerPresence().findAll(undefined),
    );
    presenceResults.push(c);
    expect(c.map((g: any) => g.id)).toEqual([
      'gw-bank-c',
      'gw-piprapay-c',
      'gw-bkash_pgw-c',
    ]);
    const repo = new GatewayPublicListPresenceDrizzleRepository(db);
    const bRows = await repo.findAllPublic(TENANT_B, false);
    expect(bRows.every((r) => r.id.endsWith('-b'))).toBe(true);
    expect(
      bRows.flatMap((r) => r.bankAccounts).every((a) => a.id.endsWith('-b')),
    ).toBe(true);
  }, 60_000);
});
