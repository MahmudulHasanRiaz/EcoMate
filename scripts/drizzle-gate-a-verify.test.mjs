// Run: node --test scripts/drizzle-gate-a-verify.test.mjs
// Planted-diff proof (Packet 39 batch D): every diff class the catalog
// verifier claims to catch must be SEEN failing on a mutated fixture,
// and the unmutated fixture must pass with residuals enumerated.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalDefault,
  canonicalType,
  diffSchemaCatalog,
} from './drizzle-gate-a-verify.mjs';

const CATALOG = [
  { section: 'tables', key: 'public.Brand', definition: 'r owner=postgres rls=true force=true acl=' },
  { section: 'tables', key: 'public.Product', definition: 'r owner=postgres rls=true force=true acl=' },
  { section: 'tables', key: 'public.rls_coverage', definition: 'v owner=postgres rls=false force=false acl=' },
  { section: 'columns', key: 'public.Brand.tenant_id', definition: "1 uuid notnull=true default=(NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid identity= generated= acl=" },
  { section: 'columns', key: 'public.Brand.id', definition: '2 text notnull=true default= identity= generated= acl=' },
  { section: 'columns', key: 'public.Brand.name', definition: "3 text notnull=true default='x'::text identity= generated= acl=" },
  { section: 'columns', key: 'public.Brand.createdAt', definition: '4 timestamp(3) without time zone notnull=true default=CURRENT_TIMESTAMP identity= generated= acl=' },
  { section: 'columns', key: 'public.Product.id', definition: '1 text notnull=true default= identity= generated= acl=' },
  { section: 'columns', key: 'public.Product.brandId', definition: '2 text notnull=false default= identity= generated= acl=' },
  { section: 'columns', key: 'public.Product.status', definition: '3 "Status" notnull=true default=\'draft\'::"Status" identity= generated= acl=' },
  { section: 'constraints', key: 'public.Brand.Brand_pkey', definition: 'PRIMARY KEY (id) validated=true deferrable=false' },
  { section: 'constraints', key: 'public.Product.Product_pkey', definition: 'PRIMARY KEY (id) validated=true deferrable=false' },
  { section: 'constraints', key: 'public.Product.Product_brandId_fkey', definition: 'FOREIGN KEY ("brandId") REFERENCES "Brand"(id) ON UPDATE CASCADE ON DELETE SET NULL validated=true deferrable=false' },
  { section: 'constraints', key: 'public.Product.Product_status_check', definition: "CHECK ((status <> 'x'::text)) validated=true deferrable=false" },
  { section: 'indexes', key: 'public.Brand_pkey', definition: 'CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id) valid=true ready=true' },
  { section: 'indexes', key: 'public.Product_pkey', definition: 'CREATE UNIQUE INDEX "Product_pkey" ON public."Product" USING btree (id) valid=true ready=true' },
  { section: 'indexes', key: 'public.Brand_tenant_id_name_key', definition: 'CREATE UNIQUE INDEX "Brand_tenant_id_name_key" ON public."Brand" USING btree (tenant_id, name) valid=true ready=true' },
  { section: 'indexes', key: 'public.Product_name_trgm_idx', definition: 'CREATE INDEX "Product_name_trgm_idx" ON public."Product" USING gin ("brandId" gin_trgm_ops) valid=true ready=true' },
  { section: 'indexes', key: 'public.Product_status_desc_idx', definition: 'CREATE INDEX "Product_status_desc_idx" ON public."Product" USING btree (status DESC NULLS LAST) valid=true ready=true' },
  { section: 'policies', key: 'public.Brand.tenant_isolation', definition: "* permissive=true roles=public qual=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) check=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)" },
  { section: 'policies', key: 'public.Product.tenant_isolation', definition: "* permissive=true roles=public qual=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid) check=(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)" },
  { section: 'triggers', key: 'public.Brand.tenant_id_guard', definition: 'CREATE TRIGGER' },
  { section: 'enums', key: 'Status', definition: 'draft,active' },
];

function fixtureDesc() {
  return {
    tables: {
      Brand: {
        rls: true,
        columns: [
          { name: 'tenant_id', type: 'uuid', notNull: true, default: 'tenant-uuid' },
          { name: 'id', type: 'text', notNull: true, default: 'none' },
          { name: 'name', type: 'text', notNull: true, default: 'str:x' },
          { name: 'createdAt', type: 'timestamp(3)', notNull: true, default: 'now' },
        ],
        pk: ['id'],
        indexes: [{
          name: 'Brand_tenant_id_name_key', unique: true, method: 'btree',
          entries: [
            { column: 'tenant_id', opClass: null, order: 'asc', nulls: 'last' },
            { column: 'name', opClass: null, order: 'asc', nulls: 'last' },
          ],
          where: null,
        }],
        fks: [], checks: [], uniques: [], pkName: 'Brand_pkey',
        policies: [{
          name: 'tenant_isolation', cmd: '*', permissive: true, roles: ['public'],
          qual: "tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid",
          check: "tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid",
        }],
      },
      Product: {
        rls: true,
        columns: [
          { name: 'id', type: 'text', notNull: true, default: 'none' },
          { name: 'brandId', type: 'text', notNull: false, default: 'none' },
          { name: 'status', type: 'Status', notNull: true, default: 'str:draft' },
        ],
        pk: ['id'],
        indexes: [{
          name: 'Product_name_trgm_idx', unique: false, method: 'gin',
          entries: [{ column: 'brandId', opClass: 'gin_trgm_ops', order: 'asc', nulls: 'last' }],
          where: null,
        }, {
          name: 'Product_status_desc_idx', unique: false, method: 'btree',
          entries: [{ column: 'status', opClass: null, order: 'desc', nulls: 'last' }],
          where: null,
        }],
        fks: [{
          name: 'Product_brandId_fkey', columns: ['brandId'],
          foreignTable: 'Brand', foreignColumns: ['id'],
          onDelete: 'set null', onUpdate: 'cascade',
        }],
        checks: [{ name: 'Product_status_check', expr: "status <> 'x'::text" }],
        uniques: [], pkName: 'Product_pkey',
        policies: [{
          name: 'tenant_isolation', cmd: '*', permissive: true, roles: ['public'],
          qual: "tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid",
          check: "tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid",
        }],
      },
    },
    enums: { Status: ['draft', 'active'] },
  };
}

