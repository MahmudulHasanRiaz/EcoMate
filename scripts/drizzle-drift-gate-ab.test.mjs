// Run: node --test scripts/drizzle-drift-gate-ab.test.mjs
// Planted-violation proof for Gate A/B prep (packet 34 batch E):
// every violation class must be SEEN failing before the gate is trusted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyAllowlist,
  catalogSql,
  diffCatalog,
  indexDrift,
  parsePrismaIndexes,
  truncate63,
} from './drizzle-drift-gate-ab.mjs';

const SCHEMA = `
model Member {
  id             String @id
  organizationId String
  userId         String
  @@index([organizationId])
  @@index([organizationId, userId])
  @@map("member")
}
model User {
  id       String @id
  tenantId String @unique @map("tenant_id")
  email    String @unique(map: "user_email_key")
  // No @@index([tenantId]) here — comment must not declare.
  @@unique([tenantId, email], map: "user_tenant_email_key")
  @@index([email(ops: raw("gin_trgm_ops"))], type: Gin, map: "user_email_trgm_idx")
}
`;

test('parse: map names, field @map, comment @@index ignored', () => {
  const names = parsePrismaIndexes(SCHEMA).map((d) => d.name).sort();
  assert.deepEqual(names, [
    'User_tenant_id_key',
    'member_organizationId_idx',
    'member_organizationId_userId_idx',
    'user_email_key',
    'user_email_trgm_idx',
    'user_tenant_email_key',
  ]);
});

test('planted: declared index with no migration is missing', () => {
  const drift = indexDrift(SCHEMA, [
    'CREATE INDEX "member_organizationId_idx" ON "member"("organizationId");',
    'CREATE UNIQUE INDEX "User_tenant_id_key" ON "User"("tenant_id");',
    'CREATE UNIQUE INDEX "user_email_key" ON "User"("email");',
    'CREATE UNIQUE INDEX "user_tenant_email_key" ON "User"("tenant_id", "email");',
    'CREATE INDEX "user_email_trgm_idx" ON "User" USING GIN ("email" gin_trgm_ops);',
    'CREATE INDEX "sql_only_partial_idx" ON "User"("email") WHERE "email" IS NOT NULL;',
  ]);
  assert.deepEqual(
    drift.missing.map((m) => m.name),
    ['member_organizationId_userId_idx'],
  );
  assert.deepEqual(drift.sqlOnly, ['sql_only_partial_idx']);
});

test('truncate63 preserves _idx/_key suffix like Prisma', () => {
  const long =
    'CostingLot_tenant_id_productId_variantId_warehouseId_remainingQty_idx';
  const truncated = truncate63(long);
  assert.equal(truncated.length, 63);
  assert.ok(truncated.endsWith('_idx'));
  assert.equal(truncated, 'CostingLot_tenant_id_productId_variantId_warehouseId_remain_idx');
  assert.equal(truncate63('short_idx'), 'short_idx');
});

test('allowlist suppresses only with reason+owner+unexpired expiry', () => {
  const missing = [{ name: 'member_organizationId_userId_idx' }];
  const ok = applyAllowlist(
    missing,
    [
      {
        app: 'auth-service',
        name: 'member_organizationId_userId_idx',
        reason: 'adjudication pending',
        owner: 'Boss',
        expires: '2027-02-01',
      },
    ],
    'auth-service',
    new Date('2026-12-17'),
  );
  assert.equal(ok.remaining.length, 0);
  assert.equal(ok.suppressed.length, 1);
  assert.equal(ok.failures.length, 0);

  const expired = applyAllowlist(
    missing,
    [
      {
        app: 'auth-service',
        name: 'member_organizationId_userId_idx',
        reason: 'adjudication pending',
        owner: 'Boss',
        expires: '2026-01-01',
      },
    ],
    'auth-service',
    new Date('2026-12-17'),
  );
  assert.equal(expired.remaining.length, 1);
  assert.match(expired.failures[0], /allowlist expired/);

  const incomplete = applyAllowlist(
    missing,
    [{ name: 'member_organizationId_userId_idx' }],
    'auth-service',
    new Date('2026-12-17'),
  );
  assert.equal(incomplete.remaining.length, 1);
  assert.match(incomplete.failures[0], /missing name\/reason\/owner\/expires/);
});

const CATALOG = [
  { section: 'tables', key: 'public.Order', definition: 'r owner=app rls=true force=true acl=' },
  { section: 'policies', key: 'public.Order.tenant_isolation', definition: "ALL permissive=true roles=public qual=(tenant_id = current_setting('app.tenant_id'))" },
  { section: 'indexes', key: 'public.Order_tenant_id_idx', definition: 'CREATE INDEX "Order_tenant_id_idx" ON public."Order" ("tenant_id") valid=true ready=true' },
];

test('catalog-diff: identical catalogs pass, order-insensitive', () => {
  const { remaining, failures } = diffCatalog(CATALOG, [...CATALOG].reverse());
  assert.deepEqual(remaining, []);
  assert.deepEqual(failures, []);
});

test('planted: FORCE dropped, policy weakened, index dropped all fail', () => {
  const mutated = [
    { ...CATALOG[0], definition: 'r owner=app rls=true force=false acl=' },
    { ...CATALOG[1], definition: 'ALL permissive=true roles=public qual=true' },
    // index row removed entirely
  ];
  const { remaining } = diffCatalog(CATALOG, mutated);
  assert.deepEqual(
    remaining.map((d) => `${d.kind}:${d.section}:${d.key}`).sort(),
    [
      'changed:policies:public.Order.tenant_isolation',
      'changed:tables:public.Order',
      'removed:indexes:public.Order_tenant_id_idx',
    ],
  );
});

test('planted: grant widened (acl change) fails; added object fails', () => {
  const mutated = [
    { ...CATALOG[0], definition: 'r owner=app rls=true force=true acl={app=arwdDxtm/app,public=r/app}' },
    CATALOG[1],
    CATALOG[2],
    { section: 'tables', key: 'public.Sneaky', definition: 'r owner=app rls=false force=false acl=' },
  ];
  const { remaining } = diffCatalog(CATALOG, mutated);
  assert.equal(remaining.length, 2);
});

test('catalog-diff: reviewed equivalences canonicalise, others do not', () => {
  const a = [{ section: 'columns', key: 'public.T.c', definition: '1 timestamp notnull=true default=CURRENT_TIMESTAMP' }];
  const b = [{ section: 'columns', key: 'public.T.c', definition: '1 timestamp notnull=true default=now()' }];
  assert.deepEqual(diffCatalog(a, b).remaining, []);
  const c = [{ section: 'columns', key: 'public.T.c', definition: '1 timestamp notnull=false default=now()' }];
  assert.equal(diffCatalog(a, c).remaining.length, 1);
});

test('catalog-diff allowlist: expired entry fails even if diff suppressed', () => {
  const mutated = [{ ...CATALOG[0], definition: 'r owner=app rls=true force=false acl=' }, CATALOG[1], CATALOG[2]];
  const { remaining, failures } = diffCatalog(
    CATALOG,
    mutated,
    [{ section: 'tables', key: 'public.Order', reason: 'x', owner: 'y', expires: '2020-01-01' }],
    new Date('2026-12-17'),
  );
  assert.equal(remaining.length, 1);
  assert.match(failures[0], /allowlist expired/);
});

test('catalog-sql covers FORCE, policies, ACLs, triggers, enums', () => {
  const sql = catalogSql();
  for (const needle of [
    'relforcerowsecurity',
    'pg_policy',
    'relacl',
    'pg_trigger',
    'pg_enum',
    'pg_default_acl',
    'rolbypassrls',
    'pg_get_indexdef',
    'pg_get_constraintdef',
    // 41H: no system-catalog pollution, PUBLIC role, deferred flag.
    "'pg_toast'",
    "CASE WHEN r = 0 THEN 'public'",
    'condeferred',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 35 batch E: generate-diff + scratch-pg helpers ---------------
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  diffTrees,
  generateDiff,
  generateDiffPrereqs,
  hashTree,
  listMigrations,
  rlsViolations,
} from './drizzle-drift-gate-ab.mjs';

function fixtureApp() {
  const root = mkdtempSync(join(tmpdir(), 'drift35e-'));
  const app = join(root, 'apps', 'backend');
  mkdirSync(join(app, 'drizzle', 'meta'), { recursive: true });
  mkdirSync(join(app, 'src', 'database', 'schema'), { recursive: true });
  writeFileSync(join(app, 'drizzle.config.ts'), 'export default {};');
  writeFileSync(join(app, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
  writeFileSync(join(app, 'drizzle', '0000_init.sql'), 'CREATE TABLE t (id text);');
  writeFileSync(join(app, 'src', 'database', 'schema', 't.ts'), 'export const t = 1;');
  return root;
}

test('generate-diff: missing prerequisites are NOT-READY, never pass', () => {
  const root = mkdtempSync(join(tmpdir(), 'drift35e-empty-'));
  const pre = generateDiffPrereqs(root, 'backend');
  // config + journal + schema entrypoint + kit (packet 37H)
  assert.equal(pre.missing.length, 4);
  const result = generateDiff(root, 'backend');
  assert.equal(result.status, 'not-ready');
});

test('generate-diff planted: kit writing a new migration is DRIFT', () => {
  const root = fixtureApp();
  const result = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => 'drizzle-kit 0.31.11',
    runKit: (kit, cwd) =>
      writeFileSync(join(cwd, 'drizzle', '0001_new.sql'), 'ALTER TABLE t ADD c text;'),
  });
  assert.equal(result.status, 'diff');
  assert.deepEqual(result.diff.added, ['0001_new.sql']);
});

test('generate-diff: no-op kit passes; wrong kit version errors (DEC-23)', () => {
  const root = fixtureApp();
  const ok = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => '0.31.11',
    runKit: () => {},
  });
  assert.equal(ok.status, 'pass');
  const bad = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => '1.0.0-rc.6',
    runKit: () => {},
  });
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /DEC-23/);
});

test('hashTree/diffTrees: changed and removed files detected', () => {
  const root = fixtureApp();
  const before = hashTree(join(root, 'apps', 'backend', 'drizzle'));
  writeFileSync(join(root, 'apps', 'backend', 'drizzle', '0000_init.sql'), 'changed');
  const after = hashTree(join(root, 'apps', 'backend', 'drizzle'));
  assert.deepEqual(diffTrees(before, after).changed, ['0000_init.sql']);
  assert.deepEqual(diffTrees(after, {}).removed.sort(), [
    '0000_init.sql',
    'meta/_journal.json',
  ]);
});

const CANONICAL_POLICY =
  '* permissive=true roles=["public"] ' +
  "qual=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) " +
  "check=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)";

test('rlsViolations planted: unforced tenant table fails, forced passes', () => {
  const rows = [
    { section: 'columns', key: 'public.Order.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.Order', definition: 'r owner=x rls=true force=false acl=' },
    { section: 'policies', key: 'public.Order.tenant_isolation', definition: CANONICAL_POLICY },
    { section: 'columns', key: 'public.Brand.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.Brand', definition: 'r owner=x rls=true force=true acl=' },
    { section: 'policies', key: 'public.Brand.tenant_isolation', definition: CANONICAL_POLICY },
    { section: 'columns', key: 'public.MarketingPlatform.id', definition: '1 text' },
  ];
  assert.deepEqual(rlsViolations(rows), ['public.Order: RLS not FORCED']);
});

test('listMigrations: name order, only dirs with migration.sql', () => {
  const root = mkdtempSync(join(tmpdir(), 'drift35e-mig-'));
  const mig = join(root, 'apps', 'backend', 'prisma', 'migrations');
  mkdirSync(join(mig, '0002_b'), { recursive: true });
  mkdirSync(join(mig, '0001_a'), { recursive: true });
  mkdirSync(join(mig, 'notes'), { recursive: true });
  writeFileSync(join(mig, '0002_b', 'migration.sql'), 'SELECT 2;');
  writeFileSync(join(mig, '0001_a', 'migration.sql'), 'SELECT 1;');
  assert.deepEqual(
    listMigrations(root, 'backend').map((m) => m.name),
    ['0001_a', '0002_b'],
  );
});

// --- Packet 37 batch H: adoption inventory + prereq hardening -------------
import { existsSync as fsExists } from 'node:fs';
import {
  adoptionReport,
  columnCoverage,
  customSqlInventory,
  parseDrizzleColumns,
  parseDrizzleSchema,
  parsePrismaColumns,
  parsePrismaModels,
} from './drizzle-drift-gate-ab.mjs';

test('adoption: name coverage counted, missing/extra named, comments cannot fake', () => {
  const prisma = parsePrismaModels(`
model Brand {
  id String @id
}
model Member {
  id String @id
  @@map("member")
}
enum Role {
  A
  B
}
`);
  assert.deepEqual(prisma.models.map((m) => m.table), ['Brand', 'member']);
  assert.deepEqual(prisma.enums, ['Role']);
  const drizzle = parseDrizzleSchema([
    "export const brand = pgTable('Brand', {});\n// pgTable('member', {}) commented out\n" +
      "export const ghost = pgTable('Ghost', {});\nexport const r = pgEnum('Role', ['A']);",
  ]);
  assert.deepEqual(drizzle.tables, ['Brand', 'Ghost']);
  assert.deepEqual(drizzle.enums, ['Role']);
});

test('adoption planted: partial schema + missing prereqs reported per app', () => {
  const root = mkdtempSync(join(tmpdir(), 'drift37h-'));
  const app = join(root, 'apps', 'backend');
  mkdirSync(join(app, 'prisma', 'migrations', '0001_a'), { recursive: true });
  mkdirSync(join(app, 'src', 'database', 'schema'), { recursive: true });
  writeFileSync(join(app, 'prisma', 'schema.prisma'),
    'model Brand {\n  id String @id\n}\nmodel Order {\n  id String @id\n}\n');
  writeFileSync(join(app, 'src', 'database', 'schema', 'brand.ts'),
    "export const brand = pgTable('Brand', {});");
  writeFileSync(join(app, 'prisma', 'migrations', '0001_a', 'migration.sql'),
    'ALTER TABLE "Brand" FORCE ROW LEVEL SECURITY;\n' +
    '-- CREATE INDEX "fake_idx" ON "Brand" ("id") WHERE true;\n' +
    'CREATE UNIQUE INDEX "real_partial" ON "Brand" ("id") WHERE "id" IS NOT NULL;\n' +
    'CREATE TABLE "X" (n int, CONSTRAINT "X_n_check" CHECK (n > 0));');
  const report = adoptionReport(root);
  assert.equal(report.backend.coveredTables, 1);
  assert.deepEqual(report.backend.missingTables, ['Order']);
  // Name-covered but column-empty table must not look equivalent.
  assert.equal(report.backend.coveredColumns, 0);
  assert.deepEqual(report.backend.missingColumns, ['Brand.id']);
  assert.equal(report.backend.customSql.forceRls, 1);
  assert.equal(report.backend.customSql.partialIndexes, 1); // comment fake excluded
  assert.equal(report.backend.customSql.checkConstraints, 1);
  assert.equal(report.backend.missingPrereqs.length, 3); // config+journal+kit, schema present
  // platform/auth absent entirely: schema entrypoint is a named prereq
  assert.ok(report['platform-api'].missingPrereqs.some((m) => m.includes('src/database/schema')));
  assert.ok(report['auth-service'].missingPrereqs.some((m) => m.includes('src/database/schema.ts')));
});

test('column coverage: helpers, list-nullable, planted missing/mismatch seen', () => {
  const prisma = parsePrismaColumns(`
model Tag {
  tenantId String @map("tenant_id") @db.Uuid
  id String @id
  name String
  labels String[]
  note String?
  owner Owner? @relation(fields: [id], references: [id])
}
model Owner {
  id String @id
}
`);
  assert.deepEqual(prisma.Tag.map((c) => c.column),
    ['tenant_id', 'id', 'name', 'labels', 'note']); // relation excluded
  const drizzle = parseDrizzleColumns([`
// migrations/* in a line comment must not eat the schema below
const tenantIdColumn = () => uuid('tenant_id').notNull();
const ts = (name) => timestamp(name, { precision: 3 });
export const tag = pgTable('Tag', {
  tenantId: tenantIdColumn(),
  id: text('id').primaryKey(),
  name: integer('name').notNull(),
  labels: text('labels').array().notNull(),
  ghost: text('ghost'),
});
`]);
  const cov = columnCoverage(prisma, drizzle);
  assert.equal(cov.prismaColumns, 6);
  assert.equal(cov.coveredColumns, 4);
  assert.deepEqual(cov.missingColumns, ['Tag.note']);
  assert.deepEqual(cov.extraColumns, ['Tag.ghost']);
  assert.ok(cov.mismatches.some((m) => m.includes('Tag.name')));
  // List nullability is history-dependent (Packet 39D): not flagged here.
  assert.ok(!cov.mismatches.some((m) => m.includes('Tag.labels')));
  assert.ok(!cov.mismatches.some((m) => m.includes('tenant_id')));
});

