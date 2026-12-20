// Plan §8 static tenancy guards (CI-blocking, fs-only, no DB, no deps).
//
//   node scripts/saas/ci-guards.mjs
//
// Checks (master plan §8, "Add an ESLint rule / grep CI check"):
//   1. no `new PrismaClient` anywhere (Prisma removed, chunk G);
//   2. no `$queryRawUnsafe` outside the tenant-scoped PrismaService
//      (raw SQL must run on a client whose pool sets app.tenant_id);
//   3. no model without `tenantId` (except the global reference
//      tables, which are intentionally RLS-exempt).
//
// Model catalogue: apps/backend/src/common/lane-d-model-metadata.ts
// (chunk G deleted schema.prisma; the metadata is the surviving
// machine-readable model list).
//
// Slice A (2026-12-07) adds — the tenantId/tenant_id mismatch class
// (migration 20261207093000 used "tenantId" in SQL; the real column is
// "tenant_id", P3018):
//   4. every tenantId field maps to the tenant_id column (tenant-map);
//   5. no migration SQL references a model field name where the column
//      is renamed, and no quoted/bare "tenantId" identifier in
//      backend migration SQL (migration-sql);
//   6. schema <-> migration column drift: every scalar column of every
//      model exists in its table's migrations (CREATE TABLE / ADD
//      COLUMN), and no live model points at a dropped table
//      (migration-drift). Caught the StorageDailyGauge / SwuDailyCounter
//      `createdAt` columns that shipped in the schema but never in a
//      migration;
//   7. every tenant-scoped table has RLS ENABLE + FORCE +
//      tenant_isolation policy + tenant_id_guard trigger, counting
//      direct statements and the DO-loop ARRAY form used by the inbox /
//      sales-channel migrations (migration-rls);
//   8. backend raw SQL never references tenantId — backend columns are
//      tenant_id (raw-sql-tenant-column). Platform-api is DIFFERENT and
//      deliberately excluded here: its schema has no @map, so its
//      columns really are "tenantId" (the two WHERE "tenantId" sites in
//      its email/sms balance services are correct).
//
// A failure prints the offending sites and exits 1. The allowlists are
// deliberately small and commented — adding an entry is a security
// decision, not a formatting fix.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const BACKEND_SRC = join(ROOT, 'apps/backend/src');
const PLATFORM_SRC = join(ROOT, 'apps/platform-api/src');
const BACKEND_METADATA = join(
  ROOT,
  'apps/backend/src/common/lane-d-model-metadata.ts',
);
const BACKEND_MIGRATIONS = join(ROOT, 'apps/backend/prisma/migrations');
const BACKEND_PRISMA = join(ROOT, 'apps/backend/prisma');

// --- Check 1 allowlist -------------------------------------------------
// Empty since chunk G: Prisma is removed, so ANY `new PrismaClient`
// construction in backend/platform src is a regression.
const PRISMA_CLIENT_ALLOWLIST = new Set([]);

// --- Check 2 allowlist -------------------------------------------------
// The single sanctioned raw-SQL definition site: PrismaService.rawQuery
// runs through TenantPrismaManager.getClient(effectiveTenantId()), i.e.
// a tenant-scoped pool. Every other call site must use one of the
// tenant-scoped receivers below in a file that injects PrismaService.
const RAW_SQL_DEFINITION_SITE =
  'apps/backend/src/prisma/prisma.service.ts';
const RAW_SQL_RECEIVERS = ['this.prisma', 'tx', 'client', 'prisma', 'legacyTx'];
// A DatabaseService withTenant executor (inbox/response-time-stats.ts):
// the SQL predicates on tenant_id = $1 and the only legacy caller passes
// its tenant-scoped PrismaService, so 'executor' is tenant-scoped there.
const RAW_SQL_EXECUTOR_FILES = new Set([
  'apps/backend/src/inbox/response-time-stats.ts',
]);
// Lane-D pinned receivers, per file only (never a blanket receiver name):
// - orders: `delegateTx` is the LaneDPinnedClient tx handed to the
//   delegateClient().$transaction callback — bound to ONE withTenant
//   transaction (RLS FORCE + explicit tenant_id predicates in the SQL).
// - tenant-data: `this.db` is the LaneDPinnedClient; export/purge queries
//   bind the target tenant as $1 (lane-D raw() routes them through
//   withTenant(that tenant)) and the catalog-discovery SELECTs carry no
//   tenant rows (system-lookup tx).
const RAW_SQL_PINNED_RECEIVERS = new Map([
  ['apps/backend/src/orders/orders.service.ts', new Set(['delegateTx'])],
  ['apps/backend/src/provisioning/tenant-data.service.ts', new Set(['this.db'])],
]);

