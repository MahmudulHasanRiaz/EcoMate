#!/usr/bin/env node
/**
 * Gate A catalog verifier (Packet 39 batch D).
 *
 * adoption-report (drizzle-drift-gate-ab.mjs) measures table/column NAME
 * coverage from source text. This verifier goes further: it loads the
 * actual Drizzle schema objects (transpiled, no DB), extracts
 * getTableConfig() for every table, and diffs them against a scratch-PG
 * catalog dump of migration history:
 *   node scripts/drizzle-drift-gate-ab.mjs scratch-pg --app=<app> \
 *     --out=/tmp/<app>-catalog.json
 *   node scripts/drizzle-gate-a-verify.mjs --app=<app> \
 *     --catalog=/tmp/<app>-catalog.json
 * (--app defaults to backend; platform-api = schema/ dir, auth-service
 * = hand-written src/database/schema.ts, Packet 40 batch C.)
 * Compared exactly: table set, column name/order/type/nullability/PK,
 * defaults (semantic canonicalisation), indexes (name/unique/method/
 * columns/opclass/partial WHERE), FKs (name/columns/target/actions),
 * CHECKs, policy names, RLS enabled, enum names/values/order.
 * Enumerated SQL-owned residuals (not diffs, never hidden): FORCE RLS,
 * triggers, index INCLUDE columns (no drizzle-orm 0.45 builder), views,
 * non-public schemas, functions/ACLs. Exit 0 = no diffs, 1 = diffs,
 * 2 = usage. This is migration-history equivalence, NOT live-DB proof
 * and NOT Gate A adoption (config/journal/kit still missing, Boss-gated).
 */
import { createRequire } from 'node:module';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCatalog } from './generate-gate-a-schema.mjs';

const normWs = (s) => String(s).replace(/\s+/g, ' ').trim();
const stripOuterParens = (s) => {
  s = normWs(s);
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) { wraps = false; break; }
    }
    if (!wraps) break;
    s = normWs(s.slice(1, -1));
  }
  return s;
};

export function canonicalType(type) {
  return normWs(type)
    .replace(/ without time zone$/, '')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+\(/g, '(')
    .replace(/^"([^"]+)"$/, '$1');
}

/** Semantic default token: catalog expression, SQL text, or JS literal. */
export function canonicalDefault(value) {
  if (value === undefined || value === null) return 'none';
  if (typeof value === 'boolean') return `bool:${value}`;
  if (typeof value === 'number') return `num:${Number(value)}`;
  if (Array.isArray(value)) return value.length ? `array:${JSON.stringify(value)}` : 'empty-array';
  if (typeof value === 'object') return `json:${JSON.stringify(value)}`;
  // JS literal defaults are tagged by describeSchema so a plain string
  // literal is not mistaken for a SQL expression.
  if (typeof value === 'string' && value.startsWith('\u0000lit:')) {
    return `str:${value.slice(5)}`;
  }
  const s = stripOuterParens(String(value));
  if (/^(CURRENT_TIMESTAMP|now\(\))$/i.test(s)) return 'now';
  if (s.includes("current_setting('app.tenant_id'")) return 'tenant-uuid';
  if (/^(true|false)$/.test(s)) return `bool:${s}`;
  if (/^-?\d+(\.\d+)?$/.test(s)) return `num:${Number(s)}`;
  if (s === 'ARRAY[]::text[]' || s === "'{}'::text[]") return 'empty-array';
  const lit = s.match(/^'((?:[^']|'')*)'(?:::[\w"]+(?:\[\])?)?$/);
  if (lit) {
    const v = lit[1].replace(/''/g, "'");
    if (s.endsWith('::jsonb')) {
      try { return `json:${JSON.stringify(JSON.parse(v))}`; } catch { /* fall through */ }
    }
    return `str:${v}`;
  }
  return `raw:${normWs(s).replace(/::text/g, '')}`;
}