test('customSqlInventory: history classes counted distinctly', () => {
  const inv = customSqlInventory([
    'CREATE TRIGGER "tenant_id_guard" BEFORE INSERT ON "A" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();' +
    'CREATE TRIGGER "tenant_id_guard" BEFORE INSERT ON "B" FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id();' +
    'CREATE OR REPLACE FUNCTION public."enforce_tenant_id"() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$;' +
    'CREATE EXTENSION IF NOT EXISTS pg_trgm; GRANT SELECT ON "A" TO app;' +
    'CREATE OR REPLACE VIEW rls_coverage AS SELECT 1;',
  ]);
  assert.equal(inv.createTrigger, 2);
  assert.equal(inv.triggerNames, 1);
  assert.equal(inv.functionNames, 1);
  assert.equal(inv.extensions, 1);
  assert.equal(inv.grants, 1);
  assert.equal(inv.views, 1);
});

test('generate-diff: kit version exact-token, 0.31.110 is not the pin', () => {
  const root = fixtureApp();
  const bad = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => 'drizzle-kit 0.31.110',
    runKit: () => {},
  });
  assert.equal(bad.status, 'error');
  assert.match(bad.error, /DEC-23/);
});

test('generate-diff: auth schema.ts entrypoint is copied to scratch', () => {
  const root = mkdtempSync(join(tmpdir(), 'drift37h-auth-'));
  const app = join(root, 'apps', 'auth-service');
  mkdirSync(join(app, 'drizzle', 'meta'), { recursive: true });
  mkdirSync(join(app, 'src', 'database'), { recursive: true });
  writeFileSync(join(app, 'drizzle.config.ts'), 'export default {};');
  writeFileSync(join(app, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
  writeFileSync(join(app, 'src', 'database', 'schema.ts'), 'export const user = 1;');
  let sawSchema = false;
  const result = generateDiff(root, 'auth-service', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => '0.31.11',
    runKit: (kit, cwd) => {
      sawSchema = fsExists(join(cwd, 'src', 'database', 'schema.ts'));
    },
  });
  assert.equal(result.status, 'pass');
  assert.equal(sawSchema, true);
});

// --- Packet 40 batch C: drizzle-kit config prep (flag OFF) ---------------
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync as readF } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PREP_CONFIGS = {
  backend: './src/database/schema/*.ts',
  'platform-api': './src/database/schema/*.ts',
  'auth-service': './src/database/schema.ts',
};

function loadPrepConfig(app, envValue) {
  const env = { ...process.env };
  delete env.ECOMATE_DRIZZLE_KIT_ADOPTION;
  if (envValue !== undefined) env.ECOMATE_DRIZZLE_KIT_ADOPTION = envValue;
  return spawnSync(process.execPath, ['-e',
    `import(${JSON.stringify(join(REPO, 'apps', app, 'drizzle.config.mjs'))})` +
    '.then(m=>console.log(JSON.stringify(m.default)))' +
    '.catch(e=>{console.error(e.message);process.exit(1)})',
  ], { encoding: 'utf8', env });
}

test('40C prep configs: OFF by default, per-app opt-in, no credentials', () => {
  for (const [app, schema] of Object.entries(PREP_CONFIGS)) {
    const off = loadPrepConfig(app);
    assert.equal(off.status, 1, `${app} config must throw while flag OFF`);
    assert.match(off.stderr, /Boss-gated per DB and OFF/);
    const wrongApp = loadPrepConfig(app, 'some-other-app');
    assert.equal(wrongApp.status, 1, `${app} config must reject other-app opt-in`);
    const on = loadPrepConfig(app, app);
    assert.equal(on.status, 0, on.stderr);
    const cfg = JSON.parse(on.stdout);
    assert.equal(cfg.dialect, 'postgresql');
    assert.equal(cfg.schema, schema);
    assert.equal(cfg.out, './drizzle');
    assert.ok(!('dbCredentials' in cfg), 'no live-DB credentials in prep config');
    // No drizzle-kit import: app builds never resolve the absent kit.
    assert.ok(!readF(join(REPO, 'apps', app, 'drizzle.config.mjs'), 'utf8')
      .includes("from 'drizzle-kit'"));
  }
});

test('40C planted: real prep config + journal, fake kit writes migration = DRIFT', () => {
  const root = mkdtempSync(join(tmpdir(), 'drift40c-'));
  const app = join(root, 'apps', 'platform-api');
  mkdirSync(join(app, 'drizzle', 'meta'), { recursive: true });
  mkdirSync(join(app, 'src', 'database', 'schema'), { recursive: true });
  copyFileSync(join(REPO, 'apps/platform-api/drizzle.config.mjs'),
    join(app, 'drizzle.config.mjs'));
  writeFileSync(join(app, 'drizzle', 'meta', '_journal.json'), '{"entries":[]}');
  writeFileSync(join(app, 'src', 'database', 'schema', 'gate-a-tables-a-c.ts'),
    'export const tenant = 1;');
  // Config prereq satisfied by the prep file; journal+schema present.
  assert.deepEqual(generateDiffPrereqs(root, 'platform-api', { kit: '/fake/kit' }).missing, []);
  const drift = generateDiff(root, 'platform-api', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => 'drizzle-kit 0.31.11',
    runKit: (kit, cwd) =>
      writeFileSync(join(cwd, 'drizzle', '0000_planted.sql'), 'CREATE TABLE x (id text);'),
  });
  assert.equal(drift.status, 'diff');
  assert.deepEqual(drift.diff.added, ['0000_planted.sql']);
  const clean = generateDiff(root, 'platform-api', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => 'drizzle-kit 0.31.11',
    runKit: () => {},
  });
  assert.equal(clean.status, 'pass');
});

// --- Packet 42 batch H: catalog duplicate/query hardening ----------------
test('42H planted: duplicate catalog rows throw; queries schema-scoped', () => {
  const rows = [{ section: 'tables', key: 'public.Brand', definition: 'r' }];
  assert.throws(() => diffCatalog(rows, [...rows, ...rows]),
    /duplicate catalog row/);
  assert.throws(() => diffCatalog([...rows, ...rows], rows),
    /duplicate catalog row/);
  const sql = catalogSql();
  // Enums schema-qualified + namespace-filtered (same-name enums in two
  // schemas previously merged into one key); policies/triggers exclude
  // system schemas like constraints/indexes already did (41H).
  assert.ok(sql.includes("n.nspname || '.' || t.typname AS key"));
  assert.ok(sql.includes('GROUP BY n.nspname, t.typname'));
  assert.equal(
    (sql.match(/NOT IN \('pg_catalog', 'information_schema', 'pg_toast'\)/g) ?? []).length,
    16); // 43H: + schemas; 44H: + types; 46H: + rules/collations; 47H: + operators/opclasses; 48H: + text_search x4; 49H: + conversions
  // default_acl key carries the schema (role+objtype alone collided).
  assert.ok(sql.includes('defaclnamespace'));
});