test('unmutated fixture passes; residuals enumerated, not hidden', () => {
  const { diffs, residuals, counts } = diffSchemaCatalog(fixtureDesc(), CATALOG);
  assert.deepEqual(diffs, []);
  assert.equal(residuals.forceRlsTables, 2);
  assert.equal(residuals.triggers, 1);
  assert.deepEqual(residuals.views, ['rls_coverage']);
  assert.equal(counts.catalogTables, 2);
  assert.equal(counts.schemaFks, 1);
});

test('planted: dropped column, type, nullability, default, order all fail', () => {
  const dropped = fixtureDesc();
  dropped.tables.Brand.columns = dropped.tables.Brand.columns.slice(0, 3);
  assert.ok(diffSchemaCatalog(dropped, CATALOG).diffs.some((d) => d.includes('column order/set')));

  const typed = fixtureDesc();
  typed.tables.Brand.columns[1].type = 'uuid';
  assert.ok(diffSchemaCatalog(typed, CATALOG).diffs.some((d) => d.includes('Brand.id: type')));

  const nullable = fixtureDesc();
  nullable.tables.Brand.columns[2].notNull = false;
  assert.ok(diffSchemaCatalog(nullable, CATALOG).diffs.some((d) => d.includes('notNull')));

  const defaulted = fixtureDesc();
  defaulted.tables.Brand.columns[2].default = 'str:y';
  assert.ok(diffSchemaCatalog(defaulted, CATALOG).diffs.some((d) => d.includes('default')));

  const reordered = fixtureDesc();
  [reordered.tables.Brand.columns[1], reordered.tables.Brand.columns[2]] =
    [reordered.tables.Brand.columns[2], reordered.tables.Brand.columns[1]];
  assert.ok(diffSchemaCatalog(reordered, CATALOG).diffs.some((d) => d.includes('column order/set')));
});

test('planted: dropped/weakened index, FK action, CHECK, policy, RLS fail', () => {
  const noIndex = fixtureDesc();
  noIndex.tables.Brand.indexes = [];
  assert.ok(diffSchemaCatalog(noIndex, CATALOG).diffs.some((d) => d.includes('index missing')));

  const weakIndex = fixtureDesc();
  weakIndex.tables.Brand.indexes[0].unique = false;
  assert.ok(diffSchemaCatalog(weakIndex, CATALOG).diffs.some((d) => d.includes('unique')));

  const fkAction = fixtureDesc();
  fkAction.tables.Product.fks[0].onDelete = 'cascade';
  assert.ok(diffSchemaCatalog(fkAction, CATALOG).diffs.some((d) => d.includes('onDelete')));

  const noFk = fixtureDesc();
  noFk.tables.Product.fks = [];
  assert.ok(diffSchemaCatalog(noFk, CATALOG).diffs.some((d) => d.includes('FK missing')));

  const noCheck = fixtureDesc();
  noCheck.tables.Product.checks = [];
  assert.ok(diffSchemaCatalog(noCheck, CATALOG).diffs.some((d) => d.includes('CHECK missing')));

  const noPolicy = fixtureDesc();
  noPolicy.tables.Brand.policies = [];
  assert.ok(diffSchemaCatalog(noPolicy, CATALOG).diffs.some((d) => d.includes('policies')));

  const noRls = fixtureDesc();
  noRls.tables.Brand.rls = false;
  assert.ok(diffSchemaCatalog(noRls, CATALOG).diffs.some((d) => d.includes('rls')));
});

test('planted: enum value/order, extra table, missing table fail', () => {
  const enumOrder = fixtureDesc();
  enumOrder.enums.Status = ['active', 'draft'];
  assert.ok(diffSchemaCatalog(enumOrder, CATALOG).diffs.some((d) => d.includes('enum Status')));

  const extra = fixtureDesc();
  extra.tables.Sneaky = { rls: false, columns: [], pk: [], pkName: null, indexes: [], fks: [], checks: [], uniques: [], policies: [] };
  assert.ok(diffSchemaCatalog(extra, CATALOG).diffs.some((d) => d.includes('extra in schema: Sneaky')));

  const missing = fixtureDesc();
  delete missing.tables.Product;
  assert.ok(diffSchemaCatalog(missing, CATALOG).diffs.some((d) => d.includes('missing in schema: Product')));
});

