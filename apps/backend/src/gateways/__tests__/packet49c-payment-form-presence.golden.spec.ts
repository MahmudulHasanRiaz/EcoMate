import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { GatewayConfigController } from '../gateway-config.controller';

/**
 * Golden twin-path + sentinel, packet49-C (flag OFF in
 * prod): tenant A = Prisma findAllForPaymentForm (exact
 * pre-packet leg), tenant B = Drizzle presence-only
 * ('gateways.payment-form-presence', Prisma booby-trapped),
 * tenant C = isolation with its own sentinel. Identical
 * seeded gateways + identical scenario sequence (mixed
 * enabled/disabled, mapped active/inactive/unmapped
 * accounts, PipraPay configured/unconfigured credential
 * shapes): responses must match A vs B and no sentinel
 * may appear in any B/C result or log line.
 *
 * Run: PACKET49C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet49c-payment-form-presence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET49C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-49C-SECRET';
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
  'gateways.payment-form-presence': {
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
          DRIZZLE_CLOSURES: 'gateways.payment-form-presence',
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
const drizzleResults: unknown[] = [];
const W = '2026-11-30 10:00:00';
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
  return new GatewayConfigController(boom as never, undefined, db, flags(true));
}
const controllerA = () =>
  new GatewayConfigController(prismaA, undefined, db, flags(false));

interface GwSeed {
  code: string;
  option: 'FULL_PAYMENT' | 'CASH_ON_DELIVERY';
  sort: number;
  enabled?: boolean;
  showOnAdmin?: boolean;
  account?: 'on' | 'off' | null;
  credentials?: unknown;
}

async function seed(tenantId: string, s: string, gateways: GwSeed[]) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(`DELETE FROM "PaymentGateway" WHERE tenant_id = $1`, [
      tenantId,
    ]);
    await owner.query(`DELETE FROM "Account" WHERE tenant_id = $1`, [tenantId]);
    await owner.query(`DELETE FROM "PaymentOption" WHERE tenant_id = $1`, [
      tenantId,
    ]);
    for (const [type, sort] of [
      ['FULL_PAYMENT', 1],
      ['CASH_ON_DELIVERY', 3],
    ] as const) {
      await owner.query(
        `INSERT INTO "PaymentOption" (id,type,name,enabled,"sortOrder","createdAt","updatedAt") VALUES ($1,$2::"PaymentOptionType",$2,true,$3,$4,$4)`,
        [`opt-${type}-${s}`, type, sort, W],
      );
    }
    for (const [acc, active] of [
      ['on', true],
      ['off', false],
    ] as const) {
      await owner.query(
        `INSERT INTO "Account" (id,code,name,type,"isActive","createdAt","updatedAt") VALUES ($1,$2,$3,'asset',$4,$5,$5)`,
        [
          `acc-${acc}-${s}`,
          acc === 'on' ? '1001' : '1002',
          `Acc ${acc}`,
          active,
          W,
        ],
      );
    }
    for (const g of gateways) {
      await owner.query(
        `INSERT INTO "PaymentGateway" (id,code,name,type,"paymentOptionType",enabled,mode,"phoneNumber","accountId",credentials,"sortOrder","showOnAdmin","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,'personal',NULL,$7,$8::jsonb,$9,$10,$11,$11)`,
        [
          `gw-${g.code}-${s}`,
          g.code,
          g.code,
          g.code === 'cash' ? 'cash' : g.code === 'piprapay' ? 'api' : 'manual',
          g.option,
          g.enabled ?? true,
          g.account ? `acc-${g.account}-${s}` : null,
          g.credentials === undefined
            ? '{}'
            : g.credentials === null
              ? null
              : JSON.stringify(g.credentials),
          g.sort,
          g.showOnAdmin ?? true,
          W,
        ],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function seedBoth(gateways: GwSeed[]) {
  await seed(TENANT_A, 'a', gateways);
  await seed(TENANT_B, 'b', gateways);
}

const normalized = (rows: unknown) =>
  JSON.parse(JSON.stringify(rows).replace(/-(a|b|c)"/g, '-X"')) as {
    code: string;
  }[];

/** Twin run: B must equal A; sentinel absent from B + logs. */
async function twin() {
  const logLines: string[] = [];
  const spies = (['log', 'warn', 'error'] as const).map((m) =>
    jest
      .spyOn(console, m)
      .mockImplementation((...args: unknown[]) =>
        logLines.push(args.map(String).join(' ')),
      ),
  );
  try {
    const a = await inTenant(TENANT_A, () =>
      controllerA().findAllForPaymentForm(),
    );
    const b = await inTenant(TENANT_B, () =>
      controllerB().findAllForPaymentForm(),
    );
    drizzleResults.push(b);
    expect(normalized(b)).toEqual(normalized(a));
    expect(JSON.stringify(b)).not.toContain(SENTINEL);
    return b;
  } finally {
    spies.forEach((s) => s.mockRestore());
    expect(logLines.join('\n')).not.toContain(SENTINEL);
  }
}