function sqlToString(sqlObj) {
  if (!sqlObj || !Array.isArray(sqlObj.queryChunks)) return String(sqlObj);
  return sqlObj.queryChunks.map((chunk) => {
    if (chunk && Array.isArray(chunk.value)) return chunk.value.join('');
    if (chunk && Array.isArray(chunk.queryChunks)) return sqlToString(chunk);
    return '?';
  }).join('');
}

/** Extract plain description from loaded Drizzle schema exports. */
export function describeSchema(exportsList, getTableConfig) {
  const tables = {};
  const enums = {};
  for (const value of exportsList) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue;
    if (typeof value.enumName === 'string' && Array.isArray(value.enumValues)) {
      enums[value.enumName] = [...value.enumValues];
      continue;
    }
    let config;
    try { config = getTableConfig(value); } catch { continue; }
    if (!config?.name || !Array.isArray(config.columns)) continue;
    const pkCols = [];
    for (const col of config.columns) if (col.primary) pkCols.push(col.name);
    for (const pk of config.primaryKeys ?? []) {
      for (const col of pk.columns) pkCols.push(col.name);
    }
    tables[config.name] = {
      rls: Boolean(config.enableRLS),
      columns: config.columns.map((col) => ({
        name: col.name,
        type: canonicalType(col.getSQLType()),
        notNull: Boolean(col.notNull),
        default: canonicalDefault(
          col.default && Array.isArray(col.default.queryChunks)
            ? sqlToString(col.default)
            : typeof col.default === 'string'
              ? `\u0000lit:${col.default}`
              : col.default,
        ),
      })),
      pk: pkCols,
      indexes: (config.indexes ?? []).map((idx) => ({
        name: idx.config.name,
        unique: Boolean(idx.config.unique),
        method: idx.config.method ?? 'btree',
        entries: idx.config.columns.map((c) => ({
          column: c.name,
          opClass: c.indexConfig?.opClass ?? null,
        })),
        where: idx.config.where ? stripOuterParens(sqlToString(idx.config.where)) : null,
      })),
      fks: (config.foreignKeys ?? []).map((fk) => {
        const ref = fk.reference();
        return {
          name: fk.getName(),
          columns: ref.columns.map((c) => c.name),
          foreignTable: getTableConfig(ref.foreignTable).name,
          foreignColumns: ref.foreignColumns.map((c) => c.name),
          onDelete: fk.onDelete ?? 'no action',
          onUpdate: fk.onUpdate ?? 'no action',
        };
      }),
      checks: (config.checks ?? []).map((chk) => ({
        name: chk.name,
        expr: stripOuterParens(sqlToString(chk.value)),
      })),
      policies: (config.policies ?? []).map((p) => p.name).sort(),
    };
  }
  return { tables, enums };
}

/**
 * Exact-match intentional diffs (Packet 40 batch C, auth only): the
 * hand-written auth schema deliberately omits DB CURRENT_TIMESTAMP
 * defaults (explicit JS Date writes; Dhaka-tz +6h trap, schema.ts
 * header) and follows Prisma scalar order for `user`, not physical
 * append order. Exact strings only — a changed default/order still
 * fails. Enumerated as residuals, never silently dropped.
 */
export const INTENTIONAL_DIFFS = {
  'auth-service': [
    'account.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'impersonation_handoff.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'invitation.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'organizationRole.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'session.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'social_handoff.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'user.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'verification.createdAt: default schema=none catalog=now (CURRENT_TIMESTAMP)',
    'user: column order/set differs schema=[id,name,email,emailVerified,image,createdAt,updatedAt,twoFactorEnabled,phoneNumber,phoneNumberVerified,platformRole,role,banned,banReason,banExpires] catalog=[id,name,email,emailVerified,image,createdAt,updatedAt,twoFactorEnabled,platformRole,banExpires,banReason,banned,role,phoneNumber,phoneNumberVerified]',
  ],
};