// --- Packet 43 batch H: catalog surface that diffed equal before ----------
test('43H planted: catalog queries dump enabled/memberships/collation/JSON', () => {
  const sql = catalogSql();
  for (const needle of [
    // Disabled trigger: pg_get_triggerdef alone omits tgenabled/args.
    'tgenabled', 'tgnargs',
    // Role memberships + schemas were absent entirely.
    'pg_auth_members', 'inherit_option', 'pg_namespace',
    // Column collation, function lang/kind/rettype, extension schema.
    'attcollation', 'prokind', 'prorettype', 'extnamespace',
    // Enum labels / policy roles as JSON (comma ambiguity closed).
    'jsonb_agg(e.enumlabel', 'jsonb_agg(',
    // Foreign tables included so the verifier can fail on them.
    "'r', 'p', 'v', 'm', 'S', 'f'",
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
  // Catalog-diff sees a disabled trigger / membership change as a diff.
  const base = [
    { section: 'triggers', key: 'public.Brand.updated_at_touch',
      definition: 'CREATE TRIGGER ... enabled=O args=0' },
    { section: 'role_members', key: 'pg_monitor->ecomate_app',
      definition: 'grantor=postgres admin=false inherit=true set=true' },
  ];
  const disabled = base.map((r) => r.section === 'triggers'
    ? { ...r, definition: r.definition.replace('enabled=O', 'enabled=D') } : r);
  assert.equal(diffCatalog(base, disabled).remaining.length, 1);
  const granted = base.map((r) => r.section === 'role_members'
    ? { ...r, definition: r.definition.replace('admin=false', 'admin=true') } : r);
  assert.equal(diffCatalog(base, granted).remaining.length, 1);
});

// --- Packet 44 batch H: allowlist expiry, live index set, catalog surface
test('44H planted: unparseable allowlist expiry fails closed, pinned diff exact', () => {
  const base = [{ section: 'tables', key: 'public.Brand', definition: 'r' }];
  const changed = [{ section: 'tables', key: 'public.Brand', definition: 'p' }];
  // expires='never' -> Invalid Date -> suppressed forever before.
  const never = diffCatalog(base, changed, [{
    section: 'tables', key: 'public.Brand', reason: 'r', owner: 'o',
    expires: 'never',
  }]);
  assert.equal(never.remaining.length, 1);
  assert.ok(never.failures.some((f) => f.includes('unparseable')));
  const badDay = diffCatalog(base, changed, [{
    section: 'tables', key: 'public.Brand', reason: 'r', owner: 'o',
    expires: '2027-02-30',
  }]);
  assert.equal(badDay.remaining.length, 1);
  // Pinned from/to suppresses only that exact diff.
  const pinned = {
    section: 'tables', key: 'public.Brand', reason: 'r', owner: 'o',
    expires: '2999-01-01', kind: 'changed', from: 'r', to: 'p',
  };
  assert.equal(diffCatalog(base, changed, [pinned]).remaining.length, 0);
  const driftedFurther = [{ section: 'tables', key: 'public.Brand', definition: 'f' }];
  assert.equal(diffCatalog(base, driftedFurther, [pinned]).remaining.length, 1);
  // applyAllowlist: unparseable expiry is a failure, not silence.
  const applied = applyAllowlist([{ name: 'x_idx' }], [{
    name: 'x_idx', reason: 'r', owner: 'o', expires: 'never',
  }], 'backend');
  assert.equal(applied.remaining.length, 1);
  assert.ok(applied.failures.some((f) => f.includes('unparseable')));
});

test('44H planted: created-then-dropped index is missing; comment cannot create', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  // Created then dropped in a later migration: counted present before.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX "m_id_idx" ON "m"(id);',
    'DROP INDEX "m_id_idx";',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Comment/string text mentioning CREATE INDEX is not creation.
  assert.deepEqual(indexDrift(schema, [
    '-- CREATE INDEX "m_id_idx" ON "m"(id);',
    "SELECT 'CREATE INDEX \"m_id_idx\"';",
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Drop-then-recreate (schema-qualified + unquoted) is live again.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX "m_id_idx" ON "m"(id); DROP INDEX public."m_id_idx";',
    'CREATE INDEX m_id_idx ON public.m(id);',
  ]).missing, []);
  // Rename moves the live name; DROP CONSTRAINT removes a unique.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX old_idx ON m(id); ALTER INDEX old_idx RENAME TO "m_id_idx";',
  ]).missing, []);
  assert.deepEqual(indexDrift(schema, [
    'ALTER TABLE m ADD CONSTRAINT "m_id_idx" UNIQUE(id);',
    'ALTER TABLE m DROP CONSTRAINT "m_id_idx";',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Catalog surface needles: viewdef/seq/role/function/types/event triggers.
  const sql = catalogSql();
  for (const needle of [
    'pg_get_viewdef', 'pg_sequences', 'relpersistence', 'reloptions',
    'relreplident', 'attstorage', 'attcompression', 'rolreplication',
    'rolcreatedb', 'rolconnlimit', 'proisstrict', 'proparallel',
    'pg_get_function_arguments', 'pg_event_trigger', 'pg_range',
    'contypid',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 45 batch H: literal fidelity, stale allowlist, SQL scanner
test('45H planted: literal whitespace/CURRENT_TIMESTAMP differ; stale allowlist fails', () => {
  const row = (definition) => [{ section: 'checks', key: 'public.T.c', definition }];
  // Whitespace inside a literal is data (collapsed equal before).
  assert.equal(diffCatalog(
    row("CHECK ((x <> 'a  b'::text))"), row("CHECK ((x <> 'a b'::text))"),
  ).remaining.length, 1);
  // A literal 'CURRENT_TIMESTAMP' is not the now() function.
  assert.equal(diffCatalog(
    row("default='CURRENT_TIMESTAMP'::text"), row("default='now()'::text"),
  ).remaining.length, 1);
  // Reviewed equivalences still canonicalise outside literals.
  assert.deepEqual(diffCatalog(
    row('default=CURRENT_TIMESTAMP'), row('default=now()')).remaining, []);
  assert.deepEqual(diffCatalog(
    row("default='{}'::jsonb"), row("default='{}'")).remaining, []);
  assert.deepEqual(diffCatalog(
    row("default='{}'::text[]"), row('default=ARRAY[]::text[]')).remaining, []);
  // The same token text inside a larger literal is data, not a cast.
  assert.equal(diffCatalog(
    row("default='x ''{}''::jsonb y'::text"),
    row("default='x ''{}'' y'::text"),
  ).remaining.length, 1);
  // Stale allowlist entry (diff fixed / typo) fails, never silent.
  const stale = diffCatalog(row('r'), row('r'), [{
    section: 'checks', key: 'public.T.c', reason: 'r', owner: 'o',
    expires: '2999-01-01',
  }]);
  assert.equal(stale.remaining.length, 0);
  assert.ok(stale.failures.some((f) => f.includes('stale')));
  const staleIndex = applyAllowlist([], [{
    app: 'backend', name: 'gone_idx', reason: 'r', owner: 'o',
    expires: '2999-01-01',
  }], 'backend');
  assert.ok(staleIndex.failures.some((f) => f.includes('stale')));
  // Other-app entries are not judged by this app's call (scanRoot).
  const otherApp = applyAllowlist([], [{
    app: 'auth-service', name: 'gone_idx', reason: 'r', owner: 'o',
    expires: '2999-01-01',
  }], 'backend');
  assert.deepEqual(otherApp.failures, []);
});

test('45H planted: dollar-quote/nested-comment cannot create; DROP TABLE kills indexes', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  // CREATE INDEX inside a function body / nested comment / E-string
  // is text, not DDL (each counted as creation before).
  for (const fake of [
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN CREATE INDEX "m_id_idx" ON m(id); END; $$;',
    '/* outer /* inner */ CREATE INDEX "m_id_idx" ON m(id); */',
    String.raw`SELECT E'it\'s CREATE INDEX "m_id_idx" ON m(id)';`,
    'DO $body$ BEGIN EXECUTE \'CREATE INDEX "m_id_idx" ON m(id)\'; END $body$;',
  ]) {
    assert.deepEqual(indexDrift(schema, [fake]).missing.map((x) => x.name),
      ['m_id_idx'], fake);
  }
  // Created, then its table dropped: no longer present.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX "m_id_idx" ON public.m(id);',
    'DROP TABLE IF EXISTS public.m;',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Drop + recreate without the index stays missing; with it, live.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX "m_id_idx" ON m(id); DROP TABLE m; CREATE TABLE m (id text);',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // 51H: inline UNIQUE constraint registers -- against a declared
  // @@unique (kind must match now; @@index + UNIQUE is missing).
  assert.deepEqual(indexDrift(
    'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}', [
      'CREATE TABLE m (id text, CONSTRAINT "m_id_key" UNIQUE(id));',
    ]).missing, []);
  // Table rename moves ownership; dropping the new name kills it.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX "m_id_idx" ON m(id); ALTER TABLE m RENAME TO m2;',
    'DROP TABLE m2;',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Catalog surface needles: owners/tablespace/partition/publications.
  const sql = catalogSql();
  for (const needle of [
    'extowner', 'evtowner', 'typowner', 'reltablespace',
    'relispartition', 'relpartbound', 'attstattarget', 'attoptions',
    'connoinherit', 'indisclustered', 'tgoldtable', 'prosupport',
    'pg_publication', 'pg_statistic_ext', 'seq_ownedby',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 46 batch H: RLS policy shape, DROP INDEX list, kit outside-write
import { symlinkSync } from 'node:fs';
test('46H planted: weakened tenant_isolation policy fails RLS assertion', () => {
  const rowsFor = (policy, relkind = 'r') => [
    { section: 'columns', key: 'public.Order.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.Order',
      definition: `${relkind} owner=x rls=true force=true acl=` },
    { section: 'policies', key: 'public.Order.tenant_isolation', definition: policy },
  ];
  assert.deepEqual(rlsViolations(rowsFor(CANONICAL_POLICY)), []);
  // Each passed by name alone before.
  for (const weakened of [
    CANONICAL_POLICY.replace(/qual=\(tenant_id[^)]*\)/, 'qual=true'),
    CANONICAL_POLICY.replace('permissive=true', 'permissive=false'),
    CANONICAL_POLICY.replace(/^\* /, 'r '),
    CANONICAL_POLICY.replace('roles=["public"]', 'roles=["ecomate_app"]'),
    CANONICAL_POLICY.replace(/ check=.*$/, ' check='),
    'ALL',
  ]) {
    assert.ok(rlsViolations(rowsFor(weakened))
      .some((v) => v.includes('policy shape weakened')), weakened);
  }
  // A view carrying tenant_id is not a tenant table (false-failed before).
  assert.deepEqual(rlsViolations([
    { section: 'columns', key: 'public.tenant_view.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.tenant_view',
      definition: 'v owner=x rls=false force=false acl=' },
  ]), []);
});

test('46H planted: DROP INDEX list, unnamed CREATE, kit outside-write fail', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  // DROP INDEX name list: only the first name was removed before.
  assert.deepEqual(indexDrift(schema, [
    'CREATE INDEX other_idx ON m(id); CREATE INDEX "m_id_idx" ON m(id);',
    'DROP INDEX IF EXISTS other_idx, public."m_id_idx";',
  ]).missing.map((x) => x.name), ['m_id_idx']);
  // Unnamed CREATE INDEX registered a live index named "on" before.
  const onSchema = 'model M {\n  id String @id\n  @@index([id], map: "on")\n  @@map("m")\n}';
  assert.deepEqual(indexDrift(onSchema, [
    'CREATE INDEX ON m(id);',
  ]).missing.map((x) => x.name), ['on']);
  // Kit writing outside the out dir (config out elsewhere) passed before.
  const root = fixtureApp();
  const outside = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => '0.31.11',
    runKit: (kit, cwd) => {
      mkdirSync(join(cwd, 'elsewhere'), { recursive: true });
      writeFileSync(join(cwd, 'elsewhere', '0001_new.sql'), 'ALTER TABLE t ADD c text;');
    },
  });
  assert.equal(outside.status, 'diff');
  assert.deepEqual(outside.outside.added, ['elsewhere/0001_new.sql']);
  const mutated = generateDiff(root, 'backend', {
    kit: '/fake/drizzle-kit',
    kitVersion: () => '0.31.11',
    runKit: (kit, cwd) =>
      writeFileSync(join(cwd, 'drizzle.config.ts'), 'export default { out: "x" };'),
  });
  assert.equal(mutated.status, 'diff');
  assert.deepEqual(mutated.outside.changed, ['drizzle.config.ts']);
  // A migration file replaced by a symlink was invisible to hashTree.
  const linkRoot = fixtureApp();
  const migDir = join(linkRoot, 'apps', 'backend', 'drizzle');
  symlinkSync('0000_init.sql', join(migDir, '0001_link.sql'));
  const linkBefore = hashTree(migDir);
  assert.ok('0001_link.sql' in linkBefore);
  // Catalog surface needles: tgargs values, sqlbody, enum ACL,
  // publication schemas, rules, collations, matview populated.
  const sql = catalogSql();
  for (const needle of [
    'encode(t.tgargs', 'prosqlbody', 'proretset', 'typacl',
    'pg_publication_namespace', 'pg_rewrite', 'pg_collation',
    'relispopulated',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 47 batch H: PG identifier semantics, vacuous-pass closure ---
import { scanRoot, scratchPg } from './drizzle-drift-gate-ab.mjs';
import { existingExports, generate } from './generate-gate-a-schema.mjs';

test('47H planted: schema/case/truncation identifier semantics; allowlist app/dup', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing.map((x) => x.name);
  // Non-public create/drop acted on the public index before.
  assert.deepEqual(missing(['CREATE INDEX other."m_id_idx" ON other.m(id);']), ['m_id_idx']);
  assert.deepEqual(missing(['CREATE INDEX "m_id_idx" ON other.m(id);']), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP INDEX other."m_id_idx";',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP TABLE other.m;',
  ]), []);
  // Unquoted identifiers fold to lower case in PG: this DROP removes
  // m_id_idx (it stayed live before -- false pass).
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON m(id); DROP INDEX M_ID_IDX;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON m(id); ALTER INDEX M_ID_IDX RENAME TO other_idx;',
  ]), ['m_id_idx']);
  // >63-byte names plain-truncate in PG (create and drop alike).
  const longName = 'a'.repeat(65);
  const longSchema = `model M {\n  id String @id\n  @@index([id], map: "${longName}")\n  @@map("m")\n}`;
  assert.deepEqual(indexDrift(longSchema, [
    `CREATE INDEX "${longName}" ON m(id);`,
  ]).missing, []);
  assert.deepEqual(indexDrift(longSchema, [
    `CREATE INDEX "${longName}" ON m(id); DROP INDEX "${longName}";`,
  ]).missing.map((x) => x.name), ['a'.repeat(63)]);
  // Bare ADD/DROP CONSTRAINT inherits the ALTER TABLE schema.
  // (51H: declared @@unique so kind matches the UNIQUE vehicle.)
  const uniqMissing = (sql) => indexDrift(
    'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}',
    sql).missing.map((x) => x.name);
  assert.deepEqual(uniqMissing([
    'ALTER TABLE other.m ADD CONSTRAINT x UNIQUE(id), ADD CONSTRAINT "m_id_key" UNIQUE(id);',
  ]), ['m_id_key']);
  assert.deepEqual(uniqMissing([
    'ALTER TABLE public.m ADD CONSTRAINT x UNIQUE(id), ADD CONSTRAINT "m_id_key" UNIQUE(id);',
  ]), []);
  assert.deepEqual(uniqMissing([
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE(id);',
    'ALTER TABLE other.m DROP CONSTRAINT "m_id_key";',
  ]), []);
  // Unknown-app and duplicate allowlist entries sat silent before.
  const typo = applyAllowlist([], [{
    app: 'backnd', name: 'gone_idx', reason: 'r', owner: 'o',
    expires: '2999-01-01',
  }], 'backend');
  assert.ok(typo.failures.some((f) => f.includes('unknown app')));
  const entry = {
    app: 'backend', name: 'x_idx', reason: 'r', owner: 'o', expires: '2999-01-01',
  };
  const dup = applyAllowlist([{ name: 'x_idx' }], [entry, { ...entry }], 'backend');
  assert.ok(dup.failures.some((f) => f.includes('duplicate')));
  const catEntry = {
    section: 'tables', key: 'public.Brand', reason: 'r', owner: 'o',
    expires: '2999-01-01',
  };
  const catDup = diffCatalog(
    [{ section: 'tables', key: 'public.Brand', definition: 'r' }],
    [{ section: 'tables', key: 'public.Brand', definition: 'p' }],
    [catEntry, { ...catEntry }]);
  assert.ok(catDup.failures.some((f) => f.includes('duplicate')));
  // Missing Prisma schema: scanRoot passed vacuously before.
  const emptyRoot = mkdtempSync(join(tmpdir(), 'drift47h-empty-'));
  assert.equal(scanRoot(emptyRoot, []).failures.length, 3);
});

test('47H planted: vacuous scratch-pg, RLS scope, prototype keys, comment fakes', async () => {
  const emptyRoot = mkdtempSync(join(tmpdir(), 'drift47h-scratch-'));
  assert.equal((await scratchPg(emptyRoot, 'backnd')).status, 'not-ready');
  assert.equal((await scratchPg(emptyRoot, 'backend')).status, 'not-ready');
  // Migration folder without migration.sql: history hole, not a skip.
  const mig = join(emptyRoot, 'apps', 'backend', 'prisma', 'migrations');
  mkdirSync(join(mig, '0001_a'), { recursive: true });
  mkdirSync(join(mig, '0002_hole'), { recursive: true });
  writeFileSync(join(mig, '0001_a', 'migration.sql'), 'SELECT 1;');
  const hole = await scratchPg(emptyRoot, 'backend');
  assert.equal(hole.status, 'fail');
  assert.equal(hole.failures[0].name, '0002_hole');
  // Non-public tenant table without RLS passed before.
  const otherSchema = rlsViolations([
    { section: 'columns', key: 'other.Order.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'other.Order',
      definition: 'r owner=x rls=false force=false acl=' },
  ]);
  assert.ok(otherSchema.some((v) => v.includes('other.Order: RLS not ENABLED')));
  assert.ok(otherSchema.some((v) => v.includes('other.Order: no tenant_isolation')));
  // Duplicate policy row hid the weakened one (Map last-wins).
  const dupPolicy = rlsViolations([
    { section: 'columns', key: 'public.Order.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.Order',
      definition: 'r owner=x rls=true force=true acl=' },
    { section: 'policies', key: 'public.Order.tenant_isolation',
      definition: CANONICAL_POLICY.replace(/qual=\(tenant_id[^)]*\)/, 'qual=true') },
    { section: 'policies', key: 'public.Order.tenant_isolation',
      definition: CANONICAL_POLICY },
  ]);
  assert.ok(dupPolicy.some((v) => v.includes('duplicate catalog row')));
  // acl text cannot satisfy rls=/force=.
  const aclFake = rlsViolations([
    { section: 'columns', key: 'public.Order.tenant_id', definition: '1 uuid' },
    { section: 'tables', key: 'public.Order',
      definition: 'r owner=x rls=false force=false acl={rls=true force=true}' },
    { section: 'policies', key: 'public.Order.tenant_isolation',
      definition: CANONICAL_POLICY },
  ]);
  assert.equal(aclFake.length, 2);
  // Prototype-named files were invisible to hashTree/diffTrees.
  const root = fixtureApp();
  const migDir = join(root, 'apps', 'backend', 'drizzle');
  writeFileSync(join(migDir, '__proto__'), 'x');
  writeFileSync(join(migDir, 'constructor'), 'y');
  const tree = hashTree(migDir);
  assert.deepEqual(diffTrees({}, tree).added.filter(
    (k) => k === '__proto__' || k === 'constructor'),
  ['__proto__', 'constructor']);
  // Block-comment / string pgTable fakes counted as coverage before.
  const drizzle = parseDrizzleSchema([
    "/* export const fake = pgTable('Fake', {}); */\n" +
    "const s = \"pgTable('AlsoFake')\";\n" +
    "export const real = pgTable('Real', {});",
  ]);
  assert.deepEqual(drizzle.tables, ['Real']);
  // Commented @@map renamed the table in adoption coverage before.
  const prisma = parsePrismaModels(
    'model Brand {\n  id String @id\n  // @@map("fake")\n  @@map("brand")\n}');
  assert.deepEqual(prisma.models, [{ model: 'Brand', table: 'brand' }]);
  // Comment text faked SQL-owned surface; dynamic EXECUTE is real.
  const inv = customSqlInventory([
    '-- CREATE POLICY a\n/* CREATE POLICY b */ SELECT 1; ' +
    "DO $$ BEGIN EXECUTE 'CREATE POLICY c'; END $$;",
  ]);
  assert.equal(inv.createPolicy, 1);
  // Commented hand-written export counted as existing coverage.
  const schemaDir = mkdtempSync(join(tmpdir(), 'drift47h-schema-'));
  writeFileSync(join(schemaDir, 'a.ts'),
    "// export const fake = pgTable('Fake', {});\n" +
    "export const real = pgTable('Real', {});");
  writeFileSync(join(schemaDir, 'b.ts'),
    "export const real2 = pgTable('Real', {});");
  const existing = existingExports(schemaDir);
  assert.deepEqual([...existing.tables.keys()], ['Real']);
  assert.equal(existing.duplicates.length, 1);
  // Generator: policy qual `... OR true` normalised silently before;
  // policies on an RLS-off table were dropped silently.
  const genRoot = mkdtempSync(join(tmpdir(), 'drift47h-gen-'));
  mkdirSync(join(genRoot, 'apps', 'backend', 'prisma'), { recursive: true });
  writeFileSync(join(genRoot, 'apps', 'backend', 'prisma', 'schema.prisma'),
    'model Brand {\n  id String @id\n  tenant_id String\n}\n');
  const catalogFor = (rls, qual) => [
    { section: 'tables', key: 'public.Brand',
      definition: `r owner=x rls=${rls} force=${rls} acl=` },
    { section: 'columns', key: 'public.Brand.id',
      definition: '1 text notnull=true default= identity= generated=' },
    { section: 'columns', key: 'public.Brand.tenant_id',
      definition: '2 uuid notnull=true default= identity= generated=' },
    { section: 'constraints', key: 'public.Brand.Brand_pkey',
      definition: 'PRIMARY KEY (id) validated=true deferrable=false' },
    { section: 'indexes', key: 'public.Brand_pkey',
      definition: 'CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id) valid=true ready=true' },
    { section: 'policies', key: 'public.Brand.tenant_isolation',
      definition: `* permissive=true roles=["public"] qual=${qual} check=${qual}` },
  ];
  const weakened = generate(genRoot, catalogFor('true',
    "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid OR true)"),
  'backend');
  assert.ok(weakened.report.discrepancies
    .some((d) => d.includes('non-canonical')), weakened.report.discrepancies);
  const rlsOff = generate(genRoot, catalogFor('false',
    "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)"),
  'backend');
  assert.ok(rlsOff.report.discrepancies
    .some((d) => d.includes('RLS is off')), rlsOff.report.discrepancies);
  // Catalog surface needles: operators/casts/opclasses/aggregates/types.
  const sql = catalogSql();
  for (const needle of [
    'pg_operator', 'pg_cast', 'pg_opclass', 'pg_aggregate',
    'indisreplident', 'indimmediate', 'reloftype', 'typinput',
    "rc.relkind = 'c'", 'aggtransfn',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 48 batch H: SET SCHEMA / DROP SCHEMA replay, scan holes ---
test('48H planted: set-schema moves, drop-schema, ONLY renames, scan holes', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing.map((x) => x.name);
  // Moved away stayed live before (false pass); moved back / moved in
  // from another schema stayed missing.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER INDEX public."m_id_idx" SET SCHEMA other;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER INDEX "m_id_idx" SET SCHEMA other;' +
    ' ALTER INDEX other."m_id_idx" SET SCHEMA public;',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(id);' +
    ' ALTER TABLE other.m SET SCHEMA public;',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE ONLY public.m SET SCHEMA other;',
  ]), ['m_id_idx']);
  // DROP SCHEMA public removed every index invisibly before.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP SCHEMA public CASCADE;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP SCHEMA other CASCADE;',
  ]), []);
  // ONLY-form renames were invisible before.
  assert.deepEqual(missing([
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_idx" UNIQUE(id);' +
    ' ALTER TABLE ONLY public.m RENAME CONSTRAINT "m_id_idx" TO other_idx;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE ONLY public.m RENAME TO m2; DROP TABLE public.m2;',
  ]), ['m_id_idx']);
  // scanRoot: migration-folder hole, missing migrations dir and a
  // model-less schema all passed vacuously before.
  const root = mkdtempSync(join(tmpdir(), 'drift48h-scan-'));
  for (const app of ['backend', 'platform-api', 'auth-service']) {
    mkdirSync(join(root, 'apps', app, 'prisma', 'migrations', '0001_a'),
      { recursive: true });
    writeFileSync(join(root, 'apps', app, 'prisma', 'schema.prisma'),
      'model M {\n  id String @id\n}\n');
    writeFileSync(join(root, 'apps', app, 'prisma', 'migrations',
      '0001_a', 'migration.sql'), 'SELECT 1;');
  }
  assert.deepEqual(scanRoot(root, []).failures, []);
  mkdirSync(join(root, 'apps', 'backend', 'prisma', 'migrations', '0002_hole'));
  assert.ok(scanRoot(root, []).failures
    .some((f) => f.includes('migration folder without migration.sql: 0002_hole')));
  rmSync(join(root, 'apps', 'backend', 'prisma', 'migrations', '0002_hole'),
    { recursive: true });
  writeFileSync(join(root, 'apps', 'backend', 'prisma', 'schema.prisma'),
    '// emptied\n');
  assert.ok(scanRoot(root, []).failures
    .some((f) => f.includes('declares no models')));
  writeFileSync(join(root, 'apps', 'backend', 'prisma', 'schema.prisma'),
    'model M {\n  id String @id\n}\n');
  rmSync(join(root, 'apps', 'backend', 'prisma', 'migrations'),
    { recursive: true });
  assert.ok(scanRoot(root, []).failures
    .some((f) => f.includes('migrations dir missing')));
});

test('48H planted: catalog partition-key/database/transform/text-search surface', () => {
  const sql = catalogSql();
  for (const needle of [
    'pg_get_partkeydef', 'pg_database', 'pg_db_role_setting',
    'pg_transform', 'pg_ts_config', 'pg_ts_dict', 'pg_ts_parser',
    'pg_ts_template', 'pg_ts_config_map', 'opckeytype',
    'stxstattarget', 'attfdwoptions', 'typisdefined', 'extconfig',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});

// --- Packet 49 batch H: schema rename / cascade drops, catalog surface --
test('49H planted: alter-schema rename, drop-column cascade, matview, temp', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing.map((x) => x.name);
  // ALTER SCHEMA RENAME was invisible both directions before.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER SCHEMA public RENAME TO other;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(id);' +
    ' ALTER SCHEMA other RENAME TO public;',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(id);' +
    ' ALTER SCHEMA other RENAME TO third;' +
    ' ALTER SCHEMA third RENAME TO public;',
  ]), []);
  // DROP COLUMN ... CASCADE drops dependent indexes (fail-closed:
  // every index owned by the table goes); plain DROP COLUMN and a
  // cascade on another table remove nothing.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE public.m DROP COLUMN id CASCADE;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE public.m ADD COLUMN y text, DROP COLUMN id CASCADE;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE public.m DROP COLUMN other_col;',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE public.x DROP COLUMN id CASCADE;',
  ]), []);
  // DROP MATERIALIZED VIEW / DROP OWNED BY left owned indexes live.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' DROP MATERIALIZED VIEW public.m;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP OWNED BY some_role;',
  ]), ['m_id_idx']);
  // TEMP-table inline constraint lives in pg_temp, not public;
  // plain/unlogged inline constraints still register.
  // (51H: declared @@unique so kind matches the UNIQUE vehicle.)
  const uniqMissing = (sql) => indexDrift(
    'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}',
    sql).missing.map((x) => x.name);
  assert.deepEqual(uniqMissing([
    'CREATE TEMP TABLE m (id text, CONSTRAINT "m_id_key" UNIQUE(id));',
  ]), ['m_id_key']);
  assert.deepEqual(uniqMissing([
    'CREATE UNLOGGED TABLE m (id text, CONSTRAINT "m_id_key" UNIQUE(id));',
  ]), []);
  assert.deepEqual(uniqMissing([
    'CREATE TABLE m (id text, CONSTRAINT "m_id_key" UNIQUE(id));',
  ]), []);
});

