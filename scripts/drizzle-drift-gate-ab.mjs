#!/usr/bin/env node
/**
 * Drizzle drift Gate A/B — PREP subset (packet 34 batch E).
 * Design: prisma-migration/schema-draft/DRIFT-CHECK-DESIGN.md.
 *
 * Implemented here (no DB, workflow_dispatch only, NOT enabled on
 * staging/main, must not be described as schema/catalog equivalence):
 *  Gate A prep `index-drift`: Prisma-declared indexes/uniques
 *    (@@index/@@unique/field @unique, @map-aware, 63-byte truncation)
 *    vs migration-history CREATE INDEX / ADD CONSTRAINT .. UNIQUE.
 *    Declared-but-never-created = drift (e.g. auth Member composite).
 *    Created-but-not-declared is reported as info only (SQL-owned
 *    partial/trigram/INCLUDE indexes legitimately live there).
 *  Gate B prep `catalog-sql`: canonical pg_catalog dump queries
 *    (tables/FORCE RLS, columns, constraints, indexes, enums,
 *    policies, triggers/functions, ACLs/roles, extensions).
 *  Gate B prep `catalog-diff a.json b.json`: canonicalise + diff two
 *    catalog dumps (rows {section,key,definition}) with allowlist
 *    discipline (reason+owner+expiry; expired entries fail).
 * NOT implemented: drizzle-kit generate-and-diff (no committed
 * per-domain schema+migration folder yet), scratch-PG apply, live
 * catalog fetch. Those land per adoption sequence §7, Boss-approved.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const APPS = ['backend', 'platform-api', 'auth-service'];

/** PostgreSQL truncates identifiers at 63 bytes. */
export function truncate63(name) {
  const buf = Buffer.from(name, 'utf8');
  if (buf.length <= 63) return name;
  // Prisma preserves the _idx/_key suffix when truncating to 63 bytes
  // (measured: CostingLot_..._remain_idx, TrackingDispatch_..._cr_idx).
  const suffix = name.endsWith('_idx') ? '_idx' : name.endsWith('_key') ? '_key' : '';
  const head = buf.subarray(0, 63 - suffix.length).toString('utf8');
  return head + suffix;
}

function balancedArgs(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
  }
  return text.slice(openIdx + 1);
}

/** Parse Prisma schema declared indexes/uniques with DB names. */
export function parsePrismaIndexes(schemaText) {
  // Strip // comments first: schema comments mention @@unique etc.
  schemaText = schemaText
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//');
      return idx >= 0 && line[idx - 1] !== ':' ? line.slice(0, idx) : line;
    })
    .join('\n');
  const declared = [];
  const modelRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  for (const m of schemaText.matchAll(modelRe)) {
    const [, model, body] = m;
    const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    const fieldMap = {};
    for (const line of body.split('\n')) {
      const fm = line.match(/^\s*(\w+)\s+\S+.*@map\("([^"]+)"\)/);
      if (fm && !line.includes('@@')) fieldMap[fm[1]] = fm[2];
    }
    for (const im of body.matchAll(/@@(index|unique)\s*\(/g)) {
      const args = balancedArgs(body, im.index + im[0].length - 1);
      const colsRaw = args.match(/\[([^\]]+)\]/)?.[1] ?? '';
      const columns = colsRaw
        .split(',')
        .map((c) => c.trim().split('(')[0].trim())
        .filter(Boolean)
        .map((c) => fieldMap[c] ?? c);
      const mapName = args.match(/map:\s*"([^"]+)"/)?.[1];
      const name =
        mapName ??
        `${table}_${columns.join('_')}_${im[1] === 'unique' ? 'key' : 'idx'}`;
      declared.push({ name: truncate63(name), table, columns, kind: im[1] });
    }
    for (const line of body.split('\n')) {
      if (line.includes('@@')) continue;
      const um = line.match(/^\s*(\w+)\s+\S+.*@unique\b/);
      if (!um) continue;
      const mapName = line.match(/@unique\(\s*map:\s*"([^"]+)"/)?.[1];
      const column = fieldMap[um[1]] ?? um[1];
      declared.push({
        name: truncate63(mapName ?? `${table}_${column}_key`),
        table,
        columns: [column],
        kind: 'unique-field',
      });
    }
  }
  return declared;
}