// --- Check 3 allowlist -------------------------------------------------
// Global reference tables: intentionally RLS-exempt, no tenant_id column
// (rls_smoke_test.sql asserts they stay readable by the app role).
const GLOBAL_MODELS = new Set([
  'PaymentOption',
  'MarketingPlatform',
  'SourcePlatform',
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'generated' || entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      if (entry.name.endsWith('.spec.ts')) continue;
      out.push(full);
    }
  }
  return out;
}

function rel(path) {
  return relative(ROOT, path);
}

let failures = 0;
function fail(check, message) {
  failures += 1;
  console.log(`FAIL [${check}] ${message}`);
}

function checkPrismaClient() {
  const files = [...walk(BACKEND_SRC), ...walk(PLATFORM_SRC)];
  let sites = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('new PrismaClient')) continue;
    sites += 1;
    if (!PRISMA_CLIENT_ALLOWLIST.has(rel(file))) {
      fail(
        'prisma-client',
        `${rel(file)} constructs a PrismaClient — Prisma is removed ` +
          '(chunk G); use the tenant-scoped DatabaseService instead',
      );
    }
  }
  console.log(
    `check prisma-client: ${sites} construction site(s), ` +
      `${PRISMA_CLIENT_ALLOWLIST.size} allowlisted`,
  );
}

function checkRawSql() {
  const files = [...walk(BACKEND_SRC), ...walk(PLATFORM_SRC)];
  let sites = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const path = rel(file);
    let idx = text.indexOf('$queryRawUnsafe');
    if (idx === -1) continue;
    if (path === RAW_SQL_DEFINITION_SITE) {
      sites += 1;
      continue; // the wrapper itself
    }
    if (text.includes('new PrismaClient')) {
      fail(
        'raw-sql',
        `${path} calls $queryRawUnsafe in a file that constructs its own ` +
          'PrismaClient — raw SQL must run on the tenant-scoped client',
      );
    }
    if (
      !text.includes('PrismaService') &&
      !text.includes('TenantPrismaManager') &&
      !text.includes('DatabaseService')
    ) {
      fail(
        'raw-sql',
        `${path} calls $queryRawUnsafe but references neither PrismaService, ` +
          'TenantPrismaManager nor DatabaseService — raw SQL must run on the tenant-scoped client',
      );
    }
    while (idx !== -1) {
      // Only actual call sites: skip type members / comments mentioning
      // $queryRawUnsafe without a receiver-dot + call paren.
      const isCall =
        text[idx - 1] === '.' &&
        /^\$queryRawUnsafe\s*(<[^;]*?>)?\s*\(/.test(text.slice(idx));
      if (!isCall) {
        idx = text.indexOf('$queryRawUnsafe', idx + 1);
        continue;
      }
      sites += 1;
      const before = text.slice(Math.max(0, idx - 120), idx);
      // Receiver, unwrapping a cast: (client as any).$queryRawUnsafe
      const cast = before.match(/\(\s*([\w.]+)\s+as\s+any\s*\)\.$/);
      const receiver = cast
        ? `${cast[1]}.`
        : (before.trimEnd().split(/\s+/).pop() ?? '');
      const ok =
        RAW_SQL_RECEIVERS.some((r) => receiver.endsWith(`${r}.`)) ||
        (receiver === 'executor.' && RAW_SQL_EXECUTOR_FILES.has(path)) ||
        (RAW_SQL_PINNED_RECEIVERS.get(path)?.has(receiver.slice(0, -1)) ??
          false);
      if (!ok) {
        const line = text.slice(0, idx).split('\n').length;
        fail(
          'raw-sql',
          `${path}:${line} calls $queryRawUnsafe on an unexpected receiver ` +
            `(${JSON.stringify(receiver)}) — expected one of ${RAW_SQL_RECEIVERS.join(', ')}`,
        );
      }
      idx = text.indexOf('$queryRawUnsafe', idx + 1);
    }
  }
  console.log(`check raw-sql: ${sites} $queryRawUnsafe call site(s)`);
}

function checkSchema(models) {
  const offenders = models
    .filter((m) => !m.fields.some((f) => f.field === 'tenantId'))
    .map((m) => m.name)
    .filter((name) => !GLOBAL_MODELS.has(name));
  for (const name of offenders) {
    fail(
      'schema',
      `model ${name} has no tenantId field — every tenant-scoped model ` +
        'must carry tenantId (or be added to GLOBAL_MODELS with a reason)',
    );
  }
  console.log(
    `check schema: ${models.length} models, ` +
      `${models.length - offenders.length - GLOBAL_MODELS.size} tenant-scoped, ` +
      `${GLOBAL_MODELS.size} global`,
  );
}

