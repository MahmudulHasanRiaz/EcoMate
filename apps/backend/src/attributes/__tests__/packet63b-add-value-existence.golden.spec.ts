import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttributesService } from '../attributes.service';

/**
 * Golden twin-path, packet63-B (flag OFF in prod):
 * tenant A = Prisma addValue gates (exact pre-packet
 * probes), tenant B = Drizzle
 * 'attributes.add-value-existence' (Prisma probes
 * booby-trapped; the value create leg stays Prisma on
 * both paths), tenant C = isolation. A and B seed the
 * same attribute/value names (ids differ — PK is
 * global) and run the same addValue sequence; every
 * outcome (404 / 409 / created row payload) must match
 * with zero diff. C proves another tenant's attribute
 * id is invisible (404) and a cross-tenant
 * AttributeValue row pointing at B's attribute does
 * not force a 409 for B. Pinned divergence is
 * read-width only: duplicate probe narrows the Prisma
 * full row to id (existence only consumed).
 *
 * Run: PACKET63B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet63b-add-value-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET63B_GOLDEN === '1' ? describe : describe.skip;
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

const KEY = 'attributes.add-value-existence';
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
  // Create leg stays Prisma (pinned); only probes are trapped.
  const prisma = {
    attribute: { findFirst: boom },
    attributeValue: {
      findFirst: boom,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: (args: any) => prismaB.attributeValue.create(args),
    },
  };
  return new AttributesService(prisma as never, db, flags(true));
}
const serviceA = () => new AttributesService(prismaA, db, flags(false));

async function seed(tenantId: string, suffix: string) {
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
    await owner.query(
      `INSERT INTO "AttributeValue"
         (id, value, "hexCode", image, "attributeId", "sortOrder")
       VALUES ($1, 'Black', '#000000', '/sw/black.jpg', $2, 0),
              ($3, 'L', NULL, NULL, $4, 0)`,
      [
        `val-black-${suffix}`,
        `attr-color-${suffix}`,
        `val-l-${suffix}`,
        `attr-size-${suffix}`,
      ],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Normalised outcome: error message or created payload. */
async function outcome(
  svc: AttributesService,
  tenantId: string,
  attributeId: string,
  value: string,
): Promise<unknown> {
  try {
    const row = await inTenant(tenantId, () =>
      svc.addValue(attributeId, { value }),
    );
    return {
      created: {
        value: row.value,
        hexCode: row.hexCode,
        image: row.image,
        sortOrder: row.sortOrder,
      },
    };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

describeGolden('packet63-B attributes.add-value-existence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet63b] mode=${golden.mode} server=${golden.serverVersion}`,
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
    // Cross-tenant corrupt row: tenant C value pointing
    // at B's attribute — invisible to B's duplicate probe.
    const ownerC = new Client({ connectionString: golden.ownerUrl });
    try {
      await ownerC.connect();
      await ownerC.query(`SELECT set_config('app.tenant_id', $1, false)`, [
        TENANT_C,
      ]);
      await ownerC.query(
        `INSERT INTO "AttributeValue" (id, value, "attributeId")
         VALUES ('val-magenta-c', 'Magenta', 'attr-color-b')`,
      );
    } finally {
      await ownerC.end().catch(() => undefined);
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
      applicationName: 'ecomate-golden-packet63b',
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

  it('twin parity: 404, 409, per-attribute scope, free create', async () => {
    const sequence: [string, string][] = [
      // Missing attribute -> 404 both paths.
      ['attr-missing', 'Green'],
      // Duplicate value on Color -> 409 both paths.
      ['color', 'Black'],
      // 'L' exists only on Size: free on Color (per-
      // attribute scope) -> created both paths.
      ['color', 'L'],
      // Now duplicate on Color after the create -> 409.
      ['color', 'L'],
      // Free value -> created, hex derived identically.
      ['color', 'Green'],
      // Duplicate on Size -> 409 both paths.
      ['size', 'L'],
    ];
    for (const [which, value] of sequence) {
      const a = await outcome(
        serviceA(),
        TENANT_A,
        `attr-${which === 'color' || which === 'size' ? `${which}-a` : which}`,
        value,
      );
      const b = await outcome(
        serviceB(),
        TENANT_B,
        `attr-${which === 'color' || which === 'size' ? `${which}-b` : which}`,
        value,
      );
      expect(b).toEqual(a);
    }
    // Pin the actual outcomes, not just twin equality.
    expect(
      await outcome(serviceB(), TENANT_B, 'attr-missing', 'Green'),
    ).toEqual({ error: 'Attribute not found' });
    expect(
      await outcome(serviceB(), TENANT_B, 'attr-color-b', 'Black'),
    ).toEqual({ error: 'Value already exists for this attribute' });
  }, 60_000);

  it('isolation: cross-tenant attribute/value rows invisible', async () => {
    // B's attribute id under C's context -> 404, even
    // though the row exists (and C holds a value row
    // pointing at it).
    expect(await outcome(serviceB(), TENANT_C, 'attr-color-b', 'Cyan')).toEqual(
      { error: 'Attribute not found' },
    );
    // C's cross-tenant 'Magenta' row does not force a
    // 409 for B: B creates it freely.
    const magenta = await outcome(
      serviceB(),
      TENANT_B,
      'attr-color-b',
      'Magenta',
    );
    expect(magenta).toMatchObject({ created: { value: 'Magenta' } });
    // C's own gates still work on its own rows.
    expect(
      await outcome(serviceB(), TENANT_C, 'attr-color-c', 'Black'),
    ).toEqual({ error: 'Value already exists for this attribute' });
    expect(
      await outcome(serviceB(), TENANT_C, 'attr-color-c', 'White'),
    ).toMatchObject({ created: { value: 'White' } });
  }, 60_000);
});