test('canonicalisation: reviewed equivalences only', () => {
  assert.equal(canonicalType('timestamp (3)'), 'timestamp(3)');
  assert.equal(canonicalType('timestamp(3) without time zone'), 'timestamp(3)');
  assert.equal(canonicalType('numeric(10, 2)'), 'numeric(10,2)');
  assert.equal(canonicalType('"Status"'), 'Status');
  assert.equal(canonicalDefault('CURRENT_TIMESTAMP'), canonicalDefault('now()'));
  assert.equal(canonicalDefault("'{}'::jsonb"), 'json:{}');
  assert.equal(canonicalDefault('ARRAY[]::text[]'), canonicalDefault("'{}'::text[]"));
  assert.notEqual(canonicalDefault("'x'::text"), canonicalDefault("'y'::text"));
  assert.notEqual(canonicalDefault('0'), canonicalDefault('1'));
});

// --- Packet 40 batch C: platform generator + auth intentional diffs ------
import { mkdirSync as mkDir, mkdtempSync as mkTmp, writeFileSync as writeF } from 'node:fs';
import { tmpdir as osTmp } from 'node:os';
import { join as joinPath } from 'node:path';
import { generate } from './generate-gate-a-schema.mjs';
import { INTENTIONAL_DIFFS } from './drizzle-gate-a-verify.mjs';

test('40C auth intentional diffs: exact allowlist passes, mutation/stale fail', () => {
  const desc = { tables: {}, enums: {} };
  // Empty desc vs empty catalog: every allowlist entry is stale -> fail.
  const stale = diffSchemaCatalog(desc, [], 'auth-service');
  assert.equal(stale.diffs.length, INTENTIONAL_DIFFS['auth-service'].length);
  assert.ok(stale.diffs.every((d) => d.includes('stale intentional-diff')));
  // Backend has no allowlist: same empty input passes.
  assert.deepEqual(diffSchemaCatalog(desc, [], 'backend').diffs, []);
});

test('40C generator platform: fixture generates, planted catalog gap reported', () => {
  const root = mkTmp(joinPath(osTmp(), 'gate40c-gen-'));
  mkDir(joinPath(root, 'apps/platform-api/prisma'), { recursive: true });
  writeF(joinPath(root, 'apps/platform-api/prisma/schema.prisma'),
    'model Tenant {\n  id String @id\n  status TenantStatus @default(ACTIVE)\n  tags String[]\n}\nenum TenantStatus {\n  ACTIVE\n  PAST_DUE\n}\n');
  const rows = [
    { section: 'tables', key: 'public.Tenant', definition: 'r owner=x rls=false force=false acl=' },
    { section: 'columns', key: 'public.Tenant.id', definition: '1 text notnull=true default= identity= generated= acl=' },
    { section: 'columns', key: 'public.Tenant.status', definition: "2 \"TenantStatus\" notnull=true default='ACTIVE'::\"TenantStatus\" identity= generated= acl=" },
    { section: 'columns', key: 'public.Tenant.tags', definition: "3 text[] notnull=true default='{}'::text[] identity= generated= acl=" },
    { section: 'constraints', key: 'public.Tenant.Tenant_pkey', definition: 'PRIMARY KEY (id) validated=true deferrable=false' },
    { section: 'enums', key: 'TenantStatus', definition: 'ACTIVE,PAST_DUE' },
  ];
  const { files, report } = generate(root, rows, 'platform-api');
  assert.equal(report.generatedTables, 1);
  assert.equal(report.generatedEnums, 1);
  assert.equal(report.generatedColumns, 3);
  assert.deepEqual(report.discrepancies, []);
  assert.ok(files.get('gate-a-tables-t-z.ts').includes("pgTable(\n  'Tenant'"));
  assert.ok(files.get('gate-a-enums.ts').includes("pgEnum('TenantStatus'"));
  // Planted: catalog column dropped -> Prisma-vs-catalog discrepancy seen.
  const planted = generate(root, rows.filter((r) => !r.key.endsWith('.tags')), 'platform-api');
  assert.ok(planted.report.discrepancies.some((d) => d.includes('Tenant.tags')));
  // Auth is verify-only for the generator.
  assert.throws(() => generate(root, rows, 'auth-service'), /unsupported --app/);
});

