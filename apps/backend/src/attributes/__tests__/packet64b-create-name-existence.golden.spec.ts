import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttributesService } from '../attributes.service';

/**
 * Golden twin-path, packet64-B (flag OFF in prod):
 * tenant A = Prisma create name gate (exact pre-packet
 * probe), tenant B = Drizzle
 * 'attributes.create-name-existence' (Prisma probe
 * booby-trapped; attribute+values create leg stays
 * Prisma on both paths), tenant C = isolation. A and
 * B seed the same attribute names and run the same
 * create sequence; every outcome (409 / created
 * payload incl. deduped values) must match zero-diff.
 * Exact-name semantics pinned: 'color' and ' Color'
 * are free while 'Color' exists. C proves a name
 * existing only in another tenant does not force 409.
 * Pinned divergence is read-width only: probe narrows
 * the Prisma full row to id (existence only consumed).
 *
 * Run: PACKET64B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet64b-create-name-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET64B_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const SCHEMA_SQL = `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "Attribute" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "swatchFit" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Attribute_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Attribute_tenant_id_name_key" UNIQUE ("tenant_id", "name")
);
CREATE TABLE "AttributeValue" (
  ${TENANT_COL}, "id" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "hexCode" TEXT,
  "image" TEXT,
  "attributeId" TEXT NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "AttributeValue_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AttributeValue_tenant_id_attributeId_value_key"
    UNIQUE ("tenant_id", "attributeId", "value"),
  CONSTRAINT "AttributeValue_attributeId_fkey"
    FOREIGN KEY ("attributeId") REFERENCES "Attribute"("id")
    ON DELETE CASCADE
);
ALTER TABLE "Attribute" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Attribute" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Attribute"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "Attribute"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
ALTER TABLE "AttributeValue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AttributeValue" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AttributeValue"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "AttributeValue"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "Attribute", "AttributeValue" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEY = 'attributes.create-name-existence';
const REGISTRY = {
  [KEY]: { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'attributes.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEY }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaB: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);

function serviceB() {
  const boom = () => {
    throw new Error('Prisma probe must not be touched on the Drizzle path');
  };
  // Create leg stays Prisma (pinned); only probe is trapped.
  const prisma = {
    attribute: {
      findFirst: boom,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: (args: any) => prismaB.attribute.create(args),
    },
  };
  return new AttributesService(prisma as never, db, flags(true));
}
const serviceA = () => new AttributesService(prismaA, db, flags(false));

async function seed(tenantId: string, suffix: string, extra?: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    await owner.query(
      `INSERT INTO "Attribute" (id, name, "swatchFit")
       VALUES ($1, 'Color', 'cover'), ($2, 'Size', NULL)`,
      [`attr-color-${suffix}`, `attr-size-${suffix}`],
    );
    if (extra) {
      await owner.query(
        `INSERT INTO "Attribute" (id, name) VALUES ($1, $2)`,
        [`attr-extra-${suffix}`, extra],
      );
    }
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Normalised outcome: error message or created payload. */
async function outcome(
  svc: AttributesService,
  tenantId: string,
  name: string,
  values?: { value: string }[],
): Promise<unknown> {
  try {
    const row = await inTenant(tenantId, () =>
      svc.create({ name, values } as never),
    );
    return {
      created: {
        name: row.name,
        swatchFit: row.swatchFit,
        values: (row.values ?? [])
          .map((v: { value: string; hexCode: string | null; sortOrder: number }) => ({
            value: v.value,
            hexCode: v.hexCode,
            sortOrder: v.sortOrder,
          }))
          .sort((x: { value: string }, y: { value: string }) =>
            x.value.localeCompare(y.value),
          ),
      },
    };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

describeGolden('packet64-B attributes.create-name-existence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet64b] mode=${golden.mode} server=${golden.serverVersion}`,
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
    await seed(TENANT_C, 'c', 'Secret');
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet64b',
    };
    db = new DatabaseService({ config });
    for (const [tenantId, assign] of [
      [TENANT_A, (c: unknown) => (prismaA = c)],
      [TENANT_B, (c: unknown) => (prismaB = c)],
    ] as const) {
      const pool = new Pool({
        connectionString: golden.appUrl,
        options: `-c app.tenant_id=${tenantId}`,
        max: 2,
      });
      pool.on('error', () => undefined);
      pools.push(pool);
      assign(new PrismaClient({ adapter: new PrismaPg(pool) }));
    }
  }, 120_000);

  afterAll(async () => {
    await prismaA?.$disconnect().catch(() => undefined);
    await prismaB?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  it('twin parity: 409, exact-name, free create with values', async () => {
    const sequence: [string, { value: string }[]?][] = [
      // Duplicate seeded name -> 409 both paths.
      ['Color'],
      ['Size'],
      // Exact match only: case/space variants are free.
      ['color'],
      [' Color'],
      // Now exact duplicates of the just-created rows.
      ['color'],
      // Free name with duplicate DTO values (dedupe pinned).
      ['Material', [{ value: 'Cotton' }, { value: 'Cotton' }, { value: 'Silk' }]],
      ['Material'],
      // Free name, no values.
      ['Pattern'],
    ];
    for (const [name, values] of sequence) {
      const a = await outcome(serviceA(), TENANT_A, name, values);
      const b = await outcome(serviceB(), TENANT_B, name, values);
      expect(b).toEqual(a);
    }
    expect(await outcome(serviceB(), TENANT_B, 'Color')).toEqual({
      error: 'Attribute already exists',
    });
  }, 60_000);

  it('isolation: other-tenant name invisible, own gate intact', async () => {
    // 'Secret' exists only in C: B creates it freely.
    expect(await outcome(serviceB(), TENANT_B, 'Secret')).toMatchObject({
      created: { name: 'Secret' },
    });
    // C's own duplicate still 409s; B's new row now 409s for B.
    expect(await outcome(serviceB(), TENANT_C, 'Secret')).toEqual({
      error: 'Attribute already exists',
    });
    expect(await outcome(serviceB(), TENANT_B, 'Secret')).toEqual({
      error: 'Attribute already exists',
    });
    expect(await outcome(serviceB(), TENANT_C, 'Color')).toEqual({
      error: 'Attribute already exists',
    });
  }, 60_000);
});