/** Index/constraint names created (and dropped) in migration history. */
export function parseMigrationIndexes(sqlTexts) {
  const created = new Set();
  const dropped = new Set();
  for (const sql of sqlTexts) {
    for (const m of sql.matchAll(
      /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF NOT EXISTS\s+)?"([^"]+)"/gi,
    )) {
      created.add(m[1]);
    }
    for (const m of sql.matchAll(/ADD CONSTRAINT\s+"([^"]+)"\s+UNIQUE/gi)) {
      created.add(m[1]);
    }
    for (const m of sql.matchAll(
      /DROP INDEX\s+(?:CONCURRENTLY\s+)?(?:IF EXISTS\s+)?"([^"]+)"/gi,
    )) {
      dropped.add(m[1]);
    }
  }
  return { created, dropped };
}

export function indexDrift(schemaText, sqlTexts) {
  const declared = parsePrismaIndexes(schemaText);
  const { created, dropped } = parseMigrationIndexes(sqlTexts);
  const missing = declared.filter((d) => !created.has(d.name));
  const declaredNames = new Set(declared.map((d) => d.name));
  const sqlOnly = [...created]
    .filter((n) => !declaredNames.has(n) && !dropped.has(n))
    .sort();
  return { declared, missing, sqlOnly, createdCount: created.size };
}

/** Allowlist: [{app?, name, reason, owner, expires}] — expired fails. */
export function applyAllowlist(missing, allowlist, app, now = new Date()) {
  const failures = [];
  const suppressed = [];
  const remaining = [];
  for (const entry of allowlist) {
    if (!entry.name || !entry.reason || !entry.owner || !entry.expires) {
      failures.push(`allowlist entry missing name/reason/owner/expires: ${JSON.stringify(entry)}`);
    } else if (new Date(entry.expires) < now) {
      failures.push(`allowlist expired ${entry.expires}: ${entry.app ?? '*'} ${entry.name}`);
    }
  }
  const valid = allowlist.filter(
    (e) => e.name && e.reason && e.owner && e.expires && new Date(e.expires) >= now,
  );
  for (const item of missing) {
    const hit = valid.find(
      (e) => e.name === item.name && (!e.app || e.app === app),
    );
    (hit ? suppressed : remaining).push(item);
  }
  return { remaining, suppressed, failures };
}

export function scanRoot(root, allowlist = [], now = new Date()) {
  const report = { apps: {}, failures: [] };
  for (const app of APPS) {
    const schemaPath = join(root, 'apps', app, 'prisma', 'schema.prisma');
    if (!existsSync(schemaPath)) continue;
    const migDir = join(root, 'apps', app, 'prisma', 'migrations');
    const sqlTexts = existsSync(migDir)
      ? readdirSync(migDir)
          .sort()
          .filter((d) => existsSync(join(migDir, d, 'migration.sql')))
          .map((d) => readFileSync(join(migDir, d, 'migration.sql'), 'utf8'))
      : [];
    const drift = indexDrift(readFileSync(schemaPath, 'utf8'), sqlTexts);
    const { remaining, suppressed, failures } = applyAllowlist(
      drift.missing,
      allowlist,
      app,
      now,
    );
    report.failures.push(...failures);
    report.apps[app] = {
      declared: drift.declared.length,
      createdInHistory: drift.createdCount,
      missing: drift.missing,
      suppressed,
      remaining,
      sqlOnlyCount: drift.sqlOnly.length,
    };
  }
  return report;
}

// ---------------------------------------------------------------------------
// Gate B prep: catalog dump SQL + canonical differ
// ---------------------------------------------------------------------------