// --- Packet 41 batch H: expanded Gate A surface ---------------------------
test('41H planted: DESC-as-opClass, policy weakening, flags, unique, pk fail', () => {
  // The exact pre-41H false pass: .op('DESC') vs catalog DESC.
  const descAsOp = fixtureDesc();
  descAsOp.tables.Product.indexes[1].entries =
    [{ column: 'status', opClass: 'DESC', order: 'asc', nulls: 'last' }];
  assert.ok(diffSchemaCatalog(descAsOp, CATALOG).diffs
    .some((d) => d.includes('Product_status_desc_idx: entries')));
  // .desc() without .nullsFirst() (drizzle nulls=last) vs catalog
  // DESC NULLS LAST here passes; flipping nulls must fail.
  const nullsFlip = fixtureDesc();
  nullsFlip.tables.Product.indexes[1].entries[0].nulls = 'first';
  assert.ok(diffSchemaCatalog(nullsFlip, CATALOG).diffs
    .some((d) => d.includes('Product_status_desc_idx: entries')));
  // Policy weakened in schema (qual dropped / restrictive / role).
  for (const mutate of [
    (d) => { d.tables.Brand.policies[0].qual = null; },
    (d) => { d.tables.Brand.policies[0].permissive = false; },
    (d) => { d.tables.Brand.policies[0].roles = ['ecomate_app']; },
    (d) => { d.tables.Brand.policies[0].cmd = 'r'; },
  ]) {
    const d = fixtureDesc(); mutate(d);
    assert.ok(diffSchemaCatalog(d, CATALOG).diffs
      .some((x) => x.includes('Brand: policies')), 'policy mutation seen');
  }
  // Catalog-side: deferrable / not-validated constraint is a named diff.
  const deferrable = CATALOG.map((r) => r.key.endsWith('Product_brandId_fkey')
    ? { ...r, definition: r.definition.replace('deferrable=false', 'deferrable=true deferred=true') }
    : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), deferrable).diffs
    .some((d) => d.includes('deferrable=true')));
  const notValid = CATALOG.map((r) => r.key.endsWith('Product_status_check')
    ? { ...r, definition: r.definition.replace('validated=true', 'validated=false') }
    : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), notValid).diffs
    .some((d) => d.includes('validated=false')));
  // Catalog-side UNIQUE constraint missing in schema; identity column.
  const withUnique = [...CATALOG, {
    section: 'constraints', key: 'public.Brand.Brand_name_uq',
    definition: 'UNIQUE NULLS NOT DISTINCT (name) validated=true deferrable=false deferred=false',
  }];
  assert.ok(diffSchemaCatalog(fixtureDesc(), withUnique).diffs
    .some((d) => d.includes('UNIQUE constraint missing')));
  const withIdentity = CATALOG.map((r) => r.key === 'public.Brand.id'
    ? { ...r, definition: r.definition.replace('identity=', 'identity=a') } : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), withIdentity).diffs
    .some((d) => d.includes('identity/generated')));
  // Invalid index in catalog; PK name/order.
  const invalidIdx = CATALOG.map((r) => r.key === 'public.Brand_tenant_id_name_key'
    ? { ...r, definition: r.definition.replace('valid=true', 'valid=false') } : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), invalidIdx).diffs
    .some((d) => d.includes('valid=false')));
  const pkName = fixtureDesc();
  pkName.tables.Brand.pkName = 'brand_pk';
  assert.ok(diffSchemaCatalog(pkName, CATALOG).diffs
    .some((d) => d.includes('pk name')));
});

test('41H generator: DESC index emits .desc().nullsFirst(), never .op', () => {
  const root = mkTmp(joinPath(osTmp(), 'gate41h-gen-'));
  mkDir(joinPath(root, 'apps/platform-api/prisma'), { recursive: true });
  writeF(joinPath(root, 'apps/platform-api/prisma/schema.prisma'),
    'model Tenant {\n  id String @id\n  createdAt DateTime\n}\n');
  const rows = [
    { section: 'tables', key: 'public.Tenant', definition: 'r owner=x rls=false force=false acl=' },
    { section: 'columns', key: 'public.Tenant.id', definition: '1 text notnull=true default= identity= generated= acl=' },
    { section: 'columns', key: 'public.Tenant.createdAt', definition: '2 timestamp(3) without time zone notnull=true default= identity= generated= acl=' },
    { section: 'constraints', key: 'public.Tenant.Tenant_pkey', definition: 'PRIMARY KEY (id) validated=true deferrable=false deferred=false' },
    { section: 'indexes', key: 'public.Tenant_createdAt_idx', definition: 'CREATE INDEX "Tenant_createdAt_idx" ON public."Tenant" USING btree ("createdAt" DESC) valid=true ready=true' },
  ];
  const { files, report } = generate(root, rows, 'platform-api');
  assert.deepEqual(report.discrepancies, []);
  const body = files.get('gate-a-tables-t-z.ts');
  assert.ok(body.includes('table.createdAt.desc().nullsFirst()'), body);
  assert.ok(!body.includes(".op('DESC')"));
});

// --- Packet 42 batch H: duplicate/extra false-pass closure ---------------
import { describeSchema } from './drizzle-gate-a-verify.mjs';
import { parseCatalog } from './generate-gate-a-schema.mjs';

test('42H planted: extra CHECK, duplicate names, duplicate catalog rows fail', () => {
  // Extra CHECK in schema (was the only class with no extra-side loop).
  const extraCheck = fixtureDesc();
  extraCheck.tables.Product.checks.push({ name: 'Product_sneaky_check', expr: 'true' });
  assert.ok(diffSchemaCatalog(extraCheck, CATALOG).diffs
    .some((d) => d.includes('CHECK extra in schema')));
  // Duplicate index/check/column names in schema hide behind Map lookups.
  for (const mutate of [
    (d) => { d.tables.Brand.indexes.push({ ...d.tables.Brand.indexes[0] }); },
    (d) => { d.tables.Product.checks.push({ ...d.tables.Product.checks[0] }); },
    (d) => { d.tables.Brand.columns.push({ ...d.tables.Brand.columns[1] }); },
  ]) {
    const d = fixtureDesc(); mutate(d);
    assert.ok(diffSchemaCatalog(d, CATALOG).diffs
      .some((x) => x.includes('duplicate')), 'duplicate name seen');
  }
  // Duplicate catalog row (section+key) throws, never overwrites.
  assert.throws(
    () => diffSchemaCatalog(fixtureDesc(), [...CATALOG, CATALOG[0]]),
    /duplicate catalog row/);
  assert.throws(() => parseCatalog([...CATALOG, CATALOG.at(-1)]),
    /duplicate catalog row/);
  // Schema-qualified enum key parses as public; non-public is residual.
  const qualified = CATALOG.map((r) => r.section === 'enums'
    ? { ...r, key: 'public.Status' } : r);
  assert.deepEqual(diffSchemaCatalog(fixtureDesc(), qualified).diffs, []);
  const nonPublic = [...qualified,
    { section: 'enums', key: 'other.Status', definition: 'x,y' }];
  const res = diffSchemaCatalog(fixtureDesc(), nonPublic);
  assert.deepEqual(res.diffs, []);
  assert.deepEqual(res.residuals.nonPublicEnums, ['other.Status']);
  // INCLUDE residual names the columns, not just the index.
  const withInclude = CATALOG.map((r) => r.key === 'public.Brand_tenant_id_name_key'
    ? { ...r, definition: r.definition.replace(' (tenant_id, name) valid=',
        ' (tenant_id) INCLUDE (name) valid=') } : r);
  const incDesc = fixtureDesc();
  incDesc.tables.Brand.indexes[0].entries = incDesc.tables.Brand.indexes[0].entries.slice(0, 1);
  const inc = diffSchemaCatalog(incDesc, withInclude);
  assert.deepEqual(inc.diffs, []);
  assert.deepEqual(inc.residuals.includeIndexes,
    ['Brand_tenant_id_name_key INCLUDE (name)']);
  // Trigger/function residuals carry definitions.
  assert.ok(res.residuals.triggerDetails[0].includes('tenant_id_guard'));
});

