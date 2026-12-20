// DEC-29 scan proof on embedded PostgreSQL (PGlite, Packet 21, 2026-12-17).
// Dev-only: creates the scan's catalog tables in an in-memory Postgres,
// seeds clean cross-tenant data, proves PASS with zero false positives,
// then seeds exactly one corrupt + one dangling row per FK relation and
// one corrupt row per soft reference, and proves exact detection.
// Also proves READ ONLY enforcement, statement_timeout wiring, and that
// the wrapper's RLS-visibility guard flags the false-PASS role.
// Run from repo root:  node docs/prisma-migration/dec29-scan-proof.mjs
// (PGlite is resolved from the repo's node_modules; DEC29_PGLITE_PATH and
// DEC29_SCAN_SQL override for out-of-tree runs.)
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scanPath = process.env.DEC29_SCAN_SQL || join(here, 'dec29-corrupt-row-scan.sql');
const pglitePath = process.env.DEC29_PGLITE_PATH
  || join(here, '..', '..', 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js');
const { PGlite } = await import(pathToFileURL(pglitePath).href);

const A = '11111111-2222-4333-8444-555555555555';
const B = '22222222-3333-4444-8555-666666666666';
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, JSON.stringify(extra)?.slice(0, 400)); }
};

const rawSql = readFileSync(scanPath, 'utf8');
// No writes/DDL in the scan file itself (comments excluded).
const codeOnly = rawSql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
ok('scan file has no INSERT/UPDATE/DELETE/DDL',
   !/\b(INSERT\s+INTO|UPDATE\s+"|DELETE\s+FROM|CREATE\s|ALTER\s|DROP\s|TRUNCATE|GRANT\s|COPY\s)/i.test(codeOnly));

// --- Parse catalog + relations out of the generated SQL under test --------
const catalog = new Map(); // table -> Set(columns)
for (const m of rawSql.matchAll(/\('([^']+)', ARRAY\[([^\]]*)\]\)/g)) {
  catalog.set(m[1], new Set([...m[2].matchAll(/'([^']+)'/g)].map(x => x[1])));
}
const [fkSection, softSection] = rawSql.split('-- Soft-reference scan');
function parseBranches(section) {
  const rels = [];
  for (const m of section.matchAll(
    /SELECT '([^']+)' AS relation,[\s\S]*?FROM "([^"]+)" c LEFT JOIN "([^"]+)" p ON p\.id = c\."([^"]+)"/g)) {
    rels.push({ label: m[1], child: m[2], parent: m[3], fk: m[4], composite: false });
  }
  for (const m of section.matchAll(
    /SELECT '([^']+ \(composite[^']*)' AS relation,[\s\S]*?FROM "([^"]+)" c\n/g)) {
    rels.push({ label: m[1], child: m[2], parent: 'PaymentOption', fk: 'paymentOptionType', composite: true });
  }
  return rels;
}
const fkRels = parseBranches(fkSection);
const softRels = parseBranches(softSection);
console.log(`catalog_tables=${catalog.size} fk_relations=${fkRels.length} soft_relations=${softRels.length}`);
ok('296 FK relations parsed (255 unnamed + 38 named + 3 composite)', fkRels.length === 296, fkRels.length);
ok('117 soft references parsed', softRels.length === 117, softRels.length);
ok('3 composite relations', fkRels.filter(r => r.composite).length === 3);
const fkColsByChild = new Map();
for (const r of [...fkRels, ...softRels]) {
  if (!fkColsByChild.has(r.child)) fkColsByChild.set(r.child, []);
  fkColsByChild.get(r.child).push(r);
}

// --- Build embedded PG schema (proof types: tenant uuid, ids/FKs text) ----
const db = new PGlite();
const q = s => db.query(s).then(r => r.rows);
let ddl = '';
for (const [table, cols] of catalog) {
  const defs = [...cols].map(c => c === 'tenant_id' ? 'tenant_id uuid NOT NULL' : `"${c}" text`);
  ddl += `CREATE TABLE "${table}" (${defs.join(', ')});\n`;
}
await db.exec(ddl);
console.log('tables created', catalog.size);

const esc = v => `'${String(v).replace(/'/g, "''")}'`;
async function insertRow(table, tenant, values) {
  const cols = ['tenant_id', ...Object.keys(values)];
  const vals = [esc(tenant), ...Object.values(values).map(esc)];
  await db.exec(`INSERT INTO "${table}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${vals.join(',')})`);
}
// Parent rows for every parent table, both tenants (+ B-only PaymentOption type).
const parents = new Set([...fkRels, ...softRels].map(r => r.parent));
for (const p of parents) {
  for (const [t, tenant] of [['A', A], ['B', B]]) {
    const v = { id: `${t}-${p}` };
    if (p === 'PaymentOption') v.type = 'FULL_PAYMENT';
    await insertRow(p, tenant, v);
  }
}
await insertRow('PaymentOption', B, { id: 'B2-PaymentOption', type: 'B_ONLY' });
// Clean child rows: every FK/soft column points at the SAME tenant's parent.
for (const [child, rels] of fkColsByChild) {
  for (const [t, tenant] of [['A', A], ['B', B]]) {
    const v = {};
    if (catalog.get(child).has('id')) v.id = `clean${t}-${child}`;
    for (const r of rels) v[r.fk] = r.composite ? 'FULL_PAYMENT' : `${t}-${r.parent}`;
    await insertRow(child, tenant, v);
  }
  // All-NULL FK row: must never count as corrupt or dangling.
  const v = {};
  if (catalog.get(child).has('id')) v.id = `null-${child}`;
  await insertRow(child, A, v);
}

function scanSql(fullDetail) {
  return rawSql.split('\n').filter(l => !l.trim().startsWith('\\')).join('\n')
    .replaceAll(":'statement_timeout'", "'300s'")
    .replaceAll(":'lock_timeout'", "'5s'")
    .replaceAll(":'full_detail'", `'${fullDetail}'`);
}
async function runScan(fullDetail) {
  const results = await db.exec(scanSql(fullDetail));
  const lines = results.flatMap(r => (r.rows || []).map(row => row.dec29_output).filter(Boolean));
  return lines;
}

// --- Clean run: zero false positives, every relation actually executed ----
let lines = await runScan('1');
let fkVerdict = lines.find(l => l.startsWith('DEC29_VERDICT='));
let softVerdict = lines.find(l => l.startsWith('DEC29_SOFT_VERDICT='));
console.log(fkVerdict); console.log(softVerdict);
ok('clean: DEC29_VERDICT=PASS relations=296 total_corrupt=0 total_dangling=0',
   fkVerdict === 'DEC29_VERDICT=PASS relations=296 relations_with_findings=0 total_corrupt=0 total_dangling=0', fkVerdict);
ok('clean: DEC29_SOFT_VERDICT=CLEAN relations=117 total_corrupt=0 total_dangling=0',
   softVerdict === 'DEC29_SOFT_VERDICT=CLEAN relations=117 relations_with_findings=0 total_corrupt=0 total_dangling=0', softVerdict);
const cleanDetail = lines.filter(l => l.includes(' corrupt_rows='));
ok('clean full-detail lists all 413 relations, all zero',
   cleanDetail.length === 413 && cleanDetail.every(l => l.endsWith('corrupt_rows=0 dangling_rows=0')), cleanDetail.length);
ok('clean: no preflight missing/nullable warnings',
   !lines.some(l => l.includes('DEC29_PREFLIGHT_MISSING') || l.includes('DEC29_PREFLIGHT_NULLABLE')), lines.slice(0, 3));
console.log(lines.find(l => l.startsWith('DEC29_PREFLIGHT ')));

// --- Seed exactly one corrupt + one dangling per FK relation --------------
for (const [i, r] of fkRels.entries()) {
  const corrupt = {}; const dangling = {};
  if (catalog.get(r.child).has('id')) { corrupt.id = `corrupt-${i}`; dangling.id = `dangling-${i}`; }
  corrupt[r.fk] = r.composite ? 'B_ONLY' : `B-${r.parent}`;
  dangling[r.fk] = r.composite ? `NOPE_${i}` : `missing-${i}`;
  await insertRow(r.child, A, corrupt);
  await insertRow(r.child, A, dangling);
}
for (const [i, r] of softRels.entries()) {
  const corrupt = {};
  if (catalog.get(r.child).has('id')) corrupt.id = `soft-corrupt-${i}`;
  corrupt[r.fk] = `B-${r.parent}`;
  await insertRow(r.child, A, corrupt);
}
lines = await runScan('0');
fkVerdict = lines.find(l => l.startsWith('DEC29_VERDICT='));
softVerdict = lines.find(l => l.startsWith('DEC29_SOFT_VERDICT='));
console.log(fkVerdict); console.log(softVerdict);
ok('seeded: DEC29_VERDICT=FAIL relations=296 findings=296 corrupt=296 dangling=296',
   fkVerdict === 'DEC29_VERDICT=FAIL relations=296 relations_with_findings=296 total_corrupt=296 total_dangling=296', fkVerdict);
ok('seeded: DEC29_SOFT_VERDICT=REVIEW relations=117 corrupt=117 dangling=0',
   softVerdict === 'DEC29_SOFT_VERDICT=REVIEW relations=117 relations_with_findings=117 total_corrupt=117 total_dangling=0', softVerdict);
const fkDetail = lines.filter(l => l.includes(' corrupt_rows=') && !softRels.some(r => l.startsWith(r.label + ' ')));
const softDetail = lines.filter(l => softRels.some(r => l.startsWith(r.label + ' ')));
ok('seeded: every FK relation exactly corrupt=1 dangling=1 (no over/under-count)',
   fkDetail.length === 296 && fkDetail.every(l => l.endsWith('corrupt_rows=1 dangling_rows=1')),
   fkDetail.filter(l => !l.endsWith('corrupt_rows=1 dangling_rows=1')).slice(0, 5));
ok('seeded: every soft reference exactly corrupt=1 dangling=0',
   softDetail.length === 117 && softDetail.every(l => l.endsWith('corrupt_rows=1 dangling_rows=0')),
   softDetail.filter(l => !l.endsWith('corrupt_rows=1 dangling_rows=0')).slice(0, 5));

// --- Read-only + timeout enforcement ---------------------------------------
let roError = '';
try { await db.exec(`BEGIN TRANSACTION READ ONLY; INSERT INTO "Order" (tenant_id) VALUES ('${A}');`); }
catch (e) { roError = e.message; await db.exec('ROLLBACK').catch(() => {}); }
ok('INSERT inside READ ONLY transaction is rejected', /read-only/.test(roError), roError);

// PGlite (WASM, single-threaded) has no SIGALRM, so it cannot enforce
// statement_timeout; native PostgreSQL does. Prove the wiring instead:
// the scan's SET LOCAL form is accepted and takes effect in-transaction.
await db.exec(`BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = '1ms';`);
const shown = await q(`SHOW statement_timeout;`);
await db.exec('ROLLBACK;');
ok('SET LOCAL statement_timeout takes effect in READ ONLY tx (enforcement is native-PG)',
   shown[0].statement_timeout === '1ms', shown);

// --- RLS false-PASS guard ----------------------------------------------------
await db.exec(`CREATE ROLE dec29_app LOGIN NOBYPASSRLS;`);
let rls = '';
for (const table of catalog.keys()) {
  rls += `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;\n`
       + `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;\n`
       + `CREATE POLICY tenant_isolation ON "${table}" USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);\n`
       + `GRANT SELECT ON "${table}" TO dec29_app;\n`;
}
await db.exec(rls);
await db.exec(`SET ROLE dec29_app;`);
const vis = await q(`
SELECT CASE
  WHEN (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)
    THEN 'OK bypassrls/superuser'
  WHEN EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute at ON at.attrelid = c.oid AND at.attname = 'tenant_id' AND at.attnum > 0
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND (c.relforcerowsecurity
           OR (c.relrowsecurity AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user))))
    THEN 'RISK rls-may-hide-rows user=' || current_user
  ELSE 'OK owner-no-force-rls'
END AS v;`);
console.log('visibility as dec29_app:', vis[0].v);
ok('wrapper visibility guard flags FORCE-RLS app role as RISK', vis[0].v.startsWith('RISK'), vis);
lines = await runScan('0');
fkVerdict = lines.find(l => l.startsWith('DEC29_VERDICT='));
console.log('scan as dec29_app (GUC unset):', fkVerdict);
ok('demonstrated: same seeded DB false-PASSes under RLS app role (guard is load-bearing)',
   fkVerdict?.startsWith('DEC29_VERDICT=PASS'), fkVerdict);
await db.exec(`RESET ROLE;`);

console.log(`\nDEC29_PROOF pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
