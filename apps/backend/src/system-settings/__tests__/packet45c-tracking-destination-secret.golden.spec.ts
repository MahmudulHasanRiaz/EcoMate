import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { SystemSettingsController } from '../system-settings.controller';

/**
 * Golden twin-path + sentinel, packet45-C (flag OFF in
 * prod): tenant A = Prisma controller, tenant B = Drizzle
 * controller ('system-settings.tracking-destination-
 * secret'), tenant C = isolation. Identical seeded
 * destination blobs + identical set() sequence (keep-stored
 * empty token, supplied overwrite, disabled no-token,
 * validation errors, empty-array, whitespace clear,
 * duplicate/invalid stored entries, malformed stored
 * blob): stored rows must zero-diff A vs B, error messages
 * must match, and no sentinel (seeded or supplied) may
 * appear in any B/C result or log line. The one pinned
 * divergence: B's set() response value is the redacted
 * array where Prisma returns the merged blob with tokens.
 *
 * Run: PACKET45C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet45c-tracking-destination-secret.golden --runInBand
 */
const describeGolden =
  process.env.PACKET45C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-45C-TOKEN';
const KEY = 'tracking_meta_destinations';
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
CREATE TABLE "SystemSetting" (
  tenant_id UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid,
  key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, key));
ALTER TABLE "SystemSetting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SystemSetting" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "SystemSetting"
  USING (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid)
  WITH CHECK (tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid);
CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON "SystemSetting"
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();
GRANT SELECT, INSERT, UPDATE, DELETE ON "SystemSetting" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const dest = (over: Record<string, unknown>) => ({
  id: 'dest-a',
  label: 'A',
  pixelId: '111',
  accessToken: '',
  enabled: true,
  browserPixelEnabled: true,
  testEventCode: '',
  testMode: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  removedAt: null,
  ...over,
});
const SEEDED = JSON.stringify([
  dest({ accessToken: `${SENTINEL}-A` }),
  dest({
    id: 'dest-b',
    label: 'B',
    pixelId: '222',
    accessToken: `${SENTINEL}-B`,
  }),
  dest({
    id: 'dest-c',
    label: 'C',
    pixelId: '333',
    enabled: false,
  }),
]);