export const CATALOG_QUERIES = {
  extensions: `SELECT 'extensions' AS section, extname AS key,
    extversion AS definition FROM pg_extension ORDER BY extname`,
  tables: `SELECT 'tables' AS section, n.nspname || '.' || c.relname AS key,
    c.relkind || ' owner=' || pg_get_userbyid(c.relowner)
      || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity
      || ' acl=' || coalesce(c.relacl::text, '') AS definition
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
    ORDER BY 2`,
  columns: `SELECT 'columns' AS section,
    n.nspname || '.' || c.relname || '.' || a.attname AS key,
    a.attnum || ' ' || format_type(a.atttypid, a.atttypmod)
      || ' notnull=' || a.attnotnull
      || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      || ' identity=' || a.attidentity || ' generated=' || a.attgenerated
      || ' acl=' || coalesce(a.attacl::text, '') AS definition
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  constraints: `SELECT 'constraints' AS section,
    n.nspname || '.' || t.relname || '.' || con.conname AS key,
    pg_get_constraintdef(con.oid) || ' validated=' || con.convalidated
      || ' deferrable=' || con.condeferrable AS definition
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    ORDER BY 2`,
  indexes: `SELECT 'indexes' AS section,
    n.nspname || '.' || ic.relname AS key,
    pg_get_indexdef(i.indexrelid)
      || ' valid=' || i.indisvalid || ' ready=' || i.indisready AS definition
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = ic.relnamespace
    ORDER BY 2`,
  enums: `SELECT 'enums' AS section, t.typname AS key,
    string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS definition
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
    GROUP BY t.typname ORDER BY 2`,
  policies: `SELECT 'policies' AS section,
    n.nspname || '.' || c.relname || '.' || p.polname AS key,
    p.polcmd || ' permissive=' || p.polpermissive
      || ' roles=' || coalesce(
           (SELECT string_agg(pg_get_userbyid(r), ',' ORDER BY r)
            FROM unnest(p.polroles) AS r), 'public')
      || ' qual=' || coalesce(pg_get_expr(p.polqual, p.polrelid), '')
      || ' check=' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')
      AS definition
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    ORDER BY 2`,
  triggers: `SELECT 'triggers' AS section,
    n.nspname || '.' || c.relname || '.' || t.tgname AS key,
    pg_get_triggerdef(t.oid) AS definition
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal ORDER BY 2`,
  functions: `SELECT 'functions' AS section,
    n.nspname || '.' || p.proname || '(' ||
      pg_get_function_identity_arguments(p.oid) || ')' AS key,
    'owner=' || pg_get_userbyid(p.proowner)
      || ' volatile=' || p.provolatile || ' secdef=' || p.prosecdef
      || ' config=' || coalesce(p.proconfig::text, '')
      || ' acl=' || coalesce(p.proacl::text, '')
      || ' src_md5=' || md5(p.prosrc) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  roles: `SELECT 'roles' AS section, rolname AS key,
    'super=' || rolsuper || ' bypassrls=' || rolbypassrls
      || ' login=' || rolcanlogin || ' createrole=' || rolcreaterole
      AS definition
    FROM pg_roles ORDER BY rolname`,
  default_acl: `SELECT 'default_acl' AS section,
    pg_get_userbyid(d.defaclrole) || '.' || d.defaclobjtype AS key,
    coalesce(d.defaclacl::text, '') AS definition
    FROM pg_default_acl d ORDER BY 2`,
};

export function catalogSql() {
  return Object.entries(CATALOG_QUERIES)
    .map(([name, sql]) => `-- section: ${name}\n${sql};`)
    .join('\n\n');
}

// Reviewed equivalence rewrites only (design §4.3) — no free-for-all.
const REWRITES = [
  [/\bCURRENT_TIMESTAMP\b/g, 'now()'],
  [/'\{\}'::text\[\]/g, 'ARRAY[]::text[]'],
  [/'\{\}'::jsonb/g, "'{}'"],
];