test('42H planted: duplicate table/enum definitions throw, re-export dedupes', () => {
  const fakeConfig = (v) => v.__config;
  const tableA = { __config: { name: 'Brand', columns: [] } };
  const tableB = { __config: { name: 'Brand', columns: [] } };
  assert.throws(() => describeSchema([tableA, tableB], fakeConfig),
    /duplicate table definition/);
  assert.deepEqual(Object.keys(describeSchema([tableA, tableA], fakeConfig).tables),
    ['Brand']);
  const enumA = { enumName: 'Status', enumValues: ['a'] };
  const enumB = { enumName: 'Status', enumValues: ['b'] };
  assert.throws(() => describeSchema([enumA, enumB], fakeConfig),
    /duplicate enum definition/);
  assert.deepEqual(describeSchema([enumA, enumA], fakeConfig).enums,
    { Status: ['a'] });
});

// --- Packet 43 batch H: exact defaults, schema qualification, ignored surface
test('43H planted: exact numeric defaults, schema-qualified names fail', () => {
  // Number() collapsed these pairs (money-scale false pass).
  assert.notEqual(canonicalDefault('9007199254740993'),
    canonicalDefault('9007199254740992'));
  assert.notEqual(canonicalDefault('-0'), canonicalDefault('0'));
  assert.notEqual(canonicalDefault(-0), canonicalDefault(0));
  assert.equal(canonicalDefault('1.2300'), canonicalDefault('1.23'));
  assert.equal(canonicalDefault('1e3'), canonicalDefault('1000.00'));
  assert.equal(canonicalDefault('0.00'), canonicalDefault('0'));
  // pgSchema table/enum diff as schema-qualified, never as public.
  const fakeConfig = (v) => v.__config;
  const otherTable = { __config: { name: 'Brand', schema: 'other', columns: [] } };
  assert.deepEqual(Object.keys(describeSchema([otherTable], fakeConfig).tables),
    ['other.Brand']);
  const publicTable = { __config: { name: 'Brand', columns: [] } };
  assert.deepEqual(
    Object.keys(describeSchema([otherTable, publicTable], fakeConfig).tables).sort(),
    ['Brand', 'other.Brand']);
  const otherEnum = { enumName: 'Status', enumValues: ['a'], schema: 'other' };
  assert.deepEqual(describeSchema([otherEnum], fakeConfig).enums,
    { 'other.Status': ['a'] });
});

test('43H planted: partitioned/unknown-section/collation fail, sequence residual', () => {
  const partitioned = [...CATALOG, {
    section: 'tables', key: 'public.Partitioned',
    definition: 'p owner=postgres rls=false force=false acl=',
  }];
  assert.ok(diffSchemaCatalog(fixtureDesc(), partitioned).diffs
    .some((d) => d.includes('relkind=p')));
  const foreign = [...CATALOG, {
    section: 'tables', key: 'public.Foreign',
    definition: 'f owner=postgres rls=false force=false acl=',
  }];
  assert.ok(diffSchemaCatalog(fixtureDesc(), foreign).diffs
    .some((d) => d.includes('relkind=f')));
  const unknown = [...CATALOG, {
    section: 'domains', key: 'public.money', definition: 'numeric',
  }];
  assert.ok(diffSchemaCatalog(fixtureDesc(), unknown).diffs
    .some((d) => d.includes('unknown catalog section: domains')));
  const collated = CATALOG.map((r) => r.key === 'public.Brand.name'
    ? { ...r, definition: r.definition.replace(' acl=', ' collation=C acl=') } : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), collated).diffs
    .some((d) => d.includes('collation catalog=C')));
  // Sequence + extension/schema/role rows are residuals, not diffs/hidden.
  const withResiduals = [...CATALOG,
    { section: 'tables', key: 'public.Brand_id_seq',
      definition: 'S owner=postgres rls=false force=false acl=' },
    { section: 'extensions', key: 'pg_trgm',
      definition: '1.6 schema=public relocatable=true' },
    { section: 'schemas', key: 'public', definition: 'owner=postgres acl=' },
    { section: 'roles', key: 'ecomate_app', definition: 'super=false' },
    { section: 'role_members', key: 'pg_monitor->ecomate_app',
      definition: 'grantor=postgres admin=false inherit=true set=true' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.sequences.length, 1);
  assert.equal(res.residuals.extensions.length, 1);
  assert.equal(res.residuals.roleMembers.length, 1);
  // Enum labels containing commas: JSON definition parses distinctly.
  const commaEnum = CATALOG.map((r) => r.section === 'enums'
    ? { ...r, key: 'public.Status', definition: '["a,b","c"]' } : r);
  const commaDesc = fixtureDesc();
  commaDesc.enums.Status = ['a,b', 'c'];
  assert.deepEqual(diffSchemaCatalog(commaDesc, commaEnum).diffs, []);
  const mergedDesc = fixtureDesc();
  mergedDesc.enums.Status = ['a', 'b,c'];
  assert.ok(diffSchemaCatalog(mergedDesc, commaEnum).diffs
    .some((d) => d.includes('enum Status')));
});