/** Diff a plain schema description against catalog rows. Pure; planted-diff tested. */
export function diffSchemaCatalog(desc, catalogRows, app = 'backend') {
  const catalog = parseCatalog(catalogRows);
  const diffs = [];
  const residuals = {
    forceRlsTables: 0, triggers: 0, includeIndexes: [], views: [],
    nonPublicTables: [], functions: 0,
  };
  for (const row of catalogRows) {
    if (row.section === 'triggers' && row.key.startsWith('public.')) residuals.triggers += 1;
    if (row.section === 'functions') residuals.functions += 1;
    if (row.section === 'tables' && !row.key.startsWith('public.')) {
      residuals.nonPublicTables.push(row.key);
    }
  }
  const catTables = new Map(
    [...catalog.tables].filter(([, t]) => t.relkind === 'r'),
  );
  for (const [name, t] of catalog.tables) {
    if (t.relkind === 'v' || t.relkind === 'm') residuals.views.push(name);
    if (t.force) residuals.forceRlsTables += 1;
  }
  const counts = {
    catalogTables: catTables.size,
    schemaTables: Object.keys(desc.tables).length,
    catalogColumns: 0, schemaColumns: 0,
    catalogIndexes: 0, schemaIndexes: 0,
    catalogFks: 0, schemaFks: 0,
    catalogChecks: 0, schemaChecks: 0,
    catalogEnums: catalog.enums.size,
    schemaEnums: Object.keys(desc.enums).length,
  };
  for (const name of catTables.keys()) {
    if (!desc.tables[name]) diffs.push(`table missing in schema: ${name}`);
  }
  for (const name of Object.keys(desc.tables)) {
    if (!catTables.has(name)) diffs.push(`table extra in schema: ${name}`);
  }
  for (const [name, cat] of catTables) {
    const sch = desc.tables[name];
    counts.catalogColumns += cat.columns.length;
    counts.catalogIndexes += cat.indexes.filter((i) => i.name !== cat.pkName).length;
    counts.catalogFks += cat.fks.length;
    counts.catalogChecks += cat.checks.length;
    for (const idx of cat.indexes) {
      if (idx.include.length) residuals.includeIndexes.push(idx.name);
    }
    if (!sch) continue;
    counts.schemaColumns += sch.columns.length;
    counts.schemaIndexes += sch.indexes.length;
    counts.schemaFks += sch.fks.length;
    counts.schemaChecks += sch.checks.length;
    if (sch.rls !== cat.rls) diffs.push(`${name}: rls schema=${sch.rls} catalog=${cat.rls}`);
    const catOrder = cat.columns.map((c) => c.name);
    const schOrder = sch.columns.map((c) => c.name);
    if (JSON.stringify(catOrder) !== JSON.stringify(schOrder)) {
      diffs.push(`${name}: column order/set differs schema=[${schOrder}] catalog=[${catOrder}]`);
    }
    const schByName = new Map(sch.columns.map((c) => [c.name, c]));
    for (const col of cat.columns) {
      const hit = schByName.get(col.name);
      if (!hit) continue; // already reported in order/set diff
      if (hit.type !== canonicalType(col.type)) {
        diffs.push(`${name}.${col.name}: type schema=${hit.type} catalog=${canonicalType(col.type)}`);
      }
      if (hit.notNull !== col.notNull) {
        diffs.push(`${name}.${col.name}: notNull schema=${hit.notNull} catalog=${col.notNull}`);
      }
      const catDefault = canonicalDefault(col.default);
      // numeric columns: Drizzle string-mode default '0' == catalog 0.
      const numericEq = hit.type.startsWith('numeric') &&
        hit.default.startsWith('str:') && catDefault.startsWith('num:') &&
        Number(hit.default.slice(4)) === Number(catDefault.slice(4));
      if (hit.default !== catDefault && !numericEq) {
        diffs.push(`${name}.${col.name}: default schema=${hit.default} catalog=${catDefault} (${col.default})`);
      }
    }
    if (JSON.stringify([...sch.pk].sort()) !== JSON.stringify([...(cat.pk ?? [])].sort())) {
      diffs.push(`${name}: pk schema=[${sch.pk}] catalog=[${cat.pk}]`);
    }
    const schIdx = new Map(sch.indexes.map((i) => [i.name, i]));
    for (const idx of cat.indexes) {
      if (idx.name === cat.pkName) continue;
      const hit = schIdx.get(idx.name);
      if (!hit) { diffs.push(`${name}: index missing in schema: ${idx.name}`); continue; }
      if (hit.unique !== idx.unique) diffs.push(`${idx.name}: unique schema=${hit.unique} catalog=${idx.unique}`);
      if (hit.method !== idx.method) diffs.push(`${idx.name}: method schema=${hit.method} catalog=${idx.method}`);
      if (JSON.stringify(hit.entries) !== JSON.stringify(idx.entries)) {
        diffs.push(`${idx.name}: entries schema=${JSON.stringify(hit.entries)} catalog=${JSON.stringify(idx.entries)}`);
      }
      const catWhere = idx.where ? stripOuterParens(idx.where) : null;
      if (hit.where !== catWhere) diffs.push(`${idx.name}: where schema=${hit.where} catalog=${catWhere}`);
    }
    for (const idx of sch.indexes) {
      if (!cat.indexes.some((i) => i.name === idx.name)) {
        diffs.push(`${name}: index extra in schema: ${idx.name}`);
      }
    }
    const schFk = new Map(sch.fks.map((f) => [f.name, f]));
    for (const fk of cat.fks) {
      const hit = schFk.get(fk.name);
      if (!hit) { diffs.push(`${name}: FK missing in schema: ${fk.name}`); continue; }
      for (const key of ['columns', 'foreignTable', 'foreignColumns', 'onDelete', 'onUpdate']) {
        if (JSON.stringify(hit[key]) !== JSON.stringify(fk[key])) {
          diffs.push(`${fk.name}: ${key} schema=${JSON.stringify(hit[key])} catalog=${JSON.stringify(fk[key])}`);
        }
      }
    }
    for (const fk of sch.fks) {
      if (!cat.fks.some((f) => f.name === fk.name)) {
        diffs.push(`${name}: FK extra in schema: ${fk.name}`);
      }
    }
    const schChk = new Map(sch.checks.map((c) => [c.name, c]));
    for (const chk of cat.checks) {
      const hit = schChk.get(chk.name);
      if (!hit) { diffs.push(`${name}: CHECK missing in schema: ${chk.name}`); continue; }
      if (hit.expr !== stripOuterParens(chk.expr)) {
        diffs.push(`${chk.name}: expr schema=${hit.expr} catalog=${stripOuterParens(chk.expr)}`);
      }
    }
    if (JSON.stringify(sch.policies) !== JSON.stringify([...cat.policies].sort())) {
      diffs.push(`${name}: policies schema=[${sch.policies}] catalog=[${cat.policies}]`);
    }
  }
  for (const [name, values] of catalog.enums) {
    if (!desc.enums[name]) diffs.push(`enum missing in schema: ${name}`);
    else if (JSON.stringify(desc.enums[name]) !== JSON.stringify(values)) {
      diffs.push(`enum ${name}: values schema=[${desc.enums[name]}] catalog=[${values}]`);
    }
  }
  for (const name of Object.keys(desc.enums)) {
    if (!catalog.enums.has(name)) diffs.push(`enum extra in schema: ${name}`);
  }
  residuals.includeIndexes.sort();
  residuals.views.sort();
  residuals.nonPublicTables.sort();
  const intentional = new Set(INTENTIONAL_DIFFS[app] ?? []);
  residuals.intentionalDiffs = diffs.filter((d) => intentional.has(d)).sort();
  // Stale allowlist entries are themselves a failure: if history/schema
  // changes so an entry no longer occurs, remove it deliberately.
  for (const entry of intentional) {
    if (!residuals.intentionalDiffs.includes(entry)) {
      diffs.push(`stale intentional-diff allowlist entry (${app}): ${entry}`);
    }
  }
  return {
    diffs: diffs.filter((d) => !intentional.has(d)).sort(),
    residuals,
    counts,
  };
}