export function canonicalizeCatalog(rows) {
  const map = new Map();
  for (const row of rows) {
    let definition = String(row.definition ?? '').replace(/\s+/g, ' ').trim();
    for (const [re, to] of REWRITES) definition = definition.replace(re, to);
    map.set(`${row.section}\u0000${row.key}`, definition);
  }
  return new Map([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function diffCatalog(rowsA, rowsB, allowlist = [], now = new Date()) {
  const a = canonicalizeCatalog(rowsA);
  const b = canonicalizeCatalog(rowsB);
  const diffs = [];
  for (const [id, def] of a) {
    const [section, key] = id.split('\u0000');
    if (!b.has(id)) diffs.push({ section, key, kind: 'removed', from: def });
    else if (b.get(id) !== def) {
      diffs.push({ section, key, kind: 'changed', from: def, to: b.get(id) });
    }
  }
  for (const [id, def] of b) {
    if (!a.has(id)) {
      const [section, key] = id.split('\u0000');
      diffs.push({ section, key, kind: 'added', to: def });
    }
  }
  const failures = [];
  const valid = [];
  for (const entry of allowlist) {
    if (!entry.section || !entry.key || !entry.reason || !entry.owner || !entry.expires) {
      failures.push(`allowlist entry incomplete: ${JSON.stringify(entry)}`);
    } else if (new Date(entry.expires) < now) {
      failures.push(`allowlist expired ${entry.expires}: ${entry.section} ${entry.key}`);
    } else valid.push(entry);
  }
  const remaining = diffs.filter(
    (d) => !valid.some((e) => e.section === d.section && e.key === d.key),
  );
  return { diffs, remaining, failures };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argValue(argv, name, fallback) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (cmd === 'catalog-sql') {
    console.log(catalogSql());
    return 0;
  }
  if (cmd === 'catalog-diff') {
    const [fileA, fileB] = rest.filter((a) => !a.startsWith('--'));
    const allowPath = argValue(rest, 'allowlist', null);
    const allowlist = allowPath ? JSON.parse(readFileSync(allowPath, 'utf8')) : [];
    const { remaining, failures } = diffCatalog(
      JSON.parse(readFileSync(fileA, 'utf8')),
      JSON.parse(readFileSync(fileB, 'utf8')),
      allowlist,
    );
    for (const f of failures) console.error(` - ${f}`);
    for (const d of remaining) {
      console.error(` - ${d.kind} ${d.section} ${d.key}: ${d.from ?? ''} -> ${d.to ?? ''}`);
    }
    if (failures.length || remaining.length) {
      console.error(
        `catalog-diff: ${remaining.length} diff(s), ${failures.length} allowlist failure(s)`,
      );
      return 1;
    }
    console.log('catalog-diff: OK (canonical catalogs equal)');
    return 0;
  }
  if (cmd === 'index-drift' || cmd === undefined) {
    const root = argValue(rest, 'root', process.cwd());
    const strict = rest.includes('--strict');
    const allowPath = argValue(
      rest,
      'allowlist',
      join(root, 'scripts', 'drizzle-drift-allowlist.json'),
    );
    const allowlist = existsSync(allowPath)
      ? JSON.parse(readFileSync(allowPath, 'utf8')).indexDrift ?? []
      : [];
    const report = scanRoot(root, allowlist);
    let remainingTotal = 0;
    for (const [app, r] of Object.entries(report.apps)) {
      remainingTotal += r.remaining.length;
      console.log(
        `index-drift ${app}: declared=${r.declared} created-in-history=${r.createdInHistory} ` +
          `missing=${r.missing.length} allowlisted=${r.suppressed.length} ` +
          `remaining=${r.remaining.length} sql-only(info)=${r.sqlOnlyCount}`,
      );
      for (const m of r.remaining) {
        console.log(` - MISSING ${app} ${m.name} (${m.table}: ${m.columns.join(',')})`);
      }
      for (const m of r.suppressed) {
        console.log(` - allowlisted ${app} ${m.name}`);
      }
    }
    for (const f of report.failures) console.error(` - ${f}`);
    if (report.failures.length) return 1;
    if (strict && remainingTotal > 0) {
      console.error(`index-drift: ${remainingTotal} unallowlisted missing index(es)`);
      return 1;
    }
    console.log(
      `index-drift: ${strict ? 'OK strict' : 'report only (use --strict to gate)'}; ` +
        'Gate A generate-diff + Gate B scratch-PG NOT implemented (prep subset)',
    );
    return 0;
  }
  console.error(`unknown command: ${cmd} (index-drift | catalog-sql | catalog-diff)`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