test('49H planted: catalog subscription/foreign/language/am surface', () => {
  const sql = catalogSql();
  for (const needle of [
    'pg_subscription', 'pg_foreign_data_wrapper', 'pg_foreign_server',
    'pg_user_mapping', 'pg_language', 'pg_conversion', 'pg_am a',
    'pg_tablespace t', 'pg_parameter_acl',
    // Secrets are hashed, never dumped raw.
    'conninfo_md5', 'options_md5',
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
  assert.ok(!sql.includes('subconninfo ||'));
  assert.ok(!sql.includes('umoptions::text ||'));
  // Tablespace location is machine-specific: not dumped.
  assert.ok(!sql.includes('pg_tablespace_location'));
});

test('50H planted: declared index on the wrong table is missing', () => {
  const schema = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing;
  // Name-only presence passed all three creation forms on `other`:
  // the declared table had no such index, and the schema-unique name
  // being taken also blocks creating the right one.
  for (const sql of [
    'CREATE INDEX "m_id_idx" ON public.other(id);',
    'CREATE TABLE other (id text, CONSTRAINT "m_id_idx" UNIQUE(id));',
    'ALTER TABLE public.other ADD CONSTRAINT "m_id_idx" UNIQUE(id);',
  ]) {
    assert.deepEqual(missing([sql]).map((x) => x.name), ['m_id_idx']);
    assert.equal(missing([sql])[0].liveOwner, 'public.other');
  }
  // Correct owner passes for the plain-index form. (51H: the two
  // UNIQUE-constraint forms on the correct table are now missing by
  // KIND -- declared @@index is not a unique constraint -- with the
  // owner proven public.m, so owner and shape stay separable.)
  assert.deepEqual(missing(['CREATE INDEX "m_id_idx" ON public.m(id);']), []);
  for (const sql of [
    'CREATE TABLE m (id text, CONSTRAINT "m_id_idx" UNIQUE(id));',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_idx" UNIQUE(id);',
  ]) {
    assert.deepEqual(missing([sql]).map((x) => x.name), ['m_id_idx']);
    assert.equal(missing([sql])[0].liveOwner, 'public.m');
    assert.equal(missing([sql])[0].liveUnique, true);
  }
  // Owner follows table renames in both directions.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' ALTER TABLE public.m RENAME TO other;',
  ]).map((x) => x.liveOwner), ['public.other']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.other(id);' +
    ' ALTER TABLE public.other RENAME TO m;',
  ]), []);
  // Wrong-table index dropped and recreated on the declared table.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.other(id);' +
    ' DROP INDEX "m_id_idx";' +
    ' CREATE INDEX "m_id_idx" ON public.m(id);',
  ]), []);
  // Unknown owner (bare fragment, no ALTER TABLE context) cannot be
  // proven wrong by OWNER -- but 51H shape is known from the
  // fragment itself: UNIQUE kind vs declared @@index is missing
  // with liveOwner undefined. A bare fragment whose shape matches
  // the declared unique stays present (owner unproven, documented).
  const bare = missing(['ADD CONSTRAINT "m_id_idx" UNIQUE(id);']);
  assert.deepEqual(bare.map((x) => x.name), ['m_id_idx']);
  assert.equal(bare[0].liveOwner, undefined);
  const uniqSchema = 'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}';
  assert.deepEqual(
    indexDrift(uniqSchema, ['ADD CONSTRAINT "m_id_key" UNIQUE(id);']).missing,
    []);
});

// --- Packet 51 batch H: live index shape (columns/kind/partial) ---
test('51H planted: wrong columns, order, expression, extra column fail', () => {
  const schema = 'model M {\n  id String @id\n  x String\n  @@index([id, x])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing;
  // Name+owner correct in every case; the declared index still does
  // not exist. All passed before 51H.
  for (const sql of [
    'CREATE INDEX "m_id_x_idx" ON public.m(x, id);', // order swapped
    'CREATE INDEX "m_id_x_idx" ON public.m(id);', // column dropped
    'CREATE INDEX "m_id_x_idx" ON public.m(id, x, id);', // extra key
    'CREATE INDEX "m_id_x_idx" ON public.m(lower(id), x);', // expression
    'CREATE INDEX "m_id_x_idx" ON public.m((id::text), x);',
    'CREATE TABLE m (id text, x text, CONSTRAINT "m_id_x_idx" UNIQUE(x, id));',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_x_idx" UNIQUE(x);',
    'ADD CONSTRAINT "m_id_x_idx" UNIQUE(x, id);', // bare fragment
  ]) {
    assert.deepEqual(missing([sql]).map((d) => d.name), ['m_id_x_idx'], sql);
  }
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_x_idx" ON public.m(x, id);',
  ])[0].liveColumns, ['x', 'id']);
  // Correct shape passes in each creation form; INCLUDE columns are
  // not key columns. (52H: USING method + DESC/NULLS ordering are
  // now checked against the declaration -- see 52H planted.)
  for (const sql of [
    'CREATE INDEX "m_id_x_idx" ON public.m(id, x);',
    'CREATE INDEX "m_id_x_idx" ON public.m USING btree (id, x) INCLUDE (id);',
    'CREATE INDEX "m_id_x_idx" ON public.m(id ASC NULLS LAST, x);',
    'CREATE INDEX "m_id_x_idx" ON public.m((id), (x));',
  ]) {
    assert.deepEqual(missing([sql]), [], sql);
  }
  // Opclass element: was unknown-residual in 51H (stayed present);
  // 53H parses it -- declared plain vs pattern-ops is missing.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_x_idx" ON public.m(id text_pattern_ops, x);',
  ]).map((d) => d.name), ['m_id_x_idx']);
});

test('51H planted: uniqueness kind and partiality must match declared', () => {
  const idx = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const uniq = 'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}';
  const field = 'model M {\n  id String @unique\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // Declared plain index created UNIQUE / partial / unique-constraint.
  assert.deepEqual(miss(idx,
    'CREATE UNIQUE INDEX "m_id_idx" ON public.m(id);'), ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m(id) WHERE id IS NOT NULL;'),
  ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m(id) WITH (fillfactor=70) WHERE id > \'\';'),
  ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_idx" UNIQUE(id);'),
  ['m_id_idx']);
  // Declared unique created non-unique / partial-unique.
  assert.deepEqual(miss(uniq,
    'CREATE INDEX "m_id_key" ON public.m(id);'), ['m_id_key']);
  assert.deepEqual(miss(uniq,
    'CREATE UNIQUE INDEX "m_id_key" ON public.m(id) WHERE id IS NOT NULL;'),
  ['m_id_key']);
  assert.deepEqual(miss(field,
    'CREATE INDEX "m_id_key" ON public.m(id);'), ['m_id_key']);
  // Correct kind passes; WHERE in the NEXT statement is not partial.
  assert.deepEqual(miss(uniq,
    'CREATE UNIQUE INDEX "m_id_key" ON public.m(id);'), []);
  // (52H: UNIQUE NULLS NOT DISTINCT no longer passes a declared
  // Prisma unique -- see 52H planted.)
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m(id); SELECT * FROM m WHERE id = \'\';'),
  []);
  const partial = indexDrift(idx, [
    'CREATE INDEX "m_id_idx" ON public.m(id) WHERE id IS NOT NULL;',
  ]).missing[0];
  assert.equal(partial.livePartial, true);
  assert.equal(partial.liveUnique, false);
});

test('51H planted: shape survives rename/set-schema; drop+recreate heals', () => {
  const schema = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Wrong-shape index renamed onto the declared name stays missing;
  // correct-shape rename passes.
  assert.deepEqual(missing([
    'CREATE INDEX other_idx ON public.m(x);' +
    ' ALTER INDEX other_idx RENAME TO "m_id_idx";',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX other_idx ON public.m(id);' +
    ' ALTER INDEX other_idx RENAME TO "m_id_idx";',
  ]), []);
  // Shape travels through SET SCHEMA away and back, and through
  // ALTER SCHEMA RENAME into public.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(x);' +
    ' ALTER INDEX "m_id_idx" SET SCHEMA other;' +
    ' ALTER INDEX other."m_id_idx" SET SCHEMA public;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(x);' +
    ' ALTER SCHEMA other RENAME TO public;',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(id);' +
    ' ALTER TABLE other.m SET SCHEMA public;',
  ]), []);
  // Dropped wrong-shape and recreated correctly heals; recreated
  // wrong-shape after a correct drop does not inherit the old shape.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(x); DROP INDEX "m_id_idx";' +
    ' CREATE INDEX "m_id_idx" ON public.m(id);',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id); DROP INDEX "m_id_idx";' +
    ' CREATE UNIQUE INDEX "m_id_idx" ON public.m(id);',
  ]), ['m_id_idx']);
});

// --- Packet 52 batch H: index semantics (method/ordering/nulls) ---
test('52H planted: access method must match declared type', () => {
  const idx = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const gin = 'model M {\n  id String @id\n  @@index([id(ops: raw("gin_trgm_ops"))], type: Gin, map: "m_id_idx")\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // Declared btree (default) created hash/gin: no range/order scans.
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m USING hash (id);'), ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id);'), ['m_id_idx']);
  // Declared Gin created btree / hash.
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m (id);'), ['m_id_idx']);
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING hash (id);'), ['m_id_idx']);
  // Correct method passes (opclass shape itself is 53H).
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m USING btree (id);'), []);
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING GIN (id gin_trgm_ops);'), []);
  const wrong = indexDrift(idx, [
    'CREATE INDEX "m_id_idx" ON public.m USING hash (id);',
  ]).missing[0];
  assert.equal(wrong.liveMethod, 'hash');
  assert.equal(wrong.method, 'btree');
});

test('52H planted: sort/nulls ordering, NULLS NOT DISTINCT, DEFERRABLE', () => {
  const idx = 'model M {\n  id String @id\n  x String\n  @@index([id, x])\n  @@map("m")\n}';
  const desc = 'model M {\n  id String @id\n  x String\n  @@index([id, x(sort: Desc, nulls: Last)])\n  @@map("m")\n}';
  const uniq = 'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // Declared asc created DESC / NULLS FIRST (51H accepted both).
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_x_idx" ON public.m(id DESC, x);'), ['m_id_x_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_x_idx" ON public.m(id NULLS FIRST, x);'),
  ['m_id_x_idx']);
  // Declared Desc+nulls Last: bare DESC defaults nulls FIRST.
  assert.deepEqual(miss(desc,
    'CREATE INDEX "m_id_x_idx" ON public.m(id, x DESC);'), ['m_id_x_idx']);
  assert.deepEqual(miss(desc,
    'CREATE INDEX "m_id_x_idx" ON public.m(id, x ASC NULLS LAST);'),
  ['m_id_x_idx']);
  assert.deepEqual(miss(desc,
    'CREATE INDEX "m_id_x_idx" ON public.m(id, x DESC NULLS LAST);'), []);
  // Prisma unique is nulls-distinct + immediate.
  assert.deepEqual(miss(uniq,
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE NULLS NOT DISTINCT (id);'),
  ['m_id_key']);
  assert.deepEqual(miss(uniq,
    'CREATE UNIQUE INDEX "m_id_key" ON public.m(id) NULLS NOT DISTINCT;'),
  ['m_id_key']);
  assert.deepEqual(miss(uniq,
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE(id) DEFERRABLE INITIALLY DEFERRED;'),
  ['m_id_key']);
  assert.deepEqual(miss(uniq,
    'ADD CONSTRAINT "m_id_key" UNIQUE(id) INITIALLY DEFERRED;'), ['m_id_key']);
  // Immediate/distinct forms pass, incl. explicit NOT DEFERRABLE.
  assert.deepEqual(miss(uniq,
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE NULLS DISTINCT (id) NOT DEFERRABLE;'),
  []);
  const def = indexDrift(uniq, [
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE(id) DEFERRABLE;',
  ]).missing[0];
  assert.equal(def.liveDeferrable, true);
});

test('52H planted: IF NOT EXISTS re-create does not heal wrong shape', () => {
  const schema = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const missing = (sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Wrong-shape first, correct IF NOT EXISTS second: PG no-ops the
  // second, the wrong index is still live. Passed before 52H.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(x);' +
    ' CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m(id);',
  ]), ['m_id_idx']);
  assert.deepEqual(missing([
    'CREATE UNIQUE INDEX "m_id_idx" ON public.m(id);' +
    ' CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m(id);',
  ]), ['m_id_idx']);
  // Correct first, wrong IF NOT EXISTS second: still correct.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(id);' +
    ' CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m(x);',
  ]), []);
  // IF NOT EXISTS as the first creation registers normally; after a
  // DROP it registers again.
  assert.deepEqual(missing([
    'CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m(id);',
  ]), []);
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON public.m(x); DROP INDEX "m_id_idx";' +
    ' CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m(id);',
  ]), []);
  // Away-schema IF NOT EXISTS no-op keeps the away wrong shape.
  assert.deepEqual(missing([
    'CREATE INDEX "m_id_idx" ON other.m(x);' +
    ' CREATE INDEX IF NOT EXISTS "m_id_idx" ON other.m(id);' +
    ' ALTER TABLE other.m SET SCHEMA public;',
  ]), ['m_id_idx']);
});

// --- Packet 53 batch H: opclass/collation blindness ---
test('53H planted: opclass element column is known, wrong column fails', () => {
  const gin = 'model M {\n  id String @id\n  x String\n  @@index([id(ops: raw("gin_trgm_ops"))], type: Gin, map: "m_id_idx")\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // Opclass element returned columns=null (unknown -> present), so a
  // trgm index on the WRONG column passed before 53H.
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (x gin_trgm_ops);'),
  ['m_id_idx']);
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id gin_trgm_ops);'), []);
  // Schema-qualified opclass is the same opclass.
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id pg_catalog.gin_trgm_ops);'),
  []);
  const wrong = indexDrift(gin, [
    'CREATE INDEX "m_id_idx" ON public.m USING gin (x gin_trgm_ops);',
  ]).missing[0];
  assert.deepEqual(wrong.liveColumns, ['x']);
  assert.deepEqual(wrong.liveOpclasses, ['gin_trgm_ops']);
  assert.deepEqual(wrong.ops, ['gin_trgm_ops']);
});

test('53H planted: declared ops vs live opclass must match both ways', () => {
  const idx = 'model M {\n  id String @id\n  @@index([id])\n  @@map("m")\n}';
  const gin = 'model M {\n  id String @id\n  @@index([id(ops: raw("gin_trgm_ops"))], type: Gin, map: "m_id_idx")\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // Declared plain btree created pattern-ops: no default-collation
  // range/order scans. Passed before 53H (columns unknown).
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id text_pattern_ops);'),
  ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id varchar_pattern_ops DESC);'),
  ['m_id_idx']);
  // Declared ops created without / with a different opclass.
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id);'), ['m_id_idx']);
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id gin_trgm_ops);'), []);
  // Ordering after an opclass is parsed too (was null -> skipped).
  assert.deepEqual(miss(gin,
    'CREATE INDEX "m_id_idx" ON public.m USING gin (id gin_trgm_ops DESC);'),
  ['m_id_idx']);
  // Unique constraint element with an opclass is not the declared
  // plain unique either.
  const uniq = 'model M {\n  id String @id\n  @@unique([id])\n  @@map("m")\n}';
  assert.deepEqual(miss(uniq,
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id text_pattern_ops);'),
  ['m_id_key']);
});

test('53H planted: collation element column known, non-default collation fails', () => {
  const idx = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, [sql]).missing.map((d) => d.name);
  // COLLATE element also returned columns=null: wrong column and
  // C-collation ordering both passed before 53H. Prisma declares no
  // collation, so any non-default collation is not the declared index.
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (x COLLATE "C");'), ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id COLLATE "C");'), ['m_id_idx']);
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id COLLATE "en_US");'), ['m_id_idx']);
  // Explicit default collation is the declared semantics.
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id COLLATE "default");'), []);
  // Collation + opclass + ordering combined element parses whole.
  assert.deepEqual(miss(idx,
    'CREATE INDEX "m_id_idx" ON public.m (id COLLATE "C" text_pattern_ops DESC);'),
  ['m_id_idx']);
  const wrong = indexDrift(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id COLLATE "C");',
  ]).missing[0];
  assert.deepEqual(wrong.liveCollations, ['C']);
});