export const VERIFY_SCHEMA_PATHS = {
  backend: 'src/database/schema',
  'platform-api': 'src/database/schema',
  'auth-service': 'src/database/schema.ts',
};

/** Transpile schema/*.ts to CJS in a temp dir under the repo and load it. */
export function loadSchemaDescription(root, app = 'backend') {
  const schemaPath = VERIFY_SCHEMA_PATHS[app];
  if (!schemaPath) throw new Error(`gate-a-verify: unsupported --app=${app}`);
  const require = createRequire(join(root, 'package.json'));
  const ts = require('typescript');
  const { getTableConfig } = require('drizzle-orm/pg-core');
  const appDir = join(root, 'apps', app);
  const schemaFull = join(appDir, schemaPath);
  const files = schemaPath.endsWith('.ts')
    ? [{ name: 'schema.ts', path: schemaFull }]
    : readdirSync(schemaFull).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')).sort()
        .map((name) => ({ name, path: join(schemaFull, name) }));
  const tmp = join(appDir, `.gate-a-verify-${process.pid}`);
  mkdirSync(tmp, { recursive: true });
  // auth-service is type:module; transpiled CJS must not inherit it.
  writeFileSync(join(tmp, 'package.json'), '{"type":"commonjs"}\n');
  try {
    const exportsList = [];
    for (const { name: file, path: filePath } of files) {
      const source = readFileSync(filePath, 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: file,
      });
      writeFileSync(join(tmp, file.replace(/\.ts$/, '.js')), outputText);
    }
    for (const file of readdirSync(tmp).filter((f) => f.endsWith('.js')).sort()) {
      const mod = require(join(tmp, file));
      exportsList.push(...Object.values(mod));
    }
    return describeSchema(exportsList, getTableConfig);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2)) {
  const arg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const root = arg('root') ?? process.cwd();
  const app = arg('app') ?? 'backend';
  const catalogPath = arg('catalog');
  if (!catalogPath || !existsSync(catalogPath) || !VERIFY_SCHEMA_PATHS[app]) {
    console.error('usage: drizzle-gate-a-verify.mjs --app=<backend|platform-api|auth-service> --catalog=<scratch-pg catalog.json> [--root=<repo>]');
    return 2;
  }
  const rows = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const desc = loadSchemaDescription(root, app);
  const { diffs, residuals, counts } = diffSchemaCatalog(desc, rows, app);
  console.log(
    `gate-a-verify ${app}: tables schema=${counts.schemaTables}/${counts.catalogTables} ` +
    `columns ${counts.schemaColumns}/${counts.catalogColumns} ` +
    `indexes ${counts.schemaIndexes}/${counts.catalogIndexes} ` +
    `fks ${counts.schemaFks}/${counts.catalogFks} ` +
    `checks ${counts.schemaChecks}/${counts.catalogChecks} ` +
    `enums ${counts.schemaEnums}/${counts.catalogEnums}`,
  );
  console.log(
    `sql-owned residuals: force-rls-tables=${residuals.forceRlsTables} ` +
    `triggers=${residuals.triggers} include-indexes=[${residuals.includeIndexes.join(', ')}] ` +
    `views=[${residuals.views.join(', ')}] non-public=[${residuals.nonPublicTables.join(', ')}] ` +
    `functions=${residuals.functions}`,
  );
  for (const d of residuals.intentionalDiffs ?? []) console.log(` - intentional (allowlisted exact): ${d}`);
  for (const d of diffs.slice(0, 100)) console.error(` - DIFF ${d}`);
  if (diffs.length > 100) console.error(` - ... and ${diffs.length - 100} more`);
  console.log(diffs.length
    ? `gate-a-verify ${app}: FAIL ${diffs.length} diff(s)`
    : `gate-a-verify ${app}: OK (schema == migration-history catalog, residuals above)`);
  return diffs.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