// --- Model metadata parsing ---------------------------------------------
// lane-d-model-metadata.ts is a generated TS file whose LANE_D_MODELS
// object literal is plain JSON:
//   model -> [table, fields, relations, uniques]
//   field -> [name, column, kind, enumType?, literalDefault?]
function parseSchema() {
  const text = readFileSync(BACKEND_METADATA, 'utf8');
  const start = text.indexOf('{', text.indexOf('LANE_D_MODELS'));
  const end = text.lastIndexOf('} as unknown');
  if (start === -1 || end === -1) {
    throw new Error(`cannot locate LANE_D_MODELS object in ${BACKEND_METADATA}`);
  }
  const raw = JSON.parse(text.slice(start, end + 1));
  return Object.entries(raw).map(([name, model]) => ({
    name,
    table: model[0],
    fields: model[1].map((f) => ({
      field: f[0],
      column: f[1],
      type: f[2],
      isScalar: true,
    })),
  }));
}

checkPrismaClient();
checkRawSql();
checkSchema(parseSchema());

function migrationFiles() {
  return readdirSync(BACKEND_MIGRATIONS, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(BACKEND_MIGRATIONS, e.name, 'migration.sql'))
    .filter((f) => existsSync(f));
}

function stripSqlComments(sql) {
  return sql
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

// --- Check 4: tenantId always maps to the tenant_id column -------------
// The 20261207093000 P3018 came from exactly this confusion: the model
// field is tenantId, the column is tenant_id. Every tenantId field in
// the metadata must map to tenant_id as a string.
function checkTenantMap(models) {
  let checked = 0;
  const dual = [];
  for (const model of models) {
    let hasTenantId = false;
    for (const f of model.fields) {
      if (f.field === 'tenant_id') {
        fail(
          'tenant-map',
          `model ${model.name} has a field literally named tenant_id — ` +
            'the field is tenantId, the column is tenant_id; never merge them',
        );
      }
      if (f.field !== 'tenantId') continue;
      hasTenantId = true;
      checked += 1;
      if (f.type !== 'string') {
        fail(
          'tenant-map',
          `model ${model.name}.tenantId must be string, found ${f.type}`,
        );
      }
      if (f.column !== 'tenant_id') {
        fail(
          'tenant-map',
          `model ${model.name}.tenantId maps to column "${f.column}" — ` +
            'migration SQL would guess the column name and hit P3018',
        );
      }
    }
    // Second tenant discriminator alongside tenantId: the Security*
    // tables still carry a legacy `tenant` slug column (processor
    // normalises it; tenant_id is the isolation key). Warn, don't fail:
    // the five are a known legacy, but a sixth must be a conscious
    // decision, never a silent new scoping column.
    if (
      hasTenantId &&
      model.fields.some((f) => f.field === 'tenant' && f.isScalar)
    ) {
      dual.push(model.name);
    }
  }
  if (dual.length > 0) {
    console.log(
      `WARN [tenant-map] dual tenant discriminator (tenantId + legacy ` +
        `tenant field): ${dual.join(', ')} — tenant_id is the isolation ` +
        `key; the legacy slug must never become one`,
    );
  }
  console.log(`check tenant-map: ${checked} tenantId field(s)`);
}

// --- Check 5: migration SQL uses DB column names, never field names ---
function checkMigrationSql(models) {
  const pairs = [];
  for (const model of models) {
    for (const f of model.fields) {
      if (f.isScalar && f.column !== f.field) {
        pairs.push({
          model: model.name,
          table: model.table,
          field: f.field,
          column: f.column,
        });
      }
    }
  }
  const tableByName = new Map(models.map((m) => [m.table, m.name]));
  const files = migrationFiles();
  for (const file of files) {
    const sql = stripSqlComments(readFileSync(file, 'utf8'));
    if (/"tenantId"/.test(sql)) {
      fail(
        'migration-sql',
        `${rel(file)} uses quoted "tenantId" in SQL — the backend column ` +
          'is "tenant_id" (this exact mistake failed Build #191 with P3018)',
      );
    }
    if (/(?<![\w"'])tenantId(?![\w"'])/.test(sql)) {
      fail(
        'migration-sql',
        `${rel(file)} uses a bare tenantId identifier in SQL — ` +
          'unquoted it folds to "tenantid", quoted it does not exist; ' +
          'the column is "tenant_id"',
      );
    }
    // Per-statement @map check: a quoted Prisma field name is only a
    // violation in a statement that touches its own table (other tables'
    // "createdAt" columns are real — the global form of this check
    // false-positives on Review.createdAt -> "created_at"). DO blocks
    // are excluded: they only build RLS statements from %I + tenant_id.
    const noDo = sql.replace(/DO\s+\$\$[\s\S]*?\$\$;/gi, '');
    for (const stmt of noDo.split(';')) {
      const touched = [...stmt.matchAll(/"([^"]+)"/g)]
        .map((m) => m[1])
        .filter((t) => tableByName.has(t));
      if (touched.length === 0) continue;
      for (const table of touched) {
        for (const p of pairs.filter((q) => q.table === table)) {
          if (stmt.includes(`"${p.field}"`)) {
            fail(
              'migration-sql',
              `${rel(file)} references field name "${p.field}" on ` +
                `table "${table}" — the column is "${p.column}"`,
            );
          }
        }
      }
    }
  }
  console.log(
    `check migration-sql: ${files.length} migration file(s), ` +
      `${pairs.length} renamed field(s)`,
  );
}

// --- Check 6: metadata <-> migration column drift -----------------------
// Columns a model declares must exist in its table's migrations, via
// CREATE TABLE or ADD COLUMN (including the multi-action ALTER TABLE
// form, where continuation lines are bare `ADD COLUMN ...`). A model
// with no CREATE TABLE at all, or one still pointing at a dropped
// table, fails the same way.
function migrationColumns() {
  const seen = new Map(); // table -> Set(column)
  const dropped = new Set();
  const add = (table, column) => {
    if (!seen.has(table)) seen.set(table, new Set());
    seen.get(table).add(column);
  };
  for (const file of migrationFiles()) {
    const sql = readFileSync(file, 'utf8');
    for (const m of sql.matchAll(/DROP TABLE[^;]*"([^"]+)"/gi)) {
      dropped.add(m[1]);
    }
    for (const m of sql.matchAll(
      /CREATE TABLE(?:\s+IF NOT EXISTS)?\s+"([^"]+)"\s*\(([\s\S]*?)\n\);/g,
    )) {
      const [, table, block] = m;
      for (const c of block.matchAll(
        /(?:^|,)\s*"([^"]+)"\s+(?:"?[A-Z][A-Za-z0-9_]*"?)(?:\s*\([^)]*\))?/gm,
      )) {
        add(table, c[1]);
      }
    }
    // ADD COLUMN attribution: the most recent ALTER TABLE in the file
    // owns each ADD COLUMN, so multi-action ALTERs attribute correctly.
    const alters = [...sql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => [
      m.index,
      m[1],
    ]);
    for (const m of sql.matchAll(
      /ADD COLUMN(?:\s+IF NOT EXISTS)?\s+"([^"]+)"/g,
    )) {
      const before = alters.filter(([i]) => i < m.index);
      if (before.length > 0) add(before[before.length - 1][1], m[1]);
    }
    for (const m of sql.matchAll(
      /ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)"/g,
    )) {
      add(m[1], m[2]);
    }
  }
  return { seen, dropped };
}