test('54H planted: RENAME COLUMN moves key column identity', () => {
  const idx = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const miss = (sch, sql) => indexDrift(sch, sql).missing.map((d) => d.name);
  // Index on id, id renamed away, fresh id added: index is on the
  // renamed column, declared id has none. Passed before 54H.
  assert.deepEqual(miss(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE public.m RENAME COLUMN id TO other;',
    'ALTER TABLE public.m ADD COLUMN id text;',
  ]), ['m_id_idx']);
  // Column swap: index ends on x. Passed before 54H.
  assert.deepEqual(miss(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE public.m RENAME COLUMN id TO tmp;',
    'ALTER TABLE public.m RENAME COLUMN x TO id;',
    'ALTER TABLE public.m RENAME COLUMN tmp TO x;',
  ]), ['m_id_idx']);
  // No-COLUMN-keyword and ONLY forms rename too.
  assert.deepEqual(miss(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE ONLY public.m RENAME id TO other;',
    'ALTER TABLE public.m ADD COLUMN id text;',
  ]), ['m_id_idx']);
  // Legit rename TO the declared column passes (false-missing
  // before 54H); rename of an unrelated column is a no-op; a
  // same-name index on another table is not renamed.
  const renamed = 'model M {\n  other String\n  @@index([other], map: "m_id_idx")\n  @@map("m")\n}';
  assert.deepEqual(miss(renamed, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE public.m RENAME COLUMN id TO other;',
  ]), []);
  assert.deepEqual(miss(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE public.m RENAME COLUMN x TO y;',
  ]), []);
  const wrong = indexDrift(idx, [
    'CREATE INDEX "m_id_idx" ON public.m (id);',
    'ALTER TABLE public.m RENAME COLUMN id TO other;',
  ]).missing[0];
  assert.deepEqual(wrong.liveColumns, ['other']);
});

test('54H planted: inline column UNIQUE constraint column is known', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, [sql]).missing.map((d) => d.name);
  // Inline constraint on x registered with unknown columns and
  // passed a declared unique on id before 54H.
  assert.deepEqual(miss(
    'CREATE TABLE public.m (id text, x text CONSTRAINT "m_id_key" UNIQUE);'),
  ['m_id_key']);
  assert.deepEqual(miss(
    'CREATE TABLE public.m (id text CONSTRAINT "m_id_key" UNIQUE, x text);'),
  []);
  // Table-level form keeps its column list; USING INDEX stays
  // unknown-present (documented residual).
  assert.deepEqual(miss(
    'CREATE TABLE public.m (id text, x text, CONSTRAINT "m_id_key" UNIQUE (x));'),
  ['m_id_key']);
  assert.deepEqual(miss(
    'CREATE TABLE public.m (id text, CONSTRAINT "m_id_key" UNIQUE USING INDEX m_id_idx);'),
  []);
  // ADD COLUMN column-constraint form (invisible before 54H):
  // right column passes, wrong column / wrong table fail.
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD COLUMN id text CONSTRAINT "m_id_key" UNIQUE;'),
  []);
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD COLUMN x text CONSTRAINT "m_id_key" UNIQUE;'),
  ['m_id_key']);
  assert.deepEqual(miss(
    'ALTER TABLE public.other ADD COLUMN id text CONSTRAINT "m_id_key" UNIQUE;'),
  ['m_id_key']);
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD COLUMN id numeric(10,2) CONSTRAINT "m_id_key" UNIQUE NULLS NOT DISTINCT;'),
  ['m_id_key']);
});

test('54H planted: DEFERRABLE after index_parameters fails', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, [sql]).missing.map((d) => d.name);
  // 52H checked DEFERRABLE only immediately after the column
  // list; every index_parameters form passed before 54H.
  for (const tail of [
    'INCLUDE (x) DEFERRABLE INITIALLY DEFERRED',
    'WITH (fillfactor=70) DEFERRABLE',
    'INCLUDE (x) WITH (fillfactor=70) INITIALLY DEFERRED',
    'USING INDEX TABLESPACE ts DEFERRABLE',
    'TABLESPACE ts DEFERRABLE',
  ]) {
    assert.deepEqual(miss(
      `ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id) ${tail};`),
    ['m_id_key'], tail);
  }
  // Immediate forms still pass; bare multi-action form too.
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id) INCLUDE (x);'),
  []);
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id) NOT DEFERRABLE;'),
  []);
  assert.deepEqual(miss(
    'ALTER TABLE public.m ADD COLUMN y text, ADD CONSTRAINT "m_id_key" UNIQUE (id) INCLUDE (x) DEFERRABLE;'),
  ['m_id_key']);
  const wrong = indexDrift(uniq, [
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id) INCLUDE (x) DEFERRABLE;',
  ]).missing[0];
  assert.equal(wrong.liveDeferrable, true);
});

test('55H planted: UNIQUE USING INDEX adopts the index shape', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, sql).missing.map((d) => d.name);
  // Adoption registered unknown columns before 55H (54H residual):
  // a unique index on x adopted as m_id_key passed declared id.
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.m (x);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
  ]), ['m_id_key']);
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.m (id);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
  ]), []);
  // Deferrable adoption tail, wrong-table target (PG cannot adopt
  // another table's index) and multi-action form.
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.m (id);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx DEFERRABLE INITIALLY DEFERRED;',
  ]), ['m_id_key']);
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.other (id);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
  ]), ['m_id_key']);
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.m (x);',
    'ALTER TABLE public.m ADD COLUMN y text, ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
  ]), ['m_id_key']);
  // Unnamed adoption takes the index name; untracked target stays
  // unknown-present (documented residual).
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX "m_id_key" ON public.m (id);',
    'ALTER TABLE public.m ADD UNIQUE USING INDEX "m_id_key";',
  ]), []);
  assert.deepEqual(miss([
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX never_created;',
  ]), []);
  const wrong = indexDrift(uniq, [
    'CREATE UNIQUE INDEX tmp_idx ON public.m (x);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
  ]).missing[0];
  assert.deepEqual(wrong.liveColumns, ['x']);
});

test('55H planted: USING INDEX adoption consumes the target name', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, sql).missing.map((d) => d.name);
  // PG renames the adopted index to the constraint name; replay
  // kept m_id_key live after adoption as other_key/m_pkey.
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX "m_id_key" ON public.m (id);',
    'ALTER TABLE public.m ADD CONSTRAINT other_key UNIQUE USING INDEX "m_id_key";',
  ]), ['m_id_key']);
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX "m_id_key" ON public.m (id);',
    'ALTER TABLE public.m ADD CONSTRAINT m_pkey PRIMARY KEY USING INDEX "m_id_key";',
  ]), ['m_id_key']);
  // Dropping the adopting constraint drops the index with it.
  assert.deepEqual(miss([
    'CREATE UNIQUE INDEX tmp_idx ON public.m (id);',
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE USING INDEX tmp_idx;',
    'ALTER TABLE public.m DROP CONSTRAINT "m_id_key";',
  ]), ['m_id_key']);
});