// --- Packet 44 batch H: PK-name index, exact tenant default, literal fidelity
test('44H planted: pk-name index, tenant fallback, literal ::text/spaces fail', () => {
  // Schema index reusing the PK index name false-passed before.
  const pkIdx = fixtureDesc();
  pkIdx.tables.Brand.indexes.push({
    name: 'Brand_pkey', unique: false, method: 'hash',
    entries: [{ column: 'name', opClass: null, order: 'asc', nulls: 'last' }],
    where: null,
  });
  assert.ok(diffSchemaCatalog(pkIdx, CATALOG).diffs
    .some((d) => d.includes('PK index name')));
  // Exact tenant-uuid form only; a coalesce fallback is a different default.
  assert.equal(
    canonicalDefault("(NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid"),
    'tenant-uuid');
  assert.notEqual(
    canonicalDefault("COALESCE(NULLIF(current_setting('app.tenant_id', true), '')::uuid, '11111111-2222-4333-8444-555555555555'::uuid)"),
    'tenant-uuid');
  // ::text / double spaces inside string literals are data.
  assert.notEqual(canonicalDefault("('a::text' || 'b')"), canonicalDefault("('a' || 'b')"));
  assert.notEqual(canonicalDefault("('a  b' || 'c')"), canonicalDefault("('a b' || 'c')"));
  assert.equal(canonicalDefault("('a'::text || 'b')"), canonicalDefault("('a' || 'b')"));
  // Schema-side generated column vs plain catalog column diffs.
  const generated = fixtureDesc();
  generated.tables.Brand.columns[2].generated = 'stored';
  assert.ok(diffSchemaCatalog(generated, CATALOG).diffs
    .some((d) => d.includes('generated/identity schema=stored')));
  // types/event_triggers rows are enumerated residuals, not hidden/diffs.
  const withTypes = [...CATALOG,
    { section: 'types', key: 'public.money_domain',
      definition: 'd base=numeric(10,2) notnull=false default= subtype= constraints=' },
    { section: 'event_triggers', key: 'rogue_evt',
      definition: 'ddl_command_end enabled=O function=public.f tags=' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withTypes);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.types.length, 1);
  assert.equal(res.residuals.eventTriggers.length, 1);
});

// --- Packet 45 batch H: parsed-then-dropped shape, non-public objects
test('45H planted: unlogged/replident/reloptions/compression/noinherit fail', () => {
  const mutateTable = (extra) => CATALOG.map((r) => r.key === 'public.Brand'
    ? { ...r, definition: `r owner=postgres rls=true force=true ${extra} acl=` } : r);
  // Each verified clean with no residual before (parsed, then dropped).
  for (const [extra, needle] of [
    ['persistence=u replident=d reloptions=', 'persistence catalog=u'],
    ['persistence=p replident=f reloptions=', 'replident catalog=f'],
    ['persistence=p replident=d reloptions={fillfactor=70}', 'reloptions catalog='],
    ['persistence=p replident=d reloptions= tablespace=pg_default ispartition=true partbound=FOR VALUES IN (1) seq_ownedby=', 'attached partition'],
  ]) {
    assert.ok(diffSchemaCatalog(fixtureDesc(), mutateTable(extra)).diffs
      .some((d) => d.includes(needle)), extra);
  }
  // Owner/tablespace are residuals with details, not diffs/hidden.
  const owned = diffSchemaCatalog(fixtureDesc(), mutateTable(
    'persistence=p replident=d reloptions= tablespace=fast_ssd ispartition=false partbound= seq_ownedby='));
  assert.deepEqual(owned.diffs, []);
  assert.ok(owned.residuals.tableShapeDetails
    .some((d) => d.includes('Brand owner=postgres tablespace=fast_ssd')));
  // Column compression explicit-only -> diff; stattarg -> residual.
  const compressed = CATALOG.map((r) => r.key === 'public.Brand.name'
    ? { ...r, definition: r.definition.replace(' acl=',
      ' collation=default storage=x compression=lz4 stattarg=-1 options= acl=') } : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), compressed).diffs
    .some((d) => d.includes('compression catalog=lz4')));
  const stattarg = CATALOG.map((r) => r.key === 'public.Brand.name'
    ? { ...r, definition: r.definition.replace(' acl=',
      ' collation=default storage=e compression=default stattarg=1000 options= acl=') } : r);
  const stattargRes = diffSchemaCatalog(fixtureDesc(), stattarg);
  assert.deepEqual(stattargRes.diffs, []);
  assert.equal(stattargRes.residuals.columnShapeDetails.length, 1);
  // CHECK NO INHERIT -> diff (constraintdef omits it).
  const noInherit = CATALOG.map((r) => r.key === 'public.Product.Product_status_check'
    ? { ...r, definition: `${r.definition} deferred=false noinherit=true local=true inhcount=0 parent=false` } : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), noInherit).diffs
    .some((d) => d.includes('noinherit=true')));
  // Non-public objects + publications/statistics: residuals, not hidden.
  const withResiduals = [...CATALOG,
    { section: 'indexes', key: 'other.Brand_shadow_idx', definition: 'CREATE INDEX x' },
    { section: 'constraints', key: 'other.Brand.Brand_pkey', definition: 'PRIMARY KEY (id) validated=true deferrable=false' },
    { section: 'publications', key: 'pub1', definition: 'owner=postgres all=false tables=public.Brand' },
    { section: 'statistics', key: 'public.brand_stat', definition: 'table=public.Brand kinds={d}' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.nonPublicObjects.length, 2);
  assert.equal(res.residuals.publications.length, 1);
  assert.equal(res.residuals.statistics.length, 1);
});