const cash: GwSeed = {
  code: 'cash',
  option: 'CASH_ON_DELIVERY',
  sort: 1,
  account: 'on',
  credentials: { secret: SENTINEL },
};
const pipra = (credentials: unknown): GwSeed => ({
  code: 'piprapay',
  option: 'FULL_PAYMENT',
  sort: 9,
  showOnAdmin: false,
  account: 'off',
  credentials,
});

describeGolden('packet49-C payment-form-presence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet49c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
    } finally {
      await owner.end().catch(() => undefined);
    }
    await seed(TENANT_C, 'c', [
      cash,
      pipra({ baseUrl: 'https://pay.example.com', apiKey: `${SENTINEL}-C` }),
    ]);
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet49c',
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
  });

  it('mixed enabled/disabled + active/inactive/unmapped accounts match', async () => {
    await seedBoth([
      cash,
      {
        code: 'bkash',
        option: 'FULL_PAYMENT',
        sort: 2,
        account: null,
        credentials: { appSecret: SENTINEL },
      },
      pipra({ baseUrl: 'https://pay.example.com', apiKey: SENTINEL }),
      {
        code: 'nagad',
        option: 'FULL_PAYMENT',
        sort: 3,
        enabled: false,
        credentials: { secret: SENTINEL },
      },
    ]);
    const b = await twin();
    expect(b.map((g) => g.code).sort()).toEqual(['bkash', 'cash', 'piprapay']);
    // Inactive mapped account reads unmapped, accountId kept.
    const p = b.find((g) => g.code === 'piprapay');
    expect(p?.account).toBeNull();
    expect(p?.accountId).toBe('acc-off-b');
  }, 60_000);

  it('piprapay credential shapes: configured boolean matches Prisma', async () => {
    const variants: [string, unknown, boolean][] = [
      [
        'valid https',
        { baseUrl: 'https://pay.example.com', apiKey: SENTINEL },
        true,
      ],
      [
        'http host:port/path',
        { baseUrl: 'http://127.0.0.1:8080/pay', apiKey: SENTINEL },
        true,
      ],
      [
        'uppercase scheme + padding',
        {
          baseUrl: '  HTTPS://Pay.Example.com/x?y=1 ',
          apiKey: ` ${SENTINEL} `,
        },
        true,
      ],
      [
        'blank apiKey',
        { baseUrl: 'https://pay.example.com', apiKey: '' },
        false,
      ],
      [
        'whitespace apiKey',
        { baseUrl: 'https://pay.example.com', apiKey: ' \t\n ' },
        false,
      ],
      ['missing baseUrl', { apiKey: SENTINEL }, false],
      ['missing apiKey', { baseUrl: 'https://pay.example.com' }, false],
      [
        'ftp scheme',
        { baseUrl: 'ftp://pay.example.com', apiKey: SENTINEL },
        false,
      ],
      ['garbage baseUrl', { baseUrl: 'not a url', apiKey: SENTINEL }, false],
      [
        'non-string apiKey',
        { baseUrl: 'https://pay.example.com', apiKey: 123 },
        false,
      ],
      ['non-string baseUrl', { baseUrl: 123, apiKey: SENTINEL }, false],
      ['null credentials', null, false],
      ['string credentials', SENTINEL, false],
      ['array credentials', [SENTINEL], false],
      ['empty credentials', {}, false],
    ];
    for (const [label, credentials, configured] of variants) {
      await seedBoth([cash, pipra(credentials)]);
      const b = await twin();
      expect([label, b.some((g) => g.code === 'piprapay')]).toEqual([
        label,
        configured,
      ]);
    }
  }, 120_000);

  it('isolation: tenant C sees only its own gateways, no sentinel', async () => {
    const c = await inTenant(TENANT_C, () =>
      controllerB().findAllForPaymentForm(),
    );
    drizzleResults.push(c);
    expect(c.map((g) => g.code).sort()).toEqual(['cash', 'piprapay']);
    expect(JSON.stringify(c)).not.toContain(SENTINEL);
  }, 60_000);

  it('no rows, then only disabled: both empty, sentinel absent', async () => {
    await seedBoth([]);
    expect(await twin()).toEqual([]);
    await seedBoth([
      { ...cash, enabled: false },
      {
        ...pipra({ baseUrl: 'https://pay.example.com', apiKey: SENTINEL }),
        enabled: false,
      },
    ]);
    expect(await twin()).toEqual([]);
    expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
  }, 60_000);
});