test('55H planted: ALTER CONSTRAINT deferrable mutation', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, sql).missing.map((d) => d.name);
  const created = 'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id);';
  // Immediate at creation, deferrable after: passed before 55H.
  assert.deepEqual(miss([created,
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" DEFERRABLE;']),
  ['m_id_key']);
  assert.deepEqual(miss([created,
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" INITIALLY DEFERRED;']),
  ['m_id_key']);
  assert.deepEqual(miss([created,
    'ALTER TABLE public.m ADD COLUMN y text, ALTER CONSTRAINT "m_id_key" DEFERRABLE INITIALLY DEFERRED;']),
  ['m_id_key']);
  // INITIALLY IMMEDIATE keeps a deferrable constraint deferrable;
  // NOT DEFERRABLE heals; wrong-table alter does not mutate.
  assert.deepEqual(miss([created,
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" DEFERRABLE;',
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" INITIALLY IMMEDIATE;']),
  ['m_id_key']);
  assert.deepEqual(miss([
    'ALTER TABLE public.m ADD CONSTRAINT "m_id_key" UNIQUE (id) DEFERRABLE;',
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" NOT DEFERRABLE;']),
  []);
  assert.deepEqual(miss([created,
    'ALTER TABLE public.other ALTER CONSTRAINT "m_id_key" DEFERRABLE;']),
  []);
  const wrong = indexDrift(uniq, [created,
    'ALTER TABLE public.m ALTER CONSTRAINT "m_id_key" DEFERRABLE;',
  ]).missing[0];
  assert.equal(wrong.liveDeferrable, true);
});

test('56H planted: relation name squats CREATE INDEX IF NOT EXISTS', () => {
  const idx = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // PG relation names are schema-unique and IF NOT EXISTS checks
  // only the name: squatted by any relation kind, the index
  // creation is a NOTICE no-op. Replay registered it live before
  // 56H (52H checked only the name already live as an index).
  for (const squatter of [
    'CREATE TABLE public."m_id_idx" (a text);',
    'CREATE VIEW public."m_id_idx" AS SELECT 1 AS a;',
    'CREATE MATERIALIZED VIEW public."m_id_idx" AS SELECT 1 AS a;',
    'CREATE SEQUENCE public."m_id_idx";',
    'CREATE FOREIGN TABLE public."m_id_idx" (a text) SERVER s;',
  ]) {
    assert.deepEqual(miss(idx, [squatter,
      'CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m (id);']),
    ['m_id_idx'], squatter);
  }
  assert.deepEqual(miss(uniq, [
    'CREATE SEQUENCE public."m_id_key";',
    'CREATE UNIQUE INDEX IF NOT EXISTS "m_id_key" ON public.m (id);',
  ]), ['m_id_key']);
  // Away-schema squatter blocks the away creation, not public;
  // a TEMP squatter lives in pg_temp and blocks neither.
  assert.deepEqual(miss(idx, [
    'CREATE TABLE other."m_id_idx" (a text);',
    'CREATE INDEX IF NOT EXISTS "m_id_idx" ON other.m (id);',
  ]), ['m_id_idx']);
  assert.deepEqual(miss(idx, [
    'CREATE TABLE other."m_id_idx" (a text);',
    'CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m (id);',
  ]), []);
  assert.deepEqual(miss(idx, [
    'CREATE TEMP TABLE "m_id_idx" (a text);',
    'CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m (id);',
  ]), []);
});

test('56H planted: squatted CREATE TABLE IF NOT EXISTS constraint absent', () => {
  const uniq = 'model M {\n  id String @id\n  x String\n  @@unique([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(uniq, sql).missing.map((d) => d.name);
  const create = 'CREATE TABLE IF NOT EXISTS public.m (id text, x text,'
    + ' CONSTRAINT "m_id_key" UNIQUE (id));';
  // Table name squatted by an existing table/view/index: the whole
  // statement no-ops, so the inline unique never exists. All
  // passed before 56H.
  assert.deepEqual(miss(['CREATE TABLE public.m (id text, x text);', create]),
    ['m_id_key']);
  assert.deepEqual(miss(['CREATE VIEW public.m AS SELECT 1 AS id;', create]),
    ['m_id_key']);
  assert.deepEqual(miss(['CREATE INDEX public.m ON public.other (id);', create]),
    ['m_id_key']);
  // First creation registers normally (not squatted by itself).
  assert.deepEqual(miss([create]), []);
});

test('56H planted: dropping/renaming/moving squatter heals creation', () => {
  const idx = 'model M {\n  id String @id\n  x String\n  @@index([id])\n  @@map("m")\n}';
  const miss = (sql) => indexDrift(idx, sql).missing.map((d) => d.name);
  const create = 'CREATE INDEX IF NOT EXISTS "m_id_idx" ON public.m (id);';
  assert.deepEqual(miss([
    'CREATE TABLE public."m_id_idx" (a text);', create,
    'DROP TABLE public."m_id_idx";', create,
  ]), []);
  assert.deepEqual(miss([
    'CREATE SEQUENCE public."m_id_idx";',
    'ALTER SEQUENCE public."m_id_idx" RENAME TO other_seq;', create,
  ]), []);
  assert.deepEqual(miss([
    'CREATE VIEW public."m_id_idx" AS SELECT 1 AS a;',
    'ALTER VIEW public."m_id_idx" SET SCHEMA other;', create,
  ]), []);
  // Renaming a squatter INTO the name blocks a later creation.
  assert.deepEqual(miss([
    'CREATE TABLE public.squatter (a text);',
    'ALTER TABLE public.squatter RENAME TO "m_id_idx";', create,
  ]), ['m_id_idx']);
});

test('57H planted: auto-named relation squats CREATE INDEX IF NOT EXISTS', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // 56H residual: serial/identity sequences and unnamed UNIQUE/PK
  // indexes are auto-named relations; a squatted IF NOT EXISTS
  // creation is a NOTICE no-op. All passed before 57H.
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE public.m (id serial, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), ['m_id_seq']);
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE public.m (id bigint GENERATED ALWAYS AS IDENTITY, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), ['m_id_seq']);
  assert.deepEqual(miss(idx('m_id_key'), [
    'CREATE TABLE public.m (id text UNIQUE, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_key ON public.m (x);',
  ]), ['m_id_key']);
  assert.deepEqual(miss(idx('m_pkey'), [
    'CREATE TABLE public.m (id text PRIMARY KEY, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_pkey ON public.m (x);',
  ]), ['m_pkey']);
  // Named PK constraint index squats the same way (was invisible).
  assert.deepEqual(miss(idx('m_pk'), [
    'CREATE TABLE public.m (id text, x text, CONSTRAINT m_pk PRIMARY KEY (id));'
    + ' CREATE INDEX IF NOT EXISTS m_pk ON public.m (x);',
  ]), ['m_pk']);
  // Auto-name dedup: second unnamed unique on id is m_id_key1.
  assert.deepEqual(miss(idx('m_id_key1'), [
    'CREATE TABLE public.m (id text UNIQUE, x text);'
    + ' ALTER TABLE public.m ADD UNIQUE (id);'
    + ' CREATE INDEX IF NOT EXISTS m_id_key1 ON public.m (x);',
  ]), ['m_id_key1']);
  // Away-schema / TEMP auto relations do not block public.
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE other.m (id serial, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TEMP TABLE m (id serial, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), []);
});

test('57H planted: unnamed UNIQUE/PK and named PK register with shape', () => {
  const uniq = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@unique([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Legit forms were invisible before 57H (false-missing).
  assert.deepEqual(miss(uniq('m_id_key'), [
    'CREATE TABLE public.m (x text);'
    + ' ALTER TABLE public.m ADD COLUMN id text UNIQUE;',
  ]), []);
  assert.deepEqual(miss(uniq('m_id_x_key', 'id, x'), [
    'CREATE TABLE public.m (id text, x text, UNIQUE (id, x));',
  ]), []);
  assert.deepEqual(miss(uniq('m_pkey'), [
    'CREATE TABLE public.m (id text, x text, PRIMARY KEY (id));',
  ]), []);
  assert.deepEqual(miss(uniq('m_id_key'), [
    'ALTER TABLE public.m ADD UNIQUE (id);',
  ]), []);
  assert.deepEqual(miss(uniq('m_pk'), [
    'ALTER TABLE public.m ADD CONSTRAINT m_pk PRIMARY KEY (id);',
  ]), []);
  assert.deepEqual(miss(uniq('m_pkey'), [
    'ALTER TABLE public.m ADD PRIMARY KEY (id);',
  ]), []);
  // Shape still exact: auto unique on x does not satisfy id, and a
  // PK index does not satisfy a declared plain index of its name.
  assert.deepEqual(miss(uniq('m_x_key', 'x'), [
    'CREATE TABLE public.m (id text, x text UNIQUE);',
  ]), []);
  assert.deepEqual(miss(uniq('m_id_key'), [
    'CREATE TABLE public.m (id text, x text UNIQUE);',
  ]), ['m_id_key']);
  const plainIdx = 'model M {\n  id String @id\n  x String\n'
    + '  @@index([id], map: "m_pkey")\n  @@map("m")\n}';
  assert.deepEqual(miss(plainIdx, [
    'CREATE TABLE public.m (id text PRIMARY KEY, x text);',
  ]), ['m_pkey']);
  // CREATE TABLE unique+PK same columns: PostgreSQL reuses the
  // unique index as the PK (only m_pkey exists, measured).
  assert.deepEqual(miss(uniq('m_id_key'), [
    'CREATE TABLE public.m (id text UNIQUE PRIMARY KEY, x text);',
  ]), ['m_id_key']);
  assert.deepEqual(miss(uniq('m_pkey'), [
    'CREATE TABLE public.m (id text UNIQUE PRIMARY KEY, x text);',
  ]), []);
});

test('57H planted: auto-relation lifecycle (squat, drop column/table, rename)', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const uniq = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@unique([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Squatted CREATE TABLE IF NOT EXISTS: its auto sequence/unique
  // never exist, so the sequence name does not squat a later index
  // and the unnamed unique does not satisfy the declaration.
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE public.m (id text, x text);'
    + ' CREATE TABLE IF NOT EXISTS public.m (id serial, x text);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(uniq('m_id_key'), [
    'CREATE TABLE public.m (id text, x text);'
    + ' CREATE TABLE IF NOT EXISTS public.m (id text UNIQUE, x text);',
  ]), ['m_id_key']);
  // Plain DROP COLUMN drops the auto unique and owned sequence
  // (no CASCADE needed, measured); re-adding the column does not
  // resurrect the unique, and the freed sequence name heals.
  assert.deepEqual(miss(uniq('m_id_key'), [
    'CREATE TABLE public.m (id text UNIQUE, x text);'
    + ' ALTER TABLE public.m DROP COLUMN id;'
    + ' ALTER TABLE public.m ADD COLUMN id text;',
  ]), ['m_id_key']);
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE public.m (id serial, x text);'
    + ' ALTER TABLE public.m DROP COLUMN id;'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), []);
  // DROP TABLE drops the owned sequence with it.
  assert.deepEqual(miss(idx('squatter_id_seq'), [
    'CREATE TABLE public.squatter (id serial, x text);'
    + ' DROP TABLE public.squatter;'
    + ' CREATE INDEX IF NOT EXISTS squatter_id_seq ON public.m (x);',
  ]), []);
  // Rename column: auto unique shape follows, name does not.
  assert.deepEqual(miss(uniq('m_id_key', 'x'), [
    'CREATE TABLE public.m (id text UNIQUE, x text);'
    + ' ALTER TABLE public.m RENAME COLUMN id TO x;',
  ]), []);
});

test('58H planted: exclusion constraint index squats CREATE INDEX IF NOT EXISTS', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // 57H residual: an EXCLUDE constraint's backing index is a real
  // relation (unnamed: <table>_<cols>_excl, expression: _expr_excl;
  // named: the constraint name -- all measured in PostgreSQL), so a
  // squatted IF NOT EXISTS creation is a NOTICE no-op. Replay
  // skipped EXCLUDE elements entirely before 58H.
  assert.deepEqual(miss(idx('m_id_excl'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl ON public.m (x);',
  ]), ['m_id_excl']);
  assert.deepEqual(miss(idx('m_id_x_excl'), [
    'CREATE TABLE public.m (id int4range, x int4range,'
    + ' EXCLUDE USING gist (id WITH &&, x WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_id_x_excl ON public.m (x);',
  ]), ['m_id_x_excl']);
  assert.deepEqual(miss(idx('m_expr_excl'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist ((id + int4range(1,2)) WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_expr_excl ON public.m (x);',
  ]), ['m_expr_excl']);
  assert.deepEqual(miss(idx('m_custom'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' CONSTRAINT m_custom EXCLUDE USING gist (id WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_custom ON public.m (x);',
  ]), ['m_custom']);
  // ALTER TABLE ADD [CONSTRAINT] EXCLUDE forms squat the same way;
  // a second unnamed exclusion on the same column dedups to _excl1.
  assert.deepEqual(miss(idx('m_id_excl'), [
    'CREATE TABLE public.m (id int4range, x text);'
    + ' ALTER TABLE public.m ADD EXCLUDE USING gist (id WITH &&);'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl ON public.m (x);',
  ]), ['m_id_excl']);
  assert.deepEqual(miss(idx('m_named'), [
    'ALTER TABLE public.m ADD CONSTRAINT m_named'
    + ' EXCLUDE USING gist (id WITH &&);'
    + ' CREATE INDEX IF NOT EXISTS m_named ON public.m (x);',
  ]), ['m_named']);
  assert.deepEqual(miss(idx('m_id_excl1'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ' ALTER TABLE public.m ADD EXCLUDE USING gist (id WITH &&);'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl1 ON public.m (x);',
  ]), ['m_id_excl1']);
  // Away-schema / TEMP exclusion indexes do not block public.
  assert.deepEqual(miss(idx('m_id_excl'), [
    'CREATE TABLE other.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(idx('m_id_excl'), [
    'CREATE TEMP TABLE m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl ON public.m (x);',
  ]), []);
});

test('58H planted: exclusion index shape is exact, never a unique/plain pass', () => {
  const decl = (kind, name, cols = 'id', extra = '') => 'model M {\n'
    + '  id String @id\n  x String\n'
    + `  @@${kind}([${cols}], map: "${name}"${extra})\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const excl = 'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));';
  // Legit: declared Gist index on the exclusion column is present
  // (false-missing before 58H -- the index was invisible).
  assert.deepEqual(miss(decl('index', 'm_id_excl', 'id', ', type: Gist'),
    [excl]), []);
  // Wrong column / wrong method / declared unique all mismatch.
  assert.deepEqual(miss(decl('index', 'm_id_excl', 'x', ', type: Gist'),
    [excl]), ['m_id_excl']);
  assert.deepEqual(miss(decl('index', 'm_id_excl'), [excl]), ['m_id_excl']);
  assert.deepEqual(miss(decl('unique', 'm_id_excl'), [excl]), ['m_id_excl']);
  // Partial (WHERE) and deferrable exclusions are not the declared
  // plain index either.
  assert.deepEqual(miss(decl('index', 'm_id_excl', 'id', ', type: Gist'), [
    'CREATE TABLE public.m (id int4range, x int,'
    + ' EXCLUDE USING gist (id WITH &&) WHERE (x > 0));',
  ]), ['m_id_excl']);
  assert.deepEqual(miss(decl('index', 'm_id_excl', 'id', ', type: Gist'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&) DEFERRABLE INITIALLY DEFERRED);',
  ]), ['m_id_excl']);
  // ALTER CONSTRAINT ... DEFERRABLE mutates it after creation (55H).
  assert.deepEqual(miss(decl('index', 'm_id_excl', 'id', ', type: Gist'), [
    excl,
    'ALTER TABLE public.m ALTER CONSTRAINT m_id_excl DEFERRABLE;',
  ]), ['m_id_excl']);
});

test('58H planted: exclusion lifecycle (drop constraint/column, squatted table)', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const create = 'CREATE INDEX IF NOT EXISTS m_id_excl ON public.m (x);';
  const excl = 'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));';
  assert.deepEqual(miss(idx('m_id_excl'), [excl, create]), ['m_id_excl']);
  // Dropping the constraint frees the name (measured); the identical
  // IF NOT EXISTS creation then registers.
  assert.deepEqual(miss(idx('m_id_excl'), [
    excl, 'ALTER TABLE public.m DROP CONSTRAINT m_id_excl;', create,
  ]), []);
  // Plain DROP COLUMN drops the exclusion index on that column.
  assert.deepEqual(miss(idx('m_id_excl'), [
    excl, 'ALTER TABLE public.m DROP COLUMN id;', create,
  ]), []);
  // Squatted CREATE TABLE IF NOT EXISTS: its exclusion never exists,
  // so the name does not squat a later index.
  assert.deepEqual(miss(idx('m_id_excl'), [
    'CREATE TABLE public.m (id text, x text);'
    + ' CREATE TABLE IF NOT EXISTS public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ` ${create}`,
  ]), []);
  // Duplicate identical unnamed exclusion in one CREATE TABLE reuses
  // one index (measured) -- no m_id_excl1 is created to squat with.
  assert.deepEqual(miss(idx('m_id_excl1'), [
    'CREATE TABLE public.m (id int4range, x text,'
    + ' EXCLUDE USING gist (id WITH &&),'
    + ' EXCLUDE USING gist (id WITH &&));'
    + ' CREATE INDEX IF NOT EXISTS m_id_excl1 ON public.m (x);',
  ]), []);
});

test('59H planted: LIKE INCLUDING INDEXES copies squat CREATE INDEX IF NOT EXISTS', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // 58H residual: LIKE INCLUDING INDEXES/ALL copies every source
  // index/constraint under a NEW auto name on the new table
  // (plain/unique index _idx, unique constraint _key, PK _pkey,
  // exclusion _excl -- all measured in PostgreSQL), so a squatted
  // IF NOT EXISTS creation is a NOTICE no-op. Replay skipped LIKE
  // elements entirely before 59H.
  const src = 'CREATE TABLE public.src (id text PRIMARY KEY, x text UNIQUE,'
    + ' y int4range, EXCLUDE USING gist (y WITH &&));'
    + ' CREATE INDEX custom_plain ON public.src (x);';
  for (const [name, opts] of [
    ['dst_x_idx', 'INCLUDING INDEXES'],
    ['dst_x_key', 'INCLUDING INDEXES'],
    ['dst_pkey', 'INCLUDING ALL'],
    ['dst_y_excl', 'INCLUDING INDEXES'],
  ]) {
    assert.deepEqual(miss(idx(name), [
      src,
      `CREATE TABLE public.dst (LIKE public.src ${opts});`
      + ` CREATE INDEX IF NOT EXISTS ${name} ON public.m (x);`,
    ]), [name], name);
  }
  // No INCLUDING INDEXES/ALL (plain LIKE, INCLUDING CONSTRAINTS,
  // EXCLUDING last) copies nothing -- creation registers.
  for (const opts of ['', 'INCLUDING CONSTRAINTS',
    'INCLUDING ALL EXCLUDING INDEXES',
    'INCLUDING INDEXES EXCLUDING INDEXES']) {
    assert.deepEqual(miss(idx('dst_x_idx'), [
      src,
      `CREATE TABLE public.dst (LIKE public.src ${opts});`
      + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
    ]), [], opts);
  }
  // EXCLUDING then INCLUDING: last option wins (measured).
  assert.deepEqual(miss(idx('dst_x_idx'), [
    src,
    'CREATE TABLE public.dst (LIKE public.src'
    + ' EXCLUDING INDEXES INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), ['dst_x_idx']);
  // Away-schema / TEMP copies do not block public; a dropped source
  // index is not copied.
  assert.deepEqual(miss(idx('dst_x_idx'), [
    src,
    'CREATE TABLE other.dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(idx('dst_x_idx'), [
    src,
    'CREATE TEMP TABLE dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(idx('dst_x_idx'), [
    src,
    'DROP INDEX public.custom_plain;'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), []);
});

test('59H planted: LIKE copied index shape is exact, dedup auto-names', () => {
  const decl = (kind, name, cols = 'x', extra = '') => 'model M {\n'
    + '  id String @id\n  x String\n'
    + `  @@${kind}([${cols}], map: "${name}"${extra})\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Legit: declared index/unique on m satisfied by the copy on m
  // (false-missing before 59H -- the copy was invisible). Owner is
  // the new table, shape (unique kind, columns, method) exact.
  const like = (opts = 'INCLUDING INDEXES') =>
    `CREATE TABLE public.m (LIKE public.src ${opts});`;
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);', like(),
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE public.src (id text, x text UNIQUE);', like(),
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_pkey', 'id'), [
    'CREATE TABLE public.src (id text PRIMARY KEY, x text);', like(),
  ]), []);
  // Wrong column / plain-vs-unique / partial copy all mismatch.
  assert.deepEqual(miss(decl('index', 'm_x_idx', 'id'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);', like(),
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('unique', 'm_x_idx'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);', like(),
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x) WHERE id IS NOT NULL;',
    like(),
  ]), ['m_x_idx']);
  // Same-column copies dedup _idx, _idx1, _idx2 in creation order
  // (measured); a pre-existing squatter shifts the copy to _idx1.
  const dupSrc = 'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX a1 ON public.src (x);'
    + ' CREATE INDEX a2 ON public.src (x);'
    + ' CREATE UNIQUE INDEX a3 ON public.src (x);';
  assert.deepEqual(miss(decl('index', 'dst_x_idx1'), [
    dupSrc,
    'CREATE TABLE public.dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx1 ON public.m (x);',
  ]), ['dst_x_idx1']);
  assert.deepEqual(miss(decl('index', 'dst_x_idx1'), [
    dupSrc,
    'CREATE TABLE public.squatter (a text);'
    + ' CREATE INDEX dst_x_idx ON public.squatter (a);'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx1 ON public.m (x);',
  ]), ['dst_x_idx1']);
  // Expression copy auto-name uses expr (measured e2_expr_idx).
  assert.deepEqual(miss(decl('index', 'dst_expr_idx'), [
    'CREATE TABLE public.src (id int, x text);'
    + ' CREATE INDEX src_expr ON public.src ((id + 1));',
    'CREATE TABLE public.dst (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_expr_idx ON public.m (x);',
  ]), ['dst_expr_idx']);
});

test('59H planted: LIKE identity sequence + copy lifecycle', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([x], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // INCLUDING IDENTITY/ALL copies the identity sequence under the
  // new table's auto name (measured dst_id_seq); plain LIKE and
  // serial (not identity) copy no sequence.
  assert.deepEqual(miss(idx('dst_id_seq'), [
    'CREATE TABLE public.src'
    + ' (id bigint GENERATED ALWAYS AS IDENTITY, x text);'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING ALL);'
    + ' CREATE INDEX IF NOT EXISTS dst_id_seq ON public.m (x);',
  ]), ['dst_id_seq']);
  assert.deepEqual(miss(idx('dst_id_seq'), [
    'CREATE TABLE public.src'
    + ' (id bigint GENERATED ALWAYS AS IDENTITY, x text);'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING IDENTITY);'
    + ' CREATE INDEX IF NOT EXISTS dst_id_seq ON public.m (x);',
  ]), ['dst_id_seq']);
  assert.deepEqual(miss(idx('dst_id_seq'), [
    'CREATE TABLE public.src (id serial, x text);'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING ALL);'
    + ' CREATE INDEX IF NOT EXISTS dst_id_seq ON public.m (x);',
  ]), []);
  // Squatted CREATE TABLE IF NOT EXISTS: its LIKE copies never
  // exist, so the copy name does not squat a later index.
  assert.deepEqual(miss(idx('dst_x_idx'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);'
    + ' CREATE TABLE public.dst (a text);'
    + ' CREATE TABLE IF NOT EXISTS public.dst'
    + ' (LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), []);
  // Dropping the copy table frees the copied index name; the
  // identical IF NOT EXISTS creation then registers.
  assert.deepEqual(miss(idx('dst_x_idx'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);'
    + ' CREATE TABLE public.dst (LIKE public.src INCLUDING INDEXES);'
    + ' DROP TABLE public.dst;'
    + ' CREATE INDEX IF NOT EXISTS dst_x_idx ON public.m (x);',
  ]), []);
  // Own columns beside LIKE still register (mixed body).
  assert.deepEqual(miss(idx('m_id_seq'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE INDEX src_x ON public.src (x);'
    + ' CREATE TABLE public.m (id serial,'
    + ' LIKE public.src INCLUDING INDEXES);'
    + ' CREATE INDEX IF NOT EXISTS m_id_seq ON public.m (x);',
  ]), ['m_id_seq']);
});

test('60H planted: unnamed CREATE INDEX auto-name squats IF NOT EXISTS', () => {
  const idx = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // 46H residual: an unnamed CREATE INDEX registers nothing, yet
  // PostgreSQL auto-names it <table>_<cols>_idx (unique too,
  // expression element expr, INCLUDE columns count -- all measured
  // in PostgreSQL 17.5), so a squatted IF NOT EXISTS creation on a
  // different column is a NOTICE no-op and the declared index does
  // not exist. Replay registered the squatted creation live.
  for (const [name, unnamed] of [
    ['m_x_idx', 'CREATE INDEX ON public.m (x);'],
    ['m_x_idx', 'CREATE UNIQUE INDEX ON public.m (x);'],
    ['m_x_idx', 'CREATE INDEX CONCURRENTLY ON public.m (x);'],
    ['m_x_id_idx', 'CREATE INDEX ON public.m (x, id);'],
    ['m_expr_idx', 'CREATE INDEX ON public.m ((id || x));'],
    ['m_x_id_idx', 'CREATE INDEX ON public.m (x) INCLUDE (id);'],
  ]) {
    assert.deepEqual(miss(idx(name), [
      `${unnamed} CREATE INDEX IF NOT EXISTS ${name} ON public.m (id);`,
    ]), [name], unnamed);
  }
  // Away-schema / TEMP unnamed indexes do not block public.
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE INDEX ON other.m (x);'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);',
  ]), []);
  assert.deepEqual(miss(idx('tm_x_idx'), [
    'CREATE TEMP TABLE tm (x text); CREATE INDEX ON tm (x);'
    + ' CREATE INDEX IF NOT EXISTS tm_x_idx ON public.m (id);',
  ]), []);
});