// --- Packet 46 batch H: PK index shape, rules/collations/enum ACL residuals
test('46H planted: PK index invalid/DESC/opclass/include/missing fail', () => {
  const mutatePk = (definition) => CATALOG.map((r) =>
    r.key === 'public.Brand_pkey' ? { ...r, definition } : r);
  // Each verified clean before (PK index skipped in the index loop).
  for (const [definition, needle] of [
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id) valid=false ready=true', 'PK index shape'],
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id) valid=true ready=false', 'PK index shape'],
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id DESC) valid=true ready=true', 'PK index shape'],
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id text_pattern_ops) valid=true ready=true', 'PK index shape'],
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (id) INCLUDE (name) valid=true ready=true', 'PK index shape'],
    ['CREATE UNIQUE INDEX "Brand_pkey" ON public."Brand" USING btree (name) valid=true ready=true', 'PK index shape'],
    ['CREATE INDEX "Brand_pkey" ON public."Brand" USING btree (id) valid=true ready=true', 'PK index shape'],
  ]) {
    assert.ok(diffSchemaCatalog(fixtureDesc(), mutatePk(definition)).diffs
      .some((d) => d.includes(needle)), definition);
  }
  // No PK index row at all also passed before.
  const noPkIdx = CATALOG.filter((r) => r.key !== 'public.Brand_pkey');
  assert.ok(diffSchemaCatalog(fixtureDesc(), noPkIdx).diffs
    .some((d) => d.includes('PK index missing in catalog')));
  // Rules/collations/enum owner+ACL: residuals, not hidden/diffs.
  const withResiduals = [...CATALOG,
    { section: 'rules', key: 'public.Brand.rogue_rule',
      definition: 'evtype=3 enabled=O instead=false def_md5=abc' },
    { section: 'collations', key: 'public.ci_collation',
      definition: 'owner=postgres provider=i deterministic=false' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.rules.length, 1);
  assert.equal(res.residuals.collations.length, 1);
  // Enum definition with owner/acl prefix parses labels exactly.
  const enumAcl = CATALOG.map((r) => r.section === 'enums'
    ? { ...r, definition: 'owner=postgres acl={postgres=U/postgres} labels=["draft", "active"]' }
    : r);
  const enumRes = diffSchemaCatalog(fixtureDesc(), enumAcl);
  assert.deepEqual(enumRes.diffs, []);
  assert.deepEqual(enumRes.residuals.enumDetails,
    ['Status owner=postgres acl={postgres=U/postgres}']);
});

// --- Packet 47 batch H: operators/casts/opclasses, index flags, typed table
test('47H planted: operator/cast/opclass residuals, immediate/typed diffs', () => {
  const withResiduals = [...CATALOG,
    { section: 'operators', key: 'public.%(text,text)',
      definition: 'owner=postgres kind=b result=boolean code=like' },
    { section: 'casts', key: 'public."Status"->text',
      definition: 'func=- context=i method=b' },
    { section: 'opclasses', key: 'public.gin_trgm_ops(gin,text)',
      definition: 'owner=postgres default=false family=public.gin_trgm_ops' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.operators.length, 1);
  assert.equal(res.residuals.casts.length, 1);
  assert.equal(res.residuals.opclasses.length, 1);
  // Deferred-unique (immediate=false) was parsed-then-dropped.
  const tail = ' clustered=false tablespace=pg_default persistence=p reloptions=';
  const deferred = CATALOG.map((r) => r.key === 'public.Brand_tenant_id_name_key'
    ? { ...r, definition: `${r.definition}${tail} primary=false exclusion=false immediate=false replident=false` }
    : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), deferred).diffs
    .some((d) => d.includes('immediate=false')));
  // Replica-identity index choice is a residual detail, not hidden.
  const replident = CATALOG.map((r) => r.key === 'public.Brand_tenant_id_name_key'
    ? { ...r, definition: `${r.definition}${tail} primary=false exclusion=false immediate=true replident=true` }
    : r);
  const replRes = diffSchemaCatalog(fixtureDesc(), replident);
  assert.deepEqual(replRes.diffs, []);
  assert.ok(replRes.residuals.indexShapeDetails
    .some((d) => d.includes('replident=true')));
  // Typed table OF type was invisible.
  const typed = CATALOG.map((r) => r.key === 'public.Brand'
    ? { ...r, definition: r.definition.replace(' acl=', ' oftype=public.brand_type acl=') }
    : r);
  assert.ok(diffSchemaCatalog(fixtureDesc(), typed).diffs
    .some((d) => d.includes('typed table OF')));
  // JSON default key order + type aliases are not diffs.
  assert.equal(canonicalDefault({ b: 1, a: { d: 2, c: 3 } }),
    canonicalDefault('\'{"a":{"c":3,"d":2},"b":1}\'::jsonb'));
  assert.equal(canonicalType('character varying(10)'), 'varchar(10)');
  assert.equal(canonicalType('time without time zone'), 'time');
  // A catalog table named constructor must not resolve through
  // Object.prototype in the schema description lookup.
  const ctor = diffSchemaCatalog(fixtureDesc(), [...CATALOG,
    { section: 'tables', key: 'public.constructor',
      definition: 'r owner=postgres rls=false force=false acl=' },
  ]);
  assert.ok(ctor.diffs.some((d) => d.includes('table missing in schema: constructor')));
});

