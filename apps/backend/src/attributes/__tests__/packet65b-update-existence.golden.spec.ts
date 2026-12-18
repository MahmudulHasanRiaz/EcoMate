import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { AttributesService } from '../attributes.service';
import { AttributesUpdateExistenceDrizzleRepository } from '../attributes-update-existence-drizzle.repository';

/**
 * Golden twin-path, packet65-B (flag OFF in prod):
 * tenant A = Prisma update/updateValue existence
 * gates (exact pre-packet probes), tenant B =
 * Drizzle 'attributes.update-existence' (Prisma
 * probes booby-trapped; update legs stay Prisma on
 * both paths), tenant C = isolation. A and B seed
 * the same attribute/value and run the same
 * update/updateValue sequence; every outcome (404 /
 * 400 / updated payload) must match zero-diff,
 * including gate-before-swatchFit-validation
 * ordering (missing + invalid swatchFit = 404).
 * C/other-tenant ids prove cross-tenant attribute
 * and value ids are invisible to both gates.
 * Pinned divergence is read-width only: probes
 * narrow the Prisma full rows to id (existence only
 * consumed).
 *
 * Run: PACKET65B_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet65b-update-existence.golden --runInBand
 */
const describeGolden =
  process.env.PACKET65B_GOLDEN === '1' ? describe : describe.skip;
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

const KEY = 'attributes.update-existence';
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
  // Update legs stay Prisma (pinned); only probes trapped.
  const prisma = {
    attribute: {
      findFirst: boom,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      update: (args: any) => prismaB.attribute.update(args),
    },
    attributeValue: {
      findFirst: boom,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      update: (args: any) => prismaB.attributeValue.update(args),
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
       VALUES ($1, 'Color', 'cover')`,
      [`attr-color-${suffix}`],
    );
    await owner.query(
      `INSERT INTO "AttributeValue"
         (id, value, "hexCode", image, "attributeId", "sortOrder")
       VALUES ($1, 'Red', '#EF4444', 'red.png', $2, 3)`,
      [`val-red-${suffix}`, `attr-color-${suffix}`],
    );
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Normalised outcome: error message or updated payload. */
async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
const attrShape = (r: { name: string; swatchFit: string | null }) => ({
  name: r.name,
  swatchFit: r.swatchFit,
});
const valueShape = (r: {
  value: string;
  hexCode: string | null;
  image: string | null;
  sortOrder: number;
}) => ({
  value: r.value,
  hexCode: r.hexCode,
  image: r.image,
  sortOrder: r.sortOrder,
});

describeGolden('packet65-B attributes.update-existence golden', () => {
  beforeAll(async () => {
    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet65b] mode=${golden.mode} server=${golden.serverVersion}`,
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
      applicationName: 'ecomate-golden-packet65b',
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

  it('twin parity: 404/400 ordering, updates, empty updateValue', async () => {
    type Step = (
      svc: AttributesService,
      tenantId: string,
      suffix: string,
    ) => Promise<unknown>;
    const steps: Step[] = [
      // Missing attribute -> 404 both paths.
      (svc, t) =>
        outcome(() =>
          inTenant(t, () => svc.update('attr-missing', { name: 'X' })),
        ),
      // Missing + invalid swatchFit -> 404 (gate first).
      (svc, t) =>
        outcome(() =>
          inTenant(t, () => svc.update('attr-missing', { swatchFit: 'bogus' })),
        ),
      // Existing + invalid swatchFit -> 400 both paths.
      (svc, t, s) =>
        outcome(() =>
          inTenant(t, () =>
            svc.update(`attr-color-${s}`, { swatchFit: 'bogus' }),
          ),
        ),
      // Existing update (name + swatchFit).
      (svc, t, s) =>
        outcome(async () =>
          attrShape(
            await inTenant(t, () =>
              svc.update(`attr-color-${s}`, {
                name: 'Colour',
                swatchFit: 'contain',
              }),
            ),
          ),
        ),
      // Missing value -> 404 both paths.
      (svc, t) =>
        outcome(() =>
          inTenant(t, () =>
            svc.updateValue('val-missing', { hexCode: '#000' }),
          ),
        ),
      // Existing value update (image '' -> null pinned).
      (svc, t, s) =>
        outcome(async () =>
          valueShape(
            await inTenant(t, () =>
              svc.updateValue(`val-red-${s}`, {
                hexCode: '#111111',
                image: '',
              }),
            ),
          ),
        ),
      // Empty updateValue dto -> row unchanged.
      (svc, t, s) =>
        outcome(async () =>
          valueShape(
            await inTenant(t, () => svc.updateValue(`val-red-${s}`, {})),
          ),
        ),
    ];
    for (const step of steps) {
      const a = await step(serviceA(), TENANT_A, 'a');
      const b = await step(serviceB(), TENANT_B, 'b');
      expect(b).toEqual(a);
    }
    expect(
      await outcome(() =>
        inTenant(TENANT_B, () =>
          serviceB().update('attr-missing', { name: 'X' }),
        ),
      ),
    ).toEqual({ error: 'Attribute not found' });
  }, 60_000);

  it('isolation: other-tenant ids invisible to both gates', async () => {
    // B cannot see A's or C's attribute/value ids.
    for (const suffix of ['a', 'c']) {
      expect(
        await outcome(() =>
          inTenant(TENANT_B, () =>
            serviceB().update(`attr-color-${suffix}`, { name: 'Hijack' }),
          ),
        ),
      ).toEqual({ error: 'Attribute not found' });
      expect(
        await outcome(() =>
          inTenant(TENANT_B, () =>
            serviceB().updateValue(`val-red-${suffix}`, {
              hexCode: '#999999',
            }),
          ),
        ),
      ).toEqual({ error: 'Attribute value not found' });
    }
    // A's row untouched by B's attempts; B's own gate still passes.
    const aRow = await prismaA.attribute.findFirst({
      where: { id: 'attr-color-a' },
    });
    expect(attrShape(aRow)).toEqual({ name: 'Colour', swatchFit: 'contain' });
    expect(
      await outcome(async () =>
        attrShape(
          await inTenant(TENANT_B, () =>
            serviceB().update('attr-color-b', { swatchFit: 'cover' }),
          ),
        ),
      ),
    ).toEqual({ ok: { name: 'Colour', swatchFit: 'cover' } });
    // C's own ids are visible to C's probes (direct repo:
    // the serviceB Prisma update leg is pool-pinned to B,
    // so a C-context service update cannot complete here).
    const repo = new AttributesUpdateExistenceDrizzleRepository(db);
    await expect(
      repo.findAttributeId(TENANT_C, 'attr-color-c'),
    ).resolves.toEqual({ id: 'attr-color-c' });
    await expect(repo.findValueId(TENANT_C, 'val-red-c')).resolves.toEqual({
      id: 'val-red-c',
    });
    await expect(
      repo.findAttributeId(TENANT_B, 'attr-color-c'),
    ).resolves.toBeNull();
    await expect(repo.findValueId(TENANT_B, 'val-red-c')).resolves.toBeNull();
  }, 60_000);
});