test('60H planted: unnamed index shape is exact, never a wrong pass', () => {
  const decl = (kind, name, cols = 'x', extra = '') => 'model M {\n'
    + '  id String @id\n  x String\n'
    + `  @@${kind}([${cols}], map: "${name}"${extra})\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Legit: declared index/unique satisfied by the unnamed creation
  // (false-missing before 60H -- the index was invisible).
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE INDEX ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_x_idx'), [
    'CREATE UNIQUE INDEX ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(decl('index', 'm_id_x_idx', 'id'), [
    'CREATE INDEX ON public.m (id) INCLUDE (x);',
  ]), []);
  // Wrong column / plain-vs-unique / partial / wrong method mismatch.
  assert.deepEqual(miss(decl('index', 'm_x_idx', 'id'), [
    'CREATE INDEX ON public.m (x);',
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('unique', 'm_x_idx'), [
    'CREATE INDEX ON public.m (x);',
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE INDEX ON public.m (x) WHERE id IS NOT NULL;',
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE INDEX ON public.m USING hash (x);',
  ]), ['m_x_idx']);
});

test('60H planted: unnamed index dedup + lifecycle', () => {
  const idx = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Duplicate unnamed on the same column dedups to _idx1 (measured);
  // a pre-existing squatter shifts the auto name the same way.
  assert.deepEqual(miss(idx('m_x_idx1'), [
    'CREATE INDEX ON public.m (x); CREATE INDEX ON public.m (x);'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx1 ON public.m (id);',
  ]), ['m_x_idx1']);
  assert.deepEqual(miss(idx('m_x_idx1'), [
    'CREATE TABLE public.squatter (a text);'
    + ' CREATE INDEX m_x_idx ON public.squatter (a);'
    + ' CREATE INDEX ON public.m (x);'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx1 ON public.m (id);',
  ]), ['m_x_idx1']);
  // Dropping the unnamed index (or its table) frees the auto name;
  // the identical IF NOT EXISTS creation then registers.
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE INDEX ON public.m (x); DROP INDEX public.m_x_idx;'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);',
  ]), []);
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TABLE public.m (id text, x text);'
    + ' CREATE INDEX ON public.m (x); DROP TABLE public.m;'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);',
  ]), []);
  // Rename column: auto name does not follow, key column does.
  assert.deepEqual(miss(idx('m_x_idx', 'x'), [
    'CREATE TABLE public.m (id text, x text);'
    + ' CREATE INDEX ON public.m (x);'
    + ' ALTER TABLE public.m RENAME COLUMN x TO y;',
  ]), ['m_x_idx']);
});

test('61H planted: composite type squats CREATE INDEX IF NOT EXISTS', () => {
  const idx = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // A composite type owns a pg_class relation (relkind c, measured
  // in PostgreSQL via PGlite), so it squats IF NOT EXISTS exactly
  // like a table/view/sequence -- replay registered the index live.
  for (const squatter of [
    'CREATE TYPE public.m_x_idx AS (a text);',
    'CREATE TYPE m_x_idx AS (a text, b int);',
    'CREATE TYPE public."m_x_idx" AS (a text);',
  ]) {
    assert.deepEqual(miss(idx('m_x_idx'), [
      `${squatter} CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);`,
    ]), ['m_x_idx'], squatter);
    assert.deepEqual(miss(idx('m_x_idx'), [
      `${squatter} CREATE UNIQUE INDEX IF NOT EXISTS m_x_idx ON public.m (id);`,
    ]), ['m_x_idx'], squatter);
  }
  // Enum/domain/range types own no relation (measured): the index
  // creation takes the name normally and must not false-missing.
  for (const nonSquatter of [
    "CREATE TYPE public.m_x_idx AS ENUM ('a');",
    'CREATE DOMAIN public.m_x_idx AS text;',
    'CREATE TYPE public.m_x_idx AS RANGE (subtype = int4);',
  ]) {
    assert.deepEqual(miss(idx('m_x_idx'), [
      `${nonSquatter} CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);`,
    ]), [], nonSquatter);
  }
  // Away-schema composite does not block public.
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE other.m_x_idx AS (a text);'
    + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);',
  ]), []);
});

test('61H planted: composite squats CREATE TABLE; auto-names dedup', () => {
  const decl = (kind, name, cols = 'x') => 'model M {\n'
    + '  id String @id\n  x String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Squatted CREATE TABLE IF NOT EXISTS: inline unique never exists.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TYPE public.m AS (a text);'
    + ' CREATE TABLE IF NOT EXISTS public.m (id text, x text,'
    + ' CONSTRAINT m_x_key UNIQUE (x));',
  ]), ['m_x_key']);
  // Unnamed index auto-name dedups around the composite (measured:
  // m_x_idx1), so it satisfies that declared name, not m_x_idx.
  assert.deepEqual(miss(decl('index', 'm_x_idx1'), [
    'CREATE TYPE public.m_x_idx AS (a text);'
    + ' CREATE INDEX ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    'CREATE TYPE public.m_x_idx AS (a text);'
    + ' CREATE INDEX ON public.m (x);',
  ]), ['m_x_idx']);
  // Enum of the same name does not dedup the auto-name (measured).
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    "CREATE TYPE public.m_x_idx AS ENUM ('a');"
    + ' CREATE INDEX ON public.m (x);',
  ]), []);
});

test('61H planted: composite lifecycle (drop/rename/set-schema)', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([id], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const create = 'CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (id);';
  // Dropping / renaming away / moving away heals the creation.
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE public.m_x_idx AS (a text);', create,
    'DROP TYPE public.m_x_idx;', create,
  ]), []);
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE public.m_x_idx AS (a text);'
    + ' ALTER TYPE public.m_x_idx RENAME TO other_type;', create,
  ]), []);
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE public.m_x_idx AS (a text);'
    + ' ALTER TYPE public.m_x_idx SET SCHEMA other;', create,
  ]), []);
  // Renaming / moving a composite INTO the name blocks creation.
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE public.squatter AS (a text);'
    + ' ALTER TYPE public.squatter RENAME TO m_x_idx;', create,
  ]), ['m_x_idx']);
  assert.deepEqual(miss(idx('m_x_idx'), [
    'CREATE TYPE other.m_x_idx AS (a text);'
    + ' ALTER TYPE other.m_x_idx SET SCHEMA public;', create,
  ]), ['m_x_idx']);
  // DROP TYPE of an enum sharing a live index's name (they coexist,
  // measured) must not kill the index.
  assert.deepEqual(miss(idx('m_x_idx'), [
    "CREATE TYPE public.m_x_idx AS ENUM ('a');"
    + ' CREATE INDEX m_x_idx ON public.m (id);'
    + ' DROP TYPE public.m_x_idx;',
  ]), []);
});

test('62H planted: ALTER ADD GENERATED IDENTITY sequence squats IF NOT EXISTS', () => {
  const idx = (name, cols = 'id') => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // 57H tracked identity sequences from CREATE TABLE / ADD COLUMN,
  // but ALTER TABLE ... ALTER COLUMN x ADD GENERATED ... AS
  // IDENTITY creates the same auto-named sequence (m_x_seq,
  // measured in PostgreSQL 17.5) and replay registered nothing:
  // a squatted CREATE INDEX IF NOT EXISTS registered live.
  for (const addIdentity of [
    'ALTER TABLE public.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;',
    'ALTER TABLE public.m ALTER x ADD GENERATED BY DEFAULT AS IDENTITY;',
    'ALTER TABLE IF EXISTS ONLY public.m ALTER COLUMN x'
      + ' ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 5);',
    'ALTER TABLE public.m ALTER COLUMN "x" ADD GENERATED ALWAYS AS IDENTITY;',
    'ALTER TABLE public.m ADD COLUMN y int,'
      + ' ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;',
  ]) {
    assert.deepEqual(miss(idx('m_x_seq'), [
      `CREATE TABLE public.m (id text, x int NOT NULL); ${addIdentity}`
      + ' CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
    ]), ['m_x_seq'], addIdentity);
    assert.deepEqual(miss(idx('m_x_seq'), [
      `CREATE TABLE public.m (id text, x int NOT NULL); ${addIdentity}`
      + ' CREATE UNIQUE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
    ]), ['m_x_seq'], addIdentity);
  }
  // Away-schema / TEMP identity sequences do not block public
  // (measured: sequence lives in the table's schema / pg_temp).
  assert.deepEqual(miss(idx('m_x_seq'), [
    'CREATE TABLE other.m (id text, x int NOT NULL);'
    + ' ALTER TABLE other.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
  ]), []);
  assert.deepEqual(miss(idx('m_x_seq'), [
    'CREATE TEMP TABLE m (id text, x int NOT NULL);'
    + ' ALTER TABLE m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
  ]), []);
  // A generated (non-identity) column creates no sequence, and
  // SET GENERATED on an existing identity creates no second one
  // (both measured) -- neither may false-missing / dedup.
  assert.deepEqual(miss(idx('m_g_seq'), [
    'CREATE TABLE public.m (id text, x int NOT NULL);'
    + ' ALTER TABLE public.m ADD COLUMN g int'
    + ' GENERATED ALWAYS AS (x + 1) STORED;'
    + ' CREATE INDEX IF NOT EXISTS m_g_seq ON public.m (id);',
  ]), []);
  assert.deepEqual(miss(idx('m_x_seq1'), [
    'CREATE TABLE public.m (id text, x int GENERATED ALWAYS AS IDENTITY);'
    + ' ALTER TABLE public.m ALTER COLUMN x SET GENERATED BY DEFAULT;'
    + ' CREATE INDEX IF NOT EXISTS m_x_seq1 ON public.m (id);',
  ]), []);
});

test('62H planted: identity sequence squats CREATE TABLE; dedup + LIKE copy', () => {
  const decl = (kind, name, cols = 'x') => 'model M {\n'
    + '  id String @id\n  x String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  // Squatted CREATE TABLE IF NOT EXISTS: inline unique never exists.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE public.s (id text, x int NOT NULL);'
    + ' ALTER TABLE public.s ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE TABLE IF NOT EXISTS public.s_x_seq (id text, x text,'
    + ' CONSTRAINT m_x_key UNIQUE (x));',
  ]), ['m_x_key']);
  // Auto-name dedups around a pre-existing squatter (measured:
  // m_x_seq1), so the sequence blocks that name, not m_x_seq.
  assert.deepEqual(miss(decl('index', 'm_x_seq1', 'id'), [
    'CREATE TABLE public.m_x_seq (a text);'
    + ' CREATE TABLE public.m (id text, x int NOT NULL);'
    + ' ALTER TABLE public.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE INDEX IF NOT EXISTS m_x_seq1 ON public.m (id);',
  ]), ['m_x_seq1']);
  // LIKE INCLUDING IDENTITY copies an ALTER-added identity sequence
  // under the copy's auto name (measured), squatting IF NOT EXISTS.
  assert.deepEqual(miss(decl('index', 'lk_x_seq', 'id'), [
    'CREATE TABLE public.m (id text, x int NOT NULL);'
    + ' ALTER TABLE public.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE TABLE public.lk (LIKE public.m INCLUDING IDENTITY);'
    + ' CREATE INDEX IF NOT EXISTS lk_x_seq ON public.m (id);',
  ]), ['lk_x_seq']);
});

test('62H planted: identity sequence lifecycle (drop/rename/set-schema)', () => {
  const idx = (name) => 'model M {\n  id String @id\n  x String\n'
    + `  @@index([id], map: "${name}")\n  @@map("m")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const add = 'CREATE TABLE public.m (id text, x int NOT NULL);'
    + ' ALTER TABLE public.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;';
  const create = 'CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);';
  // DROP IDENTITY drops the sequence (measured); the identical
  // IF NOT EXISTS creation then registers.
  assert.deepEqual(miss(idx('m_x_seq'), [
    add, create,
    'ALTER TABLE public.m ALTER COLUMN x DROP IDENTITY;', create,
  ]), []);
  assert.deepEqual(miss(idx('m_x_seq'), [
    add,
    'ALTER TABLE public.m ALTER x DROP IDENTITY IF EXISTS;', create,
  ]), []);
  // DROP IDENTITY IF EXISTS on a serial column is a no-op in
  // PostgreSQL -- the serial sequence stays and keeps squatting.
  assert.deepEqual(miss(idx('m_x_seq'), [
    'CREATE TABLE public.m (id text, x serial);'
    + ' ALTER TABLE public.m ALTER COLUMN x DROP IDENTITY IF EXISTS;',
    create,
  ]), ['m_x_seq']);
  // DROP COLUMN drops the identity sequence with it (measured).
  assert.deepEqual(miss(idx('m_x_seq'), [
    add, 'ALTER TABLE public.m DROP COLUMN x;', create,
  ]), []);
  // Rename column/table: sequence name does not follow (measured),
  // only its owner pointer moves -- dropping the renamed column
  // then frees the original sequence name.
  assert.deepEqual(miss(idx('m_x_seq'), [
    add,
    'ALTER TABLE public.m RENAME COLUMN x TO y;'
    + ' ALTER TABLE public.m RENAME TO m2;', create,
  ]), ['m_x_seq']);
  assert.deepEqual(miss(idx('m_x_seq'), [
    add,
    'ALTER TABLE public.m RENAME COLUMN x TO y;'
    + ' ALTER TABLE public.m DROP COLUMN y;', create,
  ]), []);
  // SET SCHEMA moves the sequence with its table (measured):
  // away heals the public creation, into public blocks it.
  assert.deepEqual(miss(idx('m_x_seq'), [
    add, 'ALTER TABLE public.m SET SCHEMA other;', create,
  ]), []);
  assert.deepEqual(miss(idx('m_x_seq'), [
    'CREATE TABLE other.m (id text, x int NOT NULL);'
    + ' ALTER TABLE other.m ALTER COLUMN x ADD GENERATED ALWAYS AS IDENTITY;'
    + ' ALTER TABLE other.m SET SCHEMA public;', create,
  ]), ['m_x_seq']);
  // Renaming the sequence itself moves the squat.
  assert.deepEqual(miss(idx('m_x_seq'), [
    add, 'ALTER SEQUENCE public.m_x_seq RENAME TO other_seq;', create,
  ]), []);
});

test('63H planted: ADD COLUMN IF NOT EXISTS on existing column is a no-op', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // PostgreSQL: ADD COLUMN IF NOT EXISTS on an existing column is
  // a NOTICE no-op -- the UNIQUE/PK in the column definition never
  // exists. Replay registered it live (column existence untracked,
  // the residual documented since 57H) and the declared unique
  // passed. Named, unnamed and PK forms all fail closed now.
  for (const add of [
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text'
      + ' CONSTRAINT m_x_key UNIQUE;',
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS "x" text UNIQUE;',
    'ALTER TABLE public.m ADD COLUMN y text,'
      + ' ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]) {
    assert.deepEqual(miss(decl('unique', 'm_x_key'), [base + add]),
      ['m_x_key'], add);
  }
  assert.deepEqual(miss(decl('unique', 'm_pkey'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text PRIMARY KEY;',
  ]), ['m_pkey']);
  assert.deepEqual(miss(decl('unique', 'm_pkey'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text'
      + ' CONSTRAINT m_pkey PRIMARY KEY;',
  ]), ['m_pkey']);
  // Duplicate IF NOT EXISTS in one statement: first adds the
  // column, second no-ops exactly like PostgreSQL.
  assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS y text,'
      + ' ADD COLUMN IF NOT EXISTS y text UNIQUE;',
  ]), ['m_y_key']);
  // Legit new column (IF NOT EXISTS or plain) still registers --
  // named and unnamed -- no false-missing.
  assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS y text'
      + ' CONSTRAINT m_y_key UNIQUE;',
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS y text UNIQUE;',
  ]), []);
  // Unknown column (no CREATE TABLE in the fragment) is unproven
  // and registers as before -- suppression only on proof.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), []);
  // TEMP table shadows public: the no-op is on the temp column,
  // so nothing registers as a public unique.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TEMP TABLE m (id text, x text);'
    + ' ALTER TABLE m ADD COLUMN IF NOT EXISTS x text'
    + ' CONSTRAINT m_x_key UNIQUE;',
  ]), ['m_x_key']);
});

test('63H planted: phantom serial/identity sequence; LIKE copies columns', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // Serial/identity on an existing column creates no sequence, so
  // it must not squat a later CREATE INDEX IF NOT EXISTS (the
  // phantom sequence false-missinged the real index before).
  for (const add of [
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x serial;',
    'ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x int'
      + ' GENERATED ALWAYS AS IDENTITY;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_seq', 'id'), [
      base + add + ' CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
    ]), [], add);
  }
  // Legit new serial column: its sequence really squats.
  assert.deepEqual(miss(decl('index', 'm_y_seq', 'id'), [
    base + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS y serial;'
    + ' CREATE INDEX IF NOT EXISTS m_y_seq ON public.m (id);',
  ]), ['m_y_seq']);
  // LIKE always copies column definitions, so a copied column is
  // proven-existing on the new table.
  assert.deepEqual(miss(decl('unique', 'dst_x_key', 'x', 'dst'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE TABLE public.dst (LIKE public.src);'
    + ' ALTER TABLE public.dst ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), ['dst_x_key']);
  assert.deepEqual(miss(decl('unique', 'dst_y_key', 'y', 'dst'), [
    'CREATE TABLE public.src (id text, x text);'
    + ' CREATE TABLE public.dst (LIKE public.src);'
    + ' ALTER TABLE public.dst ADD COLUMN IF NOT EXISTS y text UNIQUE;',
  ]), []);
  // A squatted CREATE TABLE IF NOT EXISTS body proves nothing:
  // its z column never existed, so adding z for real registers.
  assert.deepEqual(miss(decl('unique', 'm_z_key', 'z'), [
    base + ' CREATE TABLE IF NOT EXISTS public.m (id text, z text);'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS z text UNIQUE;',
  ]), []);
});

test('63H planted: column existence lifecycle (drop/rename/set-schema)', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // Plain ADD COLUMN proves existence for a later IF NOT EXISTS.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE public.m (id text);'
    + ' ALTER TABLE public.m ADD COLUMN x text;'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), ['m_x_key']);
  // DROP COLUMN heals: re-adding the column creates the unique.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m DROP COLUMN x;'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), []);
  // RENAME COLUMN moves proof to the new name and frees the old.
  assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [
    base + ' ALTER TABLE public.m RENAME COLUMN x TO y;'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS y text UNIQUE;',
  ]), ['m_y_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m RENAME COLUMN x TO y;'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), []);
  // RENAME TABLE / SET SCHEMA / schema rename carry proof along.
  assert.deepEqual(miss(decl('unique', 'm2_x_key', 'x', 'm2'), [
    base + ' ALTER TABLE public.m RENAME TO m2;'
    + ' ALTER TABLE public.m2 ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), ['m2_x_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE other.m (id text, x text);'
    + ' ALTER TABLE other.m SET SCHEMA public;'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), ['m_x_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER SCHEMA public RENAME TO other;'
    + ' ALTER TABLE other.m ADD COLUMN IF NOT EXISTS x text UNIQUE;'
    + ' ALTER SCHEMA other RENAME TO public;',
  ]), ['m_x_key']);
  // DROP TABLE + recreate without x: x is new again.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' DROP TABLE public.m; CREATE TABLE public.m (id text);'
    + ' ALTER TABLE public.m ADD COLUMN IF NOT EXISTS x text UNIQUE;',
  ]), []);
});