const REGISTRY = {
  'system-settings.tracking-destination-secret': {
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
          DRIZZLE_CLOSURES: 'system-settings.tracking-destination-secret',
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
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const admin = { role: 'admin' };

function controller(prisma: unknown, on: boolean) {
  return new SystemSettingsController(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    { delete: async () => undefined } as never,
    { canUse: () => true } as never,
    { revalidateStorefront: () => undefined } as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    db,
    flags(on),
  );
}
const controllerA = () => controller(prismaA, false);
function controllerB() {
  const boom = new Proxy(
    {},
    {
      get: () => {
        throw new Error('Prisma must not be touched on the Drizzle path');
      },
    },
  );
  return controller(boom, true);
}

async function seed(owner: Client, tenantId: string, value: string) {
  await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
    tenantId,
  ]);
  await owner.query(
    `INSERT INTO "SystemSetting" (key, value) VALUES ($1, $2)
     ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [KEY, value],
  );
}
async function reseedBoth(value: string) {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await seed(owner, TENANT_A, value);
    await seed(owner, TENANT_B, value);
  } finally {
    await owner.end().catch(() => undefined);
  }
}

/** Stored blob for one tenant, owner-side (test-only read). */
async function stored(tenantId: string): Promise<string | undefined> {
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
      tenantId,
    ]);
    const res = await owner.query(
      `SELECT value FROM "SystemSetting"
       WHERE tenant_id = $1 AND key = $2`,
      [tenantId, KEY],
    );
    return res.rows[0]?.value as string | undefined;
  } finally {
    await owner.end().catch(() => undefined);
  }
}
async function expectZeroDiff() {
  const [a, b] = [await stored(TENANT_A), await stored(TENANT_B)];
  // Semantic zero-diff: B's blob is jsonb-rendered (key
  // order/spacing pinned divergence, repository header);
  // '' / '[]' still compare exact via the parse fallback.
  const parse = (v: string | undefined) => {
    try {
      return v === undefined ? v : JSON.parse(v);
    } catch {
      return v;
    }
  };
  expect(parse(b)).toEqual(parse(a));
  return b;
}

/** Run one set() on both paths; B result must be redacted. */
async function setBoth(value: string) {
  await inTenant(TENANT_A, () => controllerA().set(KEY, { value }, admin));
  const b = await inTenant(TENANT_B, () =>
    controllerB().set(KEY, { value }, admin),
  );
  drizzleResults.push(b);
  expect(b.key).toBe(KEY);
  expect(JSON.stringify(b)).not.toContain(SENTINEL);
  return b;
}
async function setBothError(value: string) {
  const before = await stored(TENANT_B);
  const errA = await inTenant(TENANT_A, () =>
    controllerA().set(KEY, { value }, admin),
  ).catch((e: Error) => e.message);
  const errB = await inTenant(TENANT_B, () =>
    controllerB().set(KEY, { value }, admin),
  ).catch((e: Error) => e.message);
  expect(errB).toBe(errA);
  expect(errB).not.toContain(SENTINEL);
  expect(await stored(TENANT_B)).toBe(before);
  await expectZeroDiff();
  return errB;
}

describeGolden(
  'packet45-C system-settings.tracking-destination-secret golden',
  () => {
    beforeAll(async () => {
      golden = await bootGoldenDb();
      // eslint-disable-next-line no-console
      console.log(
        `[golden-packet45c] mode=${golden.mode} server=${golden.serverVersion}`,
      );
      const owner = new Client({ connectionString: golden.ownerUrl });
      try {
        await owner.connect();
        await owner.query(SCHEMA_SQL);
        await seed(owner, TENANT_A, SEEDED);
        await seed(owner, TENANT_B, SEEDED);
        await seed(
          owner,
          TENANT_C,
          JSON.stringify([dest({ accessToken: `${SENTINEL}-C` })]),
        );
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
        applicationName: 'ecomate-golden-packet45c',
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

    it('keep-stored + supplied + disabled: stored zero-diff, B redacted', async () => {
      const logLines: string[] = [];
      const spies = (['log', 'warn', 'error'] as const).map((m) =>
        jest
          .spyOn(console, m)
          .mockImplementation((...args: unknown[]) =>
            logLines.push(args.map(String).join(' ')),
          ),
      );
      try {
        const b = await setBoth(
          JSON.stringify([
            // empty token = keep stored sentinel
            dest({ label: 'A2' }),
            // supplied overwrite (write-only)
            dest({
              id: 'dest-b',
              label: 'B',
              pixelId: '222',
              accessToken: `${SENTINEL}-B-NEW`,
            }),
            // disabled, no token anywhere
            dest({ id: 'dest-c', label: 'C', pixelId: '333', enabled: false }),
          ]),
        );
        const redacted = JSON.parse(b.value);
        expect(
          redacted.map(
            (d: {
              id: string;
              accessToken: string;
              hasAccessToken: boolean;
            }) => [d.id, d.accessToken, d.hasAccessToken],
          ),
        ).toEqual([
          ['dest-a', '', true],
          ['dest-b', '', true],
          ['dest-c', '', false],
        ]);
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
      expect(logLines.join('\n')).not.toContain(SENTINEL);
      const storedB = await expectZeroDiff();
      const parsed = JSON.parse(storedB!);
      expect(parsed[0].accessToken).toBe(`${SENTINEL}-A`);
      expect(parsed[1].accessToken).toBe(`${SENTINEL}-B-NEW`);
      expect(parsed[2].accessToken).toBe('');
    });

    it('validation errors match Prisma, stored untouched', async () => {
      // new enabled destination, empty token, nothing stored
      await setBothError(
        JSON.stringify([dest({ id: 'dest-d', pixelId: '444' })]),
      );
      // malformed JSON
      await setBothError('not-json{');
      // non-array JSON
      await setBothError('{}');
      // duplicate id
      await setBothError(
        JSON.stringify([
          dest({ accessToken: `${SENTINEL}-X` }),
          dest({ accessToken: `${SENTINEL}-Y` }),
        ]),
      );
      // missing pixelId on a live destination
      await setBothError(
        JSON.stringify([dest({ pixelId: '', accessToken: `${SENTINEL}-X` })]),
      );
    });

    it('empty array, re-add, whitespace clear: stored zero-diff', async () => {
      const b1 = await setBoth('[]');
      expect(b1.value).toBe('[]');
      expect(await expectZeroDiff()).toBe('[]');

      await setBoth(JSON.stringify([dest({ accessToken: `${SENTINEL}-A2` })]));
      await expectZeroDiff();

      const b2 = await setBoth('   ');
      expect(b2.value).toBe('');
      expect(await expectZeroDiff()).toBe('');
    });

    it('stored duplicate/invalid entries: first token wins, zero-diff', async () => {
      await reseedBoth(
        JSON.stringify([
          dest({ accessToken: `${SENTINEL}-FIRST` }),
          dest({ label: 'dupe', accessToken: `${SENTINEL}-SECOND` }),
          { id: 'BAD ID!', accessToken: `${SENTINEL}-BAD` },
          'junk',
          dest({ id: 'dest-b', pixelId: '222', accessToken: 42 }),
        ]),
      );
      await setBoth(
        JSON.stringify([
          dest({}),
          dest({ id: 'dest-b', pixelId: '222', enabled: false }),
        ]),
      );
      const storedB = await expectZeroDiff();
      const parsed = JSON.parse(storedB!);
      expect(parsed[0].accessToken).toBe(`${SENTINEL}-FIRST`);
      expect(parsed[1].accessToken).toBe('');
    });

    it('malformed stored blob: no presence, supplied recovers', async () => {
      await reseedBoth('not-json{');
      await setBothError(JSON.stringify([dest({})]));
      await setBoth(
        JSON.stringify([dest({ accessToken: `${SENTINEL}-RECOVERED` })]),
      );
      const storedB = await expectZeroDiff();
      expect(JSON.parse(storedB!)[0].accessToken).toBe(`${SENTINEL}-RECOVERED`);
    });

    it('tenant C isolation: keep-stored touches C only', async () => {
      const beforeB = await stored(TENANT_B);
      const c = await inTenant(TENANT_C, () =>
        controllerB().set(
          KEY,
          { value: JSON.stringify([dest({ label: 'C2' })]) },
          admin,
        ),
      );
      drizzleResults.push(c);
      expect(JSON.stringify(c)).not.toContain(SENTINEL);
      const storedC = JSON.parse((await stored(TENANT_C))!);
      expect(storedC[0].accessToken).toBe(`${SENTINEL}-C`);
      expect(storedC[0].label).toBe('C2');
      expect(await stored(TENANT_B)).toBe(beforeB);
      expect(JSON.stringify(drizzleResults)).not.toContain(SENTINEL);
    });
  },
);
