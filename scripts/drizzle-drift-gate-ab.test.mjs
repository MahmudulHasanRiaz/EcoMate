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
  ]) {
    assert.ok(sql.includes(needle), `catalog SQL missing ${needle}`);
  }
});