function checkMigrationDrift(models) {
  const { seen, dropped } = migrationColumns();
  for (const model of models) {
    if (dropped.has(model.table)) {
      fail(
        'migration-drift',
        `model ${model.name} still exists but its table "${model.table}" ` +
          'was dropped by a migration — restore the table or remove the model',
      );
      continue;
    }
    if (!seen.has(model.table)) {
      fail(
        'migration-drift',
        `model ${model.name}: no CREATE TABLE for "${model.table}" in ` +
          'any migration — a fresh migrate deploy would leave the table missing',
      );
      continue;
    }
    const expected = model.fields
      .filter((f) => f.isScalar)
      .map((f) => f.column);
    for (const column of expected) {
      if (!seen.get(model.table).has(column)) {
        fail(
          'migration-drift',
          `model ${model.name}: column "${column}" is in the metadata but ` +
            `never created for table "${model.table}" in any migration`,
        );
      }
    }
  }
  console.log(
    `check migration-drift: ${models.length} models, ` +
      `${seen.size} tables in migrations`,
  );
}

// --- Check 7: every tenant table has RLS + policy + guard trigger ------
// Counts direct statements and the DO-loop ARRAY form (the inbox /
// sales-channel migrations enable RLS for a whole table list in one
// loop). Global tables have no tenant_id column and are out of scope;
// dropped tables (MobileBuild) are excluded.
function checkMigrationRls() {
  const { seen, dropped } = migrationColumns();
  const tenantTables = [...seen.entries()]
    .filter(([, columns]) => columns.has('tenant_id'))
    .map(([table]) => table)
    .filter((table) => !dropped.has(table));
  const enable = new Set();
  const policy = new Set();
  const trigger = new Set();
  for (const file of migrationFiles()) {
    const sql = readFileSync(file, 'utf8');
    for (const m of sql.matchAll(
      /ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY/g,
    )) {
      enable.add(m[1]);
    }
    for (const m of sql.matchAll(
      /CREATE POLICY tenant_isolation ON "([^"]+)"/g,
    )) {
      policy.add(m[1]);
    }
    for (const m of sql.matchAll(
      /CREATE TRIGGER tenant_id_guard[^;]*? ON "([^"]+)"/g,
    )) {
      trigger.add(m[1]);
    }
    for (const block of sql.matchAll(/DO\s+\$\$([\s\S]*?)\$\$;/gi)) {
      const body = block[1];
      const tables = [...body.matchAll(/ARRAY\[([^\]]+)\]/g)].flatMap(
        (m) => [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]),
      );
      if (tables.length === 0) continue;
      if (/ENABLE ROW LEVEL SECURITY/.test(body)) {
        tables.forEach((t) => enable.add(t));
      }
      if (/CREATE POLICY tenant_isolation/.test(body)) {
        tables.forEach((t) => policy.add(t));
      }
      if (/CREATE TRIGGER tenant_id_guard/.test(body)) {
        tables.forEach((t) => trigger.add(t));
      }
    }
  }
  for (const table of tenantTables.sort()) {
    const missing = [];
    if (!enable.has(table)) missing.push('RLS ENABLE');
    if (!policy.has(table)) missing.push('tenant_isolation policy');
    if (!trigger.has(table)) missing.push('tenant_id_guard trigger');
    if (missing.length > 0) {
      fail(
        'migration-rls',
        `table "${table}" is tenant-scoped but missing in migrations: ` +
          `${missing.join(', ')}`,
      );
    }
  }
  console.log(
    `check migration-rls: ${tenantTables.length} tenant table(s)`,
  );
}

