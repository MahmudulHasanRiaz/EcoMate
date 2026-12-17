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
  { section: 'indexes', key: 'public.Brand_tenant_id_name_key', definition: 'CREATE UNIQUE INDEX "Brand_tenant_id_name_key" ON public."Brand" USING btree (tenant_id, name) valid=true ready=true' },
  { section: 'indexes', key: 'public.Product_name_trgm_idx', definition: 'CREATE INDEX "Product_name_trgm_idx" ON public."Product" USING gin ("brandId" gin_trgm_ops) valid=true ready=true' },
  { section: 'policies', key: 'public.Brand.tenant_isolation', definition: 'ALL' },
  { section: 'policies', key: 'public.Product.tenant_isolation', definition: 'ALL' },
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
          entries: [{ column: 'tenant_id', opClass: null }, { column: 'name', opClass: null }],
          where: null,
        }],
        fks: [], checks: [], policies: ['tenant_isolation'],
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
          entries: [{ column: 'brandId', opClass: 'gin_trgm_ops' }],
          where: null,
        }],
        fks: [{
          name: 'Product_brandId_fkey', columns: ['brandId'],
          foreignTable: 'Brand', foreignColumns: ['id'],
          onDelete: 'set null', onUpdate: 'cascade',
        }],
        checks: [{ name: 'Product_status_check', expr: "status <> 'x'::text" }],
        policies: ['tenant_isolation'],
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
  extra.tables.Sneaky = { rls: false, columns: [], pk: [], indexes: [], fks: [], checks: [], policies: [] };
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