test('64H planted: ADD without COLUMN keyword registers its objects', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // PostgreSQL: COLUMN is optional -- ADD [COLUMN] [IF NOT EXISTS].
  // Replay required COLUMN, so a legit ADD y text UNIQUE was
  // invisible (false-missing) named, unnamed and PK alike.
  for (const add of [
    'ALTER TABLE public.m ADD y text UNIQUE;',
    'ALTER TABLE public.m ADD y text CONSTRAINT m_y_key UNIQUE;',
    'ALTER TABLE public.m ADD IF NOT EXISTS y text UNIQUE;',
    'ALTER TABLE public.m ADD "y" text UNIQUE;',
    'ALTER TABLE public.m ADD z text, ADD y text UNIQUE;',
  ]) {
    assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [base + add]),
      [], add);
  }
  assert.deepEqual(miss(decl('unique', 'm_pkey'), [
    'CREATE TABLE public.m (id text);'
    + ' ALTER TABLE public.m ADD x text PRIMARY KEY;',
  ]), []);
  // Serial/identity sequence squats exactly like the COLUMN form.
  for (const add of [
    'ALTER TABLE public.m ADD y serial;',
    'ALTER TABLE public.m ADD y int GENERATED ALWAYS AS IDENTITY;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_y_seq', 'id'), [
      base + add + ' CREATE INDEX IF NOT EXISTS m_y_seq ON public.m (id);',
    ]), ['m_y_seq'], add);
  }
  // Table-constraint actions never match as a column: ADD
  // CONSTRAINT / ADD UNIQUE still register via their own events,
  // and ALTER COLUMN ... ADD GENERATED creates no phantom
  // m_generated_seq sequence.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m ADD CONSTRAINT m_x_key UNIQUE (x);',
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m ADD UNIQUE (x);',
  ]), []);
  assert.deepEqual(miss(decl('index', 'm_generated_seq', 'id'), [
    'CREATE TABLE public.m (id int, x text);'
    + ' ALTER TABLE public.m ALTER COLUMN id'
    + ' ADD GENERATED ALWAYS AS IDENTITY;'
    + ' CREATE INDEX IF NOT EXISTS m_generated_seq ON public.m (id);',
  ]), []);
});

test('64H planted: ADD IF NOT EXISTS without COLUMN on existing column no-ops', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // 63H suppression must cover the keyword-less spelling too:
  // the UNIQUE/PK/sequence in the definition never exists.
  for (const add of [
    'ALTER TABLE public.m ADD IF NOT EXISTS x text UNIQUE;',
    'ALTER TABLE public.m ADD IF NOT EXISTS x text'
      + ' CONSTRAINT m_x_key UNIQUE;',
    'ALTER TABLE public.m ADD IF NOT EXISTS "x" text UNIQUE;',
  ]) {
    assert.deepEqual(miss(decl('unique', 'm_x_key'), [base + add]),
      ['m_x_key'], add);
  }
  assert.deepEqual(miss(decl('unique', 'm_pkey'), [
    base + ' ALTER TABLE public.m ADD IF NOT EXISTS x text PRIMARY KEY;',
  ]), ['m_pkey']);
  for (const add of [
    'ALTER TABLE public.m ADD IF NOT EXISTS x serial;',
    'ALTER TABLE public.m ADD IF NOT EXISTS x int'
      + ' GENERATED ALWAYS AS IDENTITY;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_seq', 'id'), [
      base + add + ' CREATE INDEX IF NOT EXISTS m_x_seq ON public.m (id);',
    ]), [], add);
  }
  // Duplicate keyword-less IF NOT EXISTS in one statement: first
  // adds the column, second no-ops exactly like PostgreSQL.
  assert.deepEqual(miss(decl('unique', 'm_y_key', 'y'), [
    base + ' ALTER TABLE public.m ADD IF NOT EXISTS y text,'
      + ' ADD IF NOT EXISTS y text UNIQUE;',
  ]), ['m_y_key']);
});

test('64H planted: DROP without COLUMN keyword removes owned objects', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // DROP [COLUMN] [IF EXISTS] x: replay required COLUMN, so the
  // dropped column's unique stayed live forever (false-pass).
  for (const drop of [
    'ALTER TABLE public.m DROP x;',
    'ALTER TABLE public.m DROP IF EXISTS x;',
    'ALTER TABLE public.m DROP x CASCADE;',
    'ALTER TABLE public.m DROP IF EXISTS x CASCADE;',
  ]) {
    assert.deepEqual(miss(decl('unique', 'm_x_key'), [
      'CREATE TABLE public.m (id text, x text UNIQUE);' + drop,
    ]), ['m_x_key'], drop);
  }
  // Proven existence heals: re-adding x for real registers.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m DROP x;'
      + ' ALTER TABLE public.m ADD IF NOT EXISTS x text UNIQUE;',
  ]), []);
  // DROP CONSTRAINT is not a column drop, and ALTER COLUMN
  // sub-actions (DROP IDENTITY / DROP NOT NULL) keep the column
  // and its unique live.
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' ALTER TABLE public.m ADD CONSTRAINT m_x_key UNIQUE (x);'
      + ' ALTER TABLE public.m DROP CONSTRAINT m_x_key;',
  ]), ['m_x_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE public.m (id int GENERATED ALWAYS AS IDENTITY,'
      + ' x text UNIQUE);'
      + ' ALTER TABLE public.m ALTER COLUMN id DROP IDENTITY;',
  ]), []);
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    'CREATE TABLE public.m (id text, x text UNIQUE);'
      + ' ALTER TABLE public.m ALTER COLUMN x DROP NOT NULL;',
  ]), []);
});

test('65H planted: SELECT INTO table squats CREATE INDEX/TABLE IF NOT EXISTS', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  // PostgreSQL: SELECT ... INTO [TEMP|UNLOGGED] [TABLE] name creates
  // a real table (relkind r, measured PG17.5), so a later CREATE
  // INDEX IF NOT EXISTS under that name is a NOTICE no-op. Replay
  // scanned only CREATE <relation> forms, so the squatted index
  // registered live and the declared index passed.
  for (const into of [
    'SELECT 1 AS x INTO public.m_x_idx;',
    'SELECT 1 AS x INTO TABLE public.m_x_idx;',
    'SELECT 1 AS x INTO UNLOGGED TABLE public.m_x_idx;',
    'SELECT x INTO public.m_x_idx FROM public.m;',
    'SELECT 1 AS x INTO "m_x_idx";',
    'WITH q AS (SELECT 1 AS x) SELECT * INTO public.m_x_idx FROM q;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + into + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
    ]), ['m_x_idx'], into);
  }
  // Squatted CREATE TABLE IF NOT EXISTS: its inline unique never
  // exists, exactly like a CREATE TABLE squatter (56H).
  assert.deepEqual(miss(decl('unique', 'n_x_key', 'x', 'n'), [
    base + ' SELECT 1 AS x INTO public.n;'
      + ' CREATE TABLE IF NOT EXISTS public.n (x text UNIQUE);',
  ]), ['n_x_key']);
  // Auto-names dedup around the SELECT INTO table (measured:
  // ADD UNIQUE (x) lands as m_x_key1, not m_x_key).
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + ' SELECT 1 AS x INTO public.m_x_key;'
      + ' ALTER TABLE public.m ADD UNIQUE (x);',
  ]), ['m_x_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key1'), [
    base + ' SELECT 1 AS x INTO public.m_x_key;'
      + ' ALTER TABLE public.m ADD UNIQUE (x);',
  ]), []);
  // Away-schema and TEMP squatters do not block public creation.
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' SELECT 1 AS x INTO other.m_x_idx;'
      + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' SELECT 1 AS x INTO TEMP TABLE m_x_idx;'
      + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
  ]), []);
});

test('65H planted: SELECT INTO lifecycle (drop/rename/set-schema) heals', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  const create = ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);';
  // The SELECT INTO table is a plain table: dropping, renaming or
  // moving it away heals the identical IF NOT EXISTS creation.
  for (const heal of [
    ' DROP TABLE public.m_x_idx;',
    ' ALTER TABLE public.m_x_idx RENAME TO squat;',
    ' ALTER TABLE public.m_x_idx SET SCHEMA other;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + ' SELECT 1 AS x INTO public.m_x_idx;' + heal + create,
    ]), [], heal);
  }
  // Renaming / moving a SELECT INTO table ONTO the index name
  // squats it exactly like a direct creation.
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' SELECT 1 AS x INTO public.squat;'
      + ' ALTER TABLE public.squat RENAME TO m_x_idx;' + create,
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' SELECT 1 AS x INTO other.m_x_idx;'
      + ' ALTER TABLE other.m_x_idx SET SCHEMA public;' + create,
  ]), ['m_x_idx']);
});

test('65H planted: non-creation INTO forms never squat', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  const create = ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);';
  // INSERT INTO ... SELECT creates no relation; PL/pgSQL SELECT
  // INTO <variable> lives in a dollar-quoted body (stripped, 45H);
  // comment/string text is not DDL. None may squat the index name.
  for (const noise of [
    ' INSERT INTO public.m_x_idx SELECT 1;',
    ' CREATE FUNCTION f() RETURNS void AS $$ BEGIN'
      + ' SELECT x INTO m_x_idx FROM public.m; END $$ LANGUAGE plpgsql;',
    ' -- SELECT 1 AS x INTO public.m_x_idx\n SELECT 1;',
    " SELECT 'SELECT 1 AS x INTO public.m_x_idx';",
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + noise + create,
    ]), [], noise);
  }
  // A quoted "into" column / AS into alias is not the INTO clause:
  // no phantom relation named after the following FROM keyword.
  for (const noise of [
    ' CREATE TABLE public.ti ("into" int); SELECT "into" FROM public.ti;',
    ' SELECT 1 AS into FROM public.m;',
  ]) {
    assert.deepEqual(miss(decl('index', 'from'), [
      base + noise + ' CREATE INDEX IF NOT EXISTS "from" ON public.m (x);',
    ]), [], noise);
  }
});

test('66H planted: RECURSIVE VIEW squats CREATE INDEX/TABLE IF NOT EXISTS', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  const rec = (name) => ` CREATE RECURSIVE VIEW ${name} (x) AS`
    + ` SELECT 1 UNION ALL SELECT x + 1 FROM ${name.split('.').pop()} WHERE x < 3;`;
  // PostgreSQL: CREATE [OR REPLACE] [TEMP] RECURSIVE VIEW x creates
  // a real view (relkind v, measured PG17.5), so a later CREATE
  // INDEX IF NOT EXISTS under that name is a NOTICE no-op. Replay
  // required VIEW immediately after CREATE/OR REPLACE/TEMP, so the
  // squatted index registered live and the declared index passed.
  for (const view of [
    rec('public.m_x_idx'),
    ' CREATE OR REPLACE RECURSIVE VIEW public.m_x_idx (x) AS'
      + ' SELECT 1 UNION ALL SELECT x + 1 FROM m_x_idx WHERE x < 3;',
    ' CREATE RECURSIVE VIEW "m_x_idx" (x) AS'
      + ' SELECT 1 UNION ALL SELECT x + 1 FROM "m_x_idx" WHERE x < 3;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + view + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
    ]), ['m_x_idx'], view);
  }
  // Squatted CREATE TABLE IF NOT EXISTS: its inline unique never
  // exists, exactly like a plain VIEW squatter (56H).
  assert.deepEqual(miss(decl('unique', 'n_x_key', 'x', 'n'), [
    base + rec('public.n')
      + ' CREATE TABLE IF NOT EXISTS public.n (x text UNIQUE);',
  ]), ['n_x_key']);
  // Auto-names dedup around the recursive view (measured:
  // ADD UNIQUE (x) lands as m_x_key1, not m_x_key).
  assert.deepEqual(miss(decl('unique', 'm_x_key'), [
    base + rec('public.m_x_key')
      + ' ALTER TABLE public.m ADD UNIQUE (x);',
  ]), ['m_x_key']);
  assert.deepEqual(miss(decl('unique', 'm_x_key1'), [
    base + rec('public.m_x_key')
      + ' ALTER TABLE public.m ADD UNIQUE (x);',
  ]), []);
  // Adoption inventory counts recursive views as views (66H).
  assert.equal(customSqlInventory([
    'CREATE RECURSIVE VIEW v1 (x) AS SELECT 1;'
      + ' CREATE TEMP RECURSIVE VIEW v2 (x) AS SELECT 1;'
      + ' WITH RECURSIVE q(x) AS (SELECT 1) SELECT * FROM q;',
  ]).views, 2);
  // Away-schema and TEMP recursive views do not block public creation.
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + rec('other.m_x_idx')
      + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
  ]), []);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' CREATE TEMP RECURSIVE VIEW m_x_idx (x) AS'
      + ' SELECT 1 UNION ALL SELECT x + 1 FROM m_x_idx WHERE x < 3;'
      + ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);',
  ]), []);
});

test('66H planted: RECURSIVE VIEW lifecycle (drop/rename/set-schema) heals', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  const create = ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);';
  const rec = (name) => ` CREATE RECURSIVE VIEW ${name} (x) AS`
    + ` SELECT 1 UNION ALL SELECT x + 1 FROM ${name.split('.').pop()} WHERE x < 3;`;
  // A recursive view is a plain view: dropping, renaming or moving
  // it away heals the identical IF NOT EXISTS creation.
  for (const heal of [
    ' DROP VIEW public.m_x_idx;',
    ' ALTER VIEW public.m_x_idx RENAME TO squat;',
    ' ALTER VIEW public.m_x_idx SET SCHEMA other;',
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + rec('public.m_x_idx') + heal + create,
    ]), [], heal);
  }
  // Renaming / moving a recursive view ONTO the index name squats
  // it exactly like a direct creation.
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + rec('public.squat')
      + ' ALTER VIEW public.squat RENAME TO m_x_idx;' + create,
  ]), ['m_x_idx']);
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + rec('other.m_x_idx')
      + ' ALTER VIEW other.m_x_idx SET SCHEMA public;' + create,
  ]), ['m_x_idx']);
});

test('66H planted: non-creation RECURSIVE forms never squat', () => {
  const decl = (kind, name, cols = 'x', tbl = 'm') => 'model M {\n'
    + '  id String @id\n  x String\n  y String\n  z String\n'
    + `  @@${kind}([${cols}], map: "${name}")\n  @@map("${tbl}")\n}`;
  const miss = (schema, sql) => indexDrift(schema, sql).missing.map((d) => d.name);
  const base = 'CREATE TABLE public.m (id text, x text);';
  const create = ' CREATE INDEX IF NOT EXISTS m_x_idx ON public.m (x);';
  // WITH RECURSIVE is a query, not a relation; a quoted "recursive"
  // view name is the relation itself (tracked as a plain view, and
  // only under that name); comment/string text is not DDL. None may
  // squat the index name.
  for (const noise of [
    ' WITH RECURSIVE q(x) AS (SELECT 1 UNION ALL'
      + ' SELECT x + 1 FROM q WHERE x < 3) SELECT * FROM q;',
    ' CREATE VIEW public.m_x_idx AS WITH RECURSIVE q(x) AS'
      + ' (SELECT 1) SELECT * FROM q; DROP VIEW public.m_x_idx;',
    ' -- CREATE RECURSIVE VIEW public.m_x_idx (x) AS SELECT 1\n SELECT 1;',
    " SELECT 'CREATE RECURSIVE VIEW public.m_x_idx (x) AS SELECT 1';",
  ]) {
    assert.deepEqual(miss(decl('index', 'm_x_idx'), [
      base + noise + create,
    ]), [], noise);
  }
  // CREATE VIEW "recursive" registers only the name recursive:
  // no phantom squat on the following index name.
  assert.deepEqual(miss(decl('index', 'm_x_idx'), [
    base + ' CREATE VIEW public."recursive" AS SELECT 1 AS x;' + create,
  ]), []);
});