// --- Check 8: backend raw SQL never references tenantId -----------------
// Backend columns are tenant_id; a raw query naming "tenantId" (quoted)
// or a bare tenantId (folds to "tenantid") fails at runtime. Only the
// SQL text is scanned: ${...} interpolations hold JS variables, so a
// correct `WHERE "tenant_id" = ${tenantId}` is not flagged.
function checkBackendRawSql() {
  const files = [
    ...walk(BACKEND_SRC),
    ...walk(BACKEND_PRISMA),
  ].filter((f) => !f.endsWith('.spec.ts'));
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!/\$queryRaw|\$executeRaw|Prisma\.sql/.test(text)) continue;
    checked += 1;
    for (const m of text.matchAll(/`(?:\\.|[^`\\])*`/gs)) {
      const sql = m[0].replace(/\$\{[^}]*\}/g, '');
      // Only SQL-looking literals: error messages and prose mentioning
      // tenantId in backticks are not raw SQL.
      if (!/\b(SELECT|INSERT|UPDATE|DELETE|WITH|FROM|WHERE|JOIN)\b/i.test(sql)) {
        continue;
      }
      if (/\btenantId\b/.test(sql)) {
        const line = text.slice(0, m.index).split('\n').length;
        fail(
          'raw-sql-tenant-column',
          `${rel(file)}:${line} raw SQL references tenantId — the ` +
            'backend column is "tenant_id"',
        );
      }
    }
    for (const m of text.matchAll(
      /\$queryRawUnsafe\s*\(\s*(['"])((?:\\\1|.)*?)\1/gs,
    )) {
      if (/\btenantId\b/.test(m[2])) {
        const line = text.slice(0, m.index).split('\n').length;
        fail(
          'raw-sql-tenant-column',
          `${rel(file)}:${line} $queryRawUnsafe string references ` +
            'tenantId — the backend column is "tenant_id"',
        );
      }
    }
  }
  console.log(
    `check raw-sql-tenant-column: ${checked} file(s) with raw SQL`,
  );
}

const sliceAModels = parseSchema();
checkTenantMap(sliceAModels);
checkMigrationSql(sliceAModels);
checkMigrationDrift(sliceAModels);
checkMigrationRls();
checkBackendRawSql();

if (failures > 0) {
  console.log(`\nci-guards: ${failures} violation(s) — see above`);
  process.exit(1);
}
console.log('\nci-guards: PASS');