// --- Packet 48 batch H: new-section residuals, non-table objects ---
test('48H planted: database/transform/text-search + matview objects residual', () => {
  const withResiduals = [...CATALOG,
    { section: 'databases', key: 'postgres',
      definition: 'owner=postgres encoding=UTF8 settings=' },
    { section: 'transforms', key: 'public."Status"/plpgsql',
      definition: 'fromsql=- tosql=-' },
    { section: 'text_search', key: 'dict:public.rogue_dict',
      definition: 'owner=postgres template=pg_catalog.simple options=' },
    // Matview + its index: only the view name was enumerated before.
    { section: 'tables', key: 'public.brand_mv',
      definition: 'm owner=postgres rls=false force=false viewdef_md5=abc ispopulated=true acl=' },
    { section: 'indexes', key: 'public.brand_mv_id_idx',
      definition: 'CREATE INDEX "brand_mv_id_idx" ON public."brand_mv" USING btree (id) valid=true ready=true' },
    // Partitioned parent: partkey enumerated, relkind diff named.
    { section: 'tables', key: 'public.events_p',
      definition: 'p owner=postgres rls=false force=false partkey=RANGE (created_at) acl=' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.equal(res.residuals.databases.length, 1);
  assert.equal(res.residuals.transforms.length, 1);
  assert.equal(res.residuals.textSearch.length, 1);
  assert.ok(res.residuals.nonTableObjects
    .some((o) => o.includes('index brand_mv_id_idx on brand_mv (m)')));
  assert.ok(res.residuals.nonTableObjects
    .some((o) => o.includes('partkey events_p RANGE (created_at) (p)')));
  assert.ok(res.diffs.some((d) => d.includes('events_p: relkind=p')));
  assert.ok(!res.diffs.some((d) => d.includes('unknown catalog section')));
  // Policy role order + json/array default spellings are not diffs.
  const desc = fixtureDesc();
  desc.tables.Brand.policies[0].roles = ['zeta', 'alpha'];
  const roleCatalog = CATALOG.map((r) =>
    r.key === 'public.Brand.tenant_isolation'
      ? { ...r, definition: r.definition.replace(
          'roles=public', 'roles=["alpha", "zeta"]') }
      : r);
  assert.deepEqual(diffSchemaCatalog(desc, roleCatalog).diffs, []);
  assert.equal(canonicalDefault("'[]'::jsonb"), canonicalDefault([]));
  assert.equal(canonicalDefault("'{}'::json"), canonicalDefault({}));
  assert.equal(canonicalDefault("ARRAY['a', 'b']::text[]"),
    canonicalDefault(['a', 'b']));
  assert.equal(canonicalDefault('ARRAY[1, 2]::integer[]'),
    canonicalDefault([1, 2]));
});

// --- Packet 49 batch H: new-section residuals ---------------------------
test('49H planted: subscription/foreign/language/conversion residuals', () => {
  const withResiduals = [...CATALOG,
    { section: 'subscriptions', key: 'rogue_sub',
      definition: 'owner=postgres enabled=true conninfo_md5=abc slot= publications={p}' },
    { section: 'foreign', key: 'server:rogue_srv',
      definition: 'owner=postgres fdw=postgres_fdw options_md5=def' },
    { section: 'languages', key: 'plrogue',
      definition: 'owner=postgres ispl=true trusted=false' },
    { section: 'conversions', key: 'public.rogue_conv',
      definition: 'owner=postgres for=UTF8 to=LATIN1' },
    { section: 'access_methods', key: 'rogue_am',
      definition: 'type=i handler=rogue_handler' },
    { section: 'tablespaces', key: 'rogue_ts',
      definition: 'owner=postgres acl= options=' },
    { section: 'parameter_acls', key: 'session_replication_role',
      definition: 'acl={app=s/postgres}' },
  ];
  const res = diffSchemaCatalog(fixtureDesc(), withResiduals);
  assert.deepEqual(res.diffs, []);
  assert.equal(res.residuals.subscriptions.length, 1);
  assert.equal(res.residuals.foreign.length, 1);
  assert.equal(res.residuals.languages.length, 1);
  assert.equal(res.residuals.conversions.length, 1);
  assert.equal(res.residuals.accessMethods.length, 1);
  assert.equal(res.residuals.tablespaces.length, 1);
  assert.equal(res.residuals.parameterAcls.length, 1);
});
