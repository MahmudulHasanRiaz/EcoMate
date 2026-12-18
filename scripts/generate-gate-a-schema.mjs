#!/usr/bin/env node
/**
 * Gate A schema generator (Packet 39 batch D backend; Packet 40 batch C
 * platform) — emits faithful Drizzle pgTable/pgEnum descriptions for
 * tables not yet covered by hand-written schema files, so
 * adoption-report can measure the full surface (backend 242/242,
 * platform-api 65/65) instead of a pilot subset.
 *
 * Inputs (both committed/reproducible, no live DB):
 *  1. apps/<app>/prisma/schema.prisma — model/field names, relations.
 *  2. A scratch-PG catalog dump of migration history (Gate B prep):
 *       node scripts/drizzle-drift-gate-ab.mjs scratch-pg --app=<app> \
 *         --out=/tmp/<app>-catalog.json
 *     Physical truth (column order/type/nullability/default, PK, indexes,
 *     FKs, CHECKs, RLS/policy, enum values) comes from the catalog, so a
 *     Prisma-vs-history discrepancy surfaces in the generator report
 *     instead of being silently baked into the schema.
 *
 * Output: apps/<app>/src/database/schema/gate-a-enums.ts +
 * gate-a-tables-<chunk>.ts. Usage:
 *   node scripts/generate-gate-a-schema.mjs --app=platform-api \
 *     --catalog=/tmp/platform-api-catalog.json [--root=<repo>]
 * (--app defaults to backend for Packet 39 compatibility.) Generated files are a typed DESCRIPTION of
 * existing tables, NOT a new DDL owner: Prisma still owns DDL until each
 * DB's Boss-approved cutover; nothing here generates or applies a
 * migration, and no repository imports the generated tables yet.
 * SQL-owned residuals drizzle-orm 0.45 cannot express (measured, listed
 * in the report): FORCE ROW LEVEL SECURITY, tenant_id_guard triggers,
 * index INCLUDE columns (no IndexBuilder.include in 0.45.4), the
 * rls_coverage view, ecomate_control schema, ACLs/grants/functions.
 * Packet 41 batch H: index entry order/nulls are parsed distinctly from
 * opClass (DESC was previously misread as an opClass and emitted as
 * .op('DESC') -- a false pass), policies carry cmd/permissive/roles/
 * qual/check, constraints carry validated/deferrable/deferred, UNIQUE
 * constraints parse instead of throwing, columns carry identity/
 * generated. The verifier diffs all of these; none is stripped silently.
 * Packet 47 batch H: tables carry oftype (typed table), indexes
 * carry primary/exclusion/immediate/replident flags -- parsed for
 * the verifier, never stripped; existingExports strips comments
 * (a commented pgTable counted as hand-written coverage and the
 * table was never generated) and reports duplicate exports;
 * generator policy canonical check is exact-shape (qual merely
 * mentioning current_setting, e.g. `... OR true`, was normalised
 * into the canonical policy with no discrepancy) and policies on
 * an RLS-off table are a discrepancy (silently dropped before).
 * Packet 46 batch H: enum owner/ACL parsed (labels-only before --
 * an enum GRANT/owner change was invisible), tables carry
 * ispopulated (unpopulated matview diffed equal to populated).
 * Packet 45 batch H: tables carry tablespace/ispartition/partbound/
 * seq-owned-by, columns stattarg/options, constraints NO INHERIT/
 * inheritance flags, indexes clustered/tablespace/persistence/
 * reloptions -- parsed for the verifier, never stripped.
 * Packet 44 batch H: tables carry persistence/reloptions/replident/
 * viewdef_md5/seq params, columns storage/compression -- parsed and
 * residual-enumerated by the verifier, never stripped.
 * Packet 43 batch H: enum labels/policy roles parse as JSON arrays
 * (comma-joined form collided on labels containing commas; legacy
 * comma form still accepted for old fixtures), columns carry
 * collation/acl, tables carry owner/acl -- none silently stripped.
 * Regenerate after any Prisma schema or migration-history change, then
 * prove with scripts/drizzle-gate-a-verify.mjs against a fresh catalog.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTsComments } from './drizzle-drift-gate-ab.mjs';

const RESERVED = new Set([
  'return', 'new', 'delete', 'class', 'function', 'var', 'let', 'const',
  'default', 'export', 'import', 'extends', 'super', 'this', 'in', 'of',
  'typeof', 'instanceof', 'void', 'yield', 'async', 'await', 'static',
  // builder/helper names imported into generated files
  'sql', 'text', 'uuid', 'index', 'check', 'date', 'boolean', 'integer',
  'bigint', 'numeric', 'jsonb', 'timestamp', 'pgTable', 'pgEnum',
  'primaryKey', 'foreignKey', 'uniqueIndex', 'pgPolicy', 'unique',
]);
const camel = (name) => {
  const v = name.charAt(0).toLowerCase() + name.slice(1);
  return RESERVED.has(v) ? `${v}Table` : v;
};
const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const sqlTpl = (s) => {
  if (/[`]|\$\{/.test(s)) throw new Error(`unsafe sql template content: ${s}`);
  return 'sql`' + s + '`';
};

/** Prisma models: table name, scalar fields (field -> column), FK relations. */
export function parsePrisma(schemaText) {
  // 47H: strip /* */ blocks (measured in backend schema) and //
  // comment lines (a commented @@map renamed the table).
  const clean = schemaText.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .map((line) => (line.trimStart().startsWith('//') ? '' : line)).join('\n');
  const models = [];
  const modelNames = new Set(
    [...clean.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]),
  );
  for (const m of clean.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const [, model, body] = m;
    if (/@@ignore\b/.test(body)) continue;
    const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    const fields = []; // scalar/enum fields in Prisma order
    const byColumn = new Map();
    for (const raw of body.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('//') || line.startsWith('@@')) continue;
      if (/\s@ignore\b/.test(line)) continue;
      const fm = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
      if (!fm) throw new Error(`unparsed Prisma line in ${model}: ${line}`);
      const [, field, type, list, , rest] = fm;
      if (modelNames.has(type)) continue;
      const column = rest.match(/@map\("([^"]+)"\)/)?.[1] ?? field;
      const entry = { field, column, type, list: Boolean(list) };
      fields.push(entry);
      byColumn.set(column, entry);
    }
    models.push({ model, table, fields, byColumn });
  }
  const enums = [...clean.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1]);
  return { models, enums };
}

/** Catalog rows -> per-table physical description (public schema only). */
export function parseCatalog(rows) {
  const tables = new Map();
  const get = (name) => {
    if (!tables.has(name)) {
      tables.set(name, {
        name, relkind: null, rls: false, force: false, columns: [],
        pk: null, pkName: null, indexes: [], fks: [], checks: [], policies: [],
        policyDetails: [], uniques: [], constraintFlags: [],
      });
    }
    return tables.get(name);
  };
  const enums = new Map();
  const enumDetails = [];
  const nonPublicEnums = [];
  // Packet 42H: duplicate catalog rows must fail closed. Previously a
  // repeated section+key silently overwrote/pushed (enum, table) or
  // duplicated (column/index/constraint), so a corrupted or merged
  // catalog dump could false-pass Gate A/B.
  const seenRows = new Set();
  for (const row of rows) {
    const rowId = `${row.section}\u0000${row.key}`;
    if (seenRows.has(rowId)) {
      throw new Error(`duplicate catalog row ${row.section} ${row.key}`);
    }
    seenRows.add(rowId);
    if (row.section === 'enums') {
      // Keys are schema-qualified (42H); bare names are legacy fixtures.
      // Non-public enums are residuals, never merged into public by name.
      const dot = row.key.indexOf('.');
      if (dot > 0 && row.key.slice(0, dot) !== 'public') {
        nonPublicEnums.push(row.key);
        continue;
      }
      const name = dot > 0 ? row.key.slice(dot + 1) : row.key;
      // 46H: owner=/acl=/labels=<json>; 43H JSON array and legacy
      // comma-joined definitions still parse for old fixtures.
      const labelsAt = row.definition.indexOf(' labels=');
      if (labelsAt >= 0) {
        enumDetails.push(`${name} ${row.definition.slice(0, labelsAt)}`);
        enums.set(name, JSON.parse(row.definition.slice(labelsAt + 8)));
      } else {
        enums.set(name, !row.definition ? []
          : row.definition.startsWith('[') ? JSON.parse(row.definition)
          : row.definition.split(','));
      }
      continue;
    }
    if (!row.key.startsWith('public.')) continue;
    const rest = row.key.slice('public.'.length);
    if (row.section === 'tables') {
      const t = get(rest);
      t.relkind = row.definition.split(' ')[0];
      t.rls = /rls=true/.test(row.definition);
      t.force = /force=true/.test(row.definition);
      t.owner = row.definition.match(/ owner=(\S+)/)?.[1] ?? null;
      t.persistence = row.definition.match(/ persistence=(\S+)/)?.[1] ?? null;
      t.reloptions = row.definition.match(/ reloptions=(\S*)/)?.[1] ?? null;
      t.replident = row.definition.match(/ replident=(\S+)/)?.[1] ?? null;
      t.viewdefMd5 = row.definition.match(/ viewdef_md5=(\S*)/)?.[1] ?? null;
      t.seq = row.definition.match(/ seq=(\S*)/)?.[1] ?? null;
      // 45H fields (absent in pre-45H fixtures -> null, verifier skips).
      t.tablespace = row.definition.match(/ tablespace=(\S+)/)?.[1] ?? null;
      t.isPartition = / ispartition=true/.test(row.definition);
      t.partbound = row.definition.match(/ partbound=(.*?) seq_ownedby=/)?.[1] ?? null;
      t.seqOwnedBy = row.definition.match(/ seq_ownedby=(\S*)/)?.[1] ?? null;
      t.isPopulated = row.definition.match(/ ispopulated=(true|false)/)?.[1] ?? null;
      t.ofType = row.definition.match(/ oftype=(\S*)/)?.[1] || null;
      // 48H: partition key (contains spaces, e.g. RANGE (created_at)).
      t.partkey = row.definition.match(/ partkey=(.*) acl=/)?.[1] || null;
      t.acl = row.definition.match(/ acl=(.*)$/)?.[1] ?? null;
    } else if (row.section === 'columns') {
      const idx = rest.lastIndexOf('.');
      const t = get(rest.slice(0, idx));
      const m = row.definition.match(
        /^(\d+) (.+?) notnull=(true|false) default=(.*?) identity=(\S*) generated=(\S*)(?: collation=(\S+))?(?: storage=(\S+))?(?: compression=(\S+))?(?: stattarg=(\S+))?(?: options=(\S*))?(?: fdwoptions=(\S*))?(?: acl=(.*))?$/,
      );
      if (!m) throw new Error(`unparsed catalog column ${row.key}: ${row.definition}`);
      t.columns.push({
        name: rest.slice(idx + 1),
        attnum: Number(m[1]),
        type: m[2],
        notNull: m[3] === 'true',
        default: m[4] === '' ? null : m[4],
        identity: m[5] || null,
        generated: m[6] || null,
        collation: m[7] ?? 'default',
        storage: m[8] ?? null,
        compression: m[9] ?? null,
        stattarg: m[10] ?? null,
        options: m[11] ?? null,
        fdwOptions: m[12] ?? null,
        acl: m[13] ?? null,
      });
    } else if (row.section === 'constraints') {
      const idx = rest.lastIndexOf('.');
      const t = get(rest.slice(0, idx));
      const name = rest.slice(idx + 1);
      const flagMatch = row.definition.match(
        / validated=(true|false) deferrable=(true|false)(?: deferred=(true|false))?(?: noinherit=(true|false) local=(true|false) inhcount=(\d+) parent=(true|false))?$/,
      );
      if (!flagMatch) throw new Error(`constraint without flags ${row.key}: ${row.definition}`);
      t.constraintFlags.push({
        name,
        validated: flagMatch[1] === 'true',
        deferrable: flagMatch[2] === 'true',
        deferred: flagMatch[3] === 'true',
        // 45H: absent in pre-45H fixtures -> defaults, verifier skips.
        noInherit: flagMatch[4] === 'true',
        local: flagMatch[5] !== 'false',
        inhCount: Number(flagMatch[6] ?? 0),
        parent: flagMatch[7] === 'true',
      });
      const def = row.definition.slice(0, flagMatch.index);
      if (def.startsWith('PRIMARY KEY')) {
        t.pkName = name;
        t.pk = def.match(/\((.+)\)$/)[1].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
      } else if (def.startsWith('FOREIGN KEY')) {
        const fm = def.match(
          /^FOREIGN KEY \((.+?)\) REFERENCES (?:"([^"]+)"|(\w+))\((.+?)\) ON UPDATE (\w+(?: \w+)?) ON DELETE (\w+(?: \w+)?)$/,
        );
        if (!fm) throw new Error(`unparsed FK ${row.key}: ${def}`);
        const cols = (s) => s.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        t.fks.push({
          name,
          columns: cols(fm[1]),
          foreignTable: fm[2] ?? fm[3],
          foreignColumns: cols(fm[4]),
          onUpdate: fm[5].toLowerCase(),
          onDelete: fm[6].toLowerCase(),
        });
      } else if (def.startsWith('CHECK')) {
        t.checks.push({ name, expr: def.slice('CHECK '.length) });
      } else if (def.startsWith('UNIQUE')) {
        // UNIQUE [NULLS [NOT] DISTINCT] (cols) -- distinct from a unique
        // INDEX (Prisma @unique emits the latter; a hand-written UNIQUE
        // constraint must not crash the generator or hide from Gate A).
        const um = def.match(/^UNIQUE( NULLS NOT DISTINCT| NULLS DISTINCT)? \((.+)\)$/);
        if (!um) throw new Error(`unparsed UNIQUE constraint ${row.key}: ${def}`);
        t.uniques.push({
          name,
          columns: um[2].split(',').map((c) => c.trim().replace(/^"|"$/g, '')),
          nullsNotDistinct: um[1] === ' NULLS NOT DISTINCT',
        });
      } else {
        throw new Error(`unparsed constraint ${row.key}: ${def}`);
      }
    } else if (row.section === 'indexes') {
      const m = row.definition.match(
        /^CREATE (UNIQUE )?INDEX (?:"([^"]+)"|(\S+)) ON public\.(?:"([^"]+)"|(\w+)) USING (\w+) \((.+?)\)( INCLUDE \((.+?)\))?( WHERE (.+?))? valid=/,
      );
      if (!m) throw new Error(`unparsed index ${row.key}: ${row.definition}`);
      const t = get(m[4] ?? m[5]);
      const entries = m[7].split(',').map((e) => {
        // column [opclass] [ASC|DESC] [NULLS FIRST|LAST] -- pg_get_indexdef
        // omits the PG defaults (ASC, NULLS LAST for ASC / FIRST for DESC),
        // so canonicalise to the effective order/nulls. Packet 41H: DESC
        // must never be read as an opClass again.
        const em = e.trim().match(
          /^(?:"([^"]+)"|(\w+))(?: ([a-z_]\w*))?(?: (ASC|DESC))?(?: NULLS (FIRST|LAST))?$/,
        );
        if (!em || em[3] === 'ASC' || em[3] === 'DESC') {
          throw new Error(`unparsed index entry "${e}" in ${row.key}`);
        }
        const order = (em[4] ?? 'ASC').toLowerCase();
        return {
          column: em[1] ?? em[2],
          opClass: em[3] ?? null,
          order,
          nulls: em[5] ? em[5].toLowerCase() : order === 'desc' ? 'first' : 'last',
        };
      });
      const validMatch = row.definition.match(
        / valid=(true|false) ready=(true|false)(?: clustered=(true|false) tablespace=(\S+) persistence=(\S+) reloptions=(\S*)(?: primary=(true|false) exclusion=(true|false) immediate=(true|false) replident=(true|false))?)?$/,
      );
      t.indexes.push({
        name: m[2] ?? m[3],
        unique: Boolean(m[1]),
        method: m[6],
        entries,
        include: m[9]
          ? m[9].split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
          : [],
        where: m[11] ?? null,
        valid: validMatch ? validMatch[1] === 'true' : null,
        ready: validMatch ? validMatch[2] === 'true' : null,
        // 45H fields (absent in pre-45H fixtures -> null).
        clustered: validMatch?.[3] === undefined ? null : validMatch[3] === 'true',
        tablespace: validMatch?.[4] ?? null,
        persistence: validMatch?.[5] ?? null,
        reloptions: validMatch?.[6] ?? null,
        // 47H fields (absent in pre-47H fixtures -> null).
        primary: validMatch?.[7] === undefined ? null : validMatch[7] === 'true',
        exclusion: validMatch?.[8] === undefined ? null : validMatch[8] === 'true',
        immediate: validMatch?.[9] === undefined ? null : validMatch[9] === 'true',
        replident: validMatch?.[10] === undefined ? null : validMatch[10] === 'true',
      });
    } else if (row.section === 'policies') {
      const idx = rest.lastIndexOf('.');
      const t = get(rest.slice(0, idx));
      const name = rest.slice(idx + 1);
      t.policies.push(name);
      const pm = row.definition.match(
        /^(\S+) permissive=(true|false) roles=(\[.*?\]|.*?) qual=(.*?) check=(.*)$/,
      );
      if (!pm) throw new Error(`unparsed policy ${row.key}: ${row.definition}`);
      t.policyDetails.push({
        name,
        cmd: pm[1],
        permissive: pm[2] === 'true',
        roles: !pm[3] ? []
          : pm[3].startsWith('[') ? JSON.parse(pm[3]) : pm[3].split(','),
        qual: pm[4] || null,
        check: pm[5] || null,
      });
    }
  }
  for (const t of tables.values()) {
    t.columns.sort((a, b) => a.attnum - b.attnum);
    // Same-name objects on one table (possible only from a merged/
    // corrupted dump; PG forbids most) must not hide behind Map keys
    // in the verifier.
    for (const [kind, items] of [
      ['column', t.columns], ['index', t.indexes], ['fk', t.fks],
      ['check', t.checks], ['unique', t.uniques], ['policy', t.policyDetails],
    ]) {
      const names = items.map((i) => i.name);
      if (new Set(names).size !== names.length) {
        throw new Error(`duplicate ${kind} name on table ${t.name}: ${names.join(',')}`);
      }
    }
    const attnums = t.columns.map((c) => c.attnum);
    if (new Set(attnums).size !== attnums.length) {
      throw new Error(`duplicate column attnum on table ${t.name}`);
    }
  }
  return {
    tables, enums,
    enumDetails: enumDetails.sort(),
    nonPublicEnums: nonPublicEnums.sort(),
  };
}

/** Existing hand-written schema exports: table/enum name -> {varName, file}. */
export function existingExports(schemaDir) {
  const tables = new Map();
  const enums = new Map();
  const duplicates = [];
  if (!existsSync(schemaDir)) return { tables, enums, duplicates }; // platform pre-40C
  for (const file of readdirSync(schemaDir).filter((f) => f.endsWith('.ts')).sort()) {
    // Generated output is regenerated; gate-a-pilot.ts is hand-written.
    if (/^gate-a-(enums|tables-)/.test(file)) continue;
    // 47H: commented-out exports counted as hand-written coverage
    // (table never generated, report clean); duplicates overwrote.
    const text = stripTsComments(readFileSync(join(schemaDir, file), 'utf8'));
    for (const m of text.matchAll(/export const (\w+) = pgTable\(\s*['"]([^'"]+)['"]/g)) {
      if (tables.has(m[2])) duplicates.push(`table ${m[2]} in ${tables.get(m[2]).file} and ${file}`);
      else tables.set(m[2], { varName: m[1], file: file.replace(/\.ts$/, '') });
    }
    for (const m of text.matchAll(/export const (\w+) = pgEnum\(\s*['"]([^'"]+)['"]/g)) {
      if (enums.has(m[2])) duplicates.push(`enum ${m[2]} in ${enums.get(m[2]).file} and ${file}`);
      else enums.set(m[2], { varName: m[1], file: file.replace(/\.ts$/, '') });
    }
  }
  return { tables, enums, duplicates };
}

const CHUNKS = [
  ['a-c', /^[A-C]/],
  ['d-i', /^[D-I]/],
  ['j-o', /^[J-O]/],
  ['p-s', /^[P-S]/],
  ['t-z', /^[T-Z]/],
];
const chunkOf = (model) => CHUNKS.find(([, re]) => re.test(model))[0];

function builderFor(col, enumVars, used) {
  const t = col.type;
  const simple = {
    text: 'text', uuid: 'uuid', integer: 'integer', boolean: 'boolean',
    jsonb: 'jsonb', 'text[]': 'text',
  };
  if (simple[t]) {
    used.add(simple[t]);
    return `${simple[t]}(${quote(col.name)})${t === 'text[]' ? '.array()' : ''}`;
  }
  let m;
  if (t === 'bigint') { used.add('bigint'); return `bigint(${quote(col.name)}, { mode: 'bigint' })`; }
  if (t === 'date') { used.add('date'); return `date(${quote(col.name)}, { mode: 'date' })`; }
  if ((m = t.match(/^numeric\((\d+),(\d+)\)$/))) {
    used.add('numeric');
    return `numeric(${quote(col.name)}, { precision: ${m[1]}, scale: ${m[2]} })`;
  }
  if ((m = t.match(/^timestamp\((\d+)\) without time zone$/))) {
    used.add('timestamp');
    return `timestamp(${quote(col.name)}, { precision: ${m[1]} })`;
  }
  if ((m = t.match(/^timestamp\((\d+)\) with time zone$/))) {
    used.add('timestamp');
    return `timestamp(${quote(col.name)}, { precision: ${m[1]}, withTimezone: true })`;
  }
  if ((m = t.match(/^"([^"]+)"$/))) {
    const v = enumVars.get(m[1]);
    if (!v) throw new Error(`no enum var for type ${t}`);
    return `${v.varName}(${quote(col.name)})`;
  }
  throw new Error(`no builder mapping for catalog type "${t}" (${col.name})`);
}

const HEADER = (what, app = 'backend') => `/**
 * GENERATED by scripts/generate-gate-a-schema.mjs (${app === 'platform-api' ? 'Packet 40 batch C' : 'Packet 39 batch D'}) —
 * do not hand-edit; regenerate from prisma/schema.prisma + a scratch-PG
 * catalog dump of migration history, then prove with
 * scripts/drizzle-gate-a-verify.mjs. ${what}
 *
 * Typed description of existing tables, NOT a new DDL owner: Prisma
 * still owns DDL until each DB's Boss-approved cutover (single-DDL-owner
 * rule); nothing here generates or applies a migration and no repository
 * imports these tables yet. FORCE ROW LEVEL SECURITY, tenant_id_guard
 * triggers and index INCLUDE columns stay SQL-owned (drizzle-orm 0.45
 * cannot express them); pgPolicy/enableRLS mirror tenant_isolation only.
 */
`;

export const GATE_A_APPS = ['backend', 'platform-api'];

export function generate(root, catalogRows, app = 'backend') {
  if (!GATE_A_APPS.includes(app)) {
    throw new Error(`generate-gate-a-schema: unsupported --app=${app} (auth schema.ts is hand-written; verify-only)`);
  }
  const schemaDir = join(root, 'apps', app, 'src/database/schema');
  const prisma = parsePrisma(
    readFileSync(join(root, 'apps', app, 'prisma/schema.prisma'), 'utf8'),
  );
  const catalog = parseCatalog(catalogRows);
  const existing = existingExports(schemaDir);
  const report = {
    prismaModels: prisma.models.length,
    prismaEnums: prisma.enums.length,
    existingTables: existing.tables.size,
    existingEnums: existing.enums.size,
    generatedTables: 0,
    generatedEnums: 0,
    generatedColumns: 0,
    indexesDeclared: 0,
    fksDeclared: 0,
    checksDeclared: 0,
    policiesDeclared: 0,
    uniquesDeclared: 0,
    includeIndexesSqlOwned: [],
    discrepancies: [...(existing.duplicates ?? []).map(
      (d) => `duplicate hand-written export: ${d}`)],
  };

  // Enum vars: existing hand-written first, generated for the rest.
  const enumVars = new Map(existing.enums);
  const newEnums = [];
  for (const name of prisma.enums) {
    const values = catalog.enums.get(name);
    if (!values) { report.discrepancies.push(`enum ${name} missing in catalog`); continue; }
    if (!enumVars.has(name)) {
      enumVars.set(name, { varName: camel(name), file: 'gate-a-enums' });
      newEnums.push({ name, values });
    }
  }
  for (const name of catalog.enums.keys()) {
    if (!prisma.enums.includes(name)) report.discrepancies.push(`catalog enum ${name} not in Prisma`);
  }

  // Table vars for every Prisma model (existing or generated chunk).
  const modelByTable = new Map(prisma.models.map((m) => [m.table, m]));
  const tableVars = new Map();
  for (const model of prisma.models) {
    const ex = existing.tables.get(model.table);
    tableVars.set(model.table, ex ?? {
      varName: camel(model.model),
      file: `gate-a-tables-${chunkOf(model.model)}`,
    });
  }
  const seenVars = new Map();
  for (const [table, v] of tableVars) {
    if (seenVars.has(v.varName)) {
      report.discrepancies.push(`var name collision ${v.varName}: ${seenVars.get(v.varName)} vs ${table}`);
    }
    seenVars.set(v.varName, table);
  }

  // Prisma <-> catalog column reconciliation for ALL models (incl. covered).
  for (const model of prisma.models) {
    const cat = catalog.tables.get(model.table);
    if (!cat || cat.relkind !== 'r') {
      report.discrepancies.push(`model ${model.model} table ${model.table} missing in catalog`);
      continue;
    }
    const catCols = new Set(cat.columns.map((c) => c.name));
    for (const f of model.fields) {
      if (!catCols.has(f.column)) {
        report.discrepancies.push(`${model.table}.${f.column} in Prisma, not in catalog`);
      }
    }
    for (const c of cat.columns) {
      if (!model.byColumn.has(c.name)) {
        report.discrepancies.push(`${model.table}.${c.name} in catalog, not in Prisma`);
      }
    }
  }
  for (const [name, t] of catalog.tables) {
    if (t.relkind === 'r' && !modelByTable.has(name)) {
      report.discrepancies.push(`catalog table ${name} has no Prisma model`);
    }
  }

  const files = new Map(); // filename -> content
  if (newEnums.length) {
    report.generatedEnums = newEnums.length;
    files.set('gate-a-enums.ts',
      HEADER('Enum values/order are catalog truth (incl. @map values).', app) +
      `import { pgEnum } from 'drizzle-orm/pg-core';\n\n` +
      newEnums.map((e) =>
        `export const ${camel(e.name)} = pgEnum(${quote(e.name)}, [${e.values.map(quote).join(', ')}]);`,
      ).join('\n') + '\n');
  }

  // FK cycles (self-loop or mutual, e.g. CostingLot <-> Consumption):
  // unannotated config callback is TS7022/7024 implicit-any cycle.
  const cyclic = new Set();
  {
    const graph = new Map();
    for (const model of prisma.models) {
      if (existing.tables.has(model.table)) continue;
      const cat = catalog.tables.get(model.table);
      graph.set(model.table, (cat?.fks ?? []).map((fk) => fk.foreignTable)
        .filter((t) => !existing.tables.has(t)));
    }
    // Tarjan SCC
    let index = 0;
    const idx = new Map(), low = new Map(), onStack = new Set(), stack = [];
    const strongconnect = (v) => {
      idx.set(v, index); low.set(v, index); index += 1;
      stack.push(v); onStack.add(v);
      for (const w of graph.get(v) ?? []) {
        if (!graph.has(w)) continue;
        if (!idx.has(w)) { strongconnect(w); low.set(v, Math.min(low.get(v), low.get(w))); }
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
      }
      if (low.get(v) === idx.get(v)) {
        const scc = [];
        let w;
        do { w = stack.pop(); onStack.delete(w); scc.push(w); } while (w !== v);
        if (scc.length > 1 || (graph.get(v) ?? []).includes(v)) {
          for (const t of scc) cyclic.add(t);
        }
      }
    };
    for (const v of graph.keys()) if (!idx.has(v)) strongconnect(v);
  }
  report.cyclicFkTables = [...cyclic].sort();

  const byChunk = new Map(CHUNKS.map(([c]) => [c, []]));
  for (const model of prisma.models) {
    if (existing.tables.has(model.table)) continue;
    byChunk.get(chunkOf(model.model)).push(model);
  }

  for (const [chunk, models] of byChunk) {
    if (!models.length) continue;
    const used = new Set(['pgTable']);
    const imports = new Map(); // file -> Set(varName)
    const addImport = (file, varName) => {
      if (file === `gate-a-tables-${chunk}`) return;
      if (!imports.has(file)) imports.set(file, new Set());
      imports.get(file).add(varName);
    };
    let needsSql = false;
    const bodies = [];
    for (const model of models) {
      const cat = catalog.tables.get(model.table);
      const fieldOf = (column) => {
        const f = model.byColumn.get(column);
        if (!f) throw new Error(`${model.table}.${column} has no Prisma field`);
        return f.field;
      };
      const singlePk = cat.pk?.length === 1 ? cat.pk[0] : null;
      const colLines = cat.columns.map((col) => {
        let expr = builderFor(col, enumVars, used);
        const enumType = col.type.match(/^"([^"]+)"$/)?.[1];
        if (enumType) addImport(enumVars.get(enumType).file, enumVars.get(enumType).varName);
        if (col.name === singlePk) expr += '.primaryKey()';
        else if (col.notNull) expr += '.notNull()';
        if (col.default !== null) {
          needsSql = true;
          expr += `.default(${sqlTpl(col.default)})`;
        }
        report.generatedColumns += 1;
        return `    ${fieldOf(col.name)}: ${expr},`;
      });
      const config = [];
      if (cat.pk && cat.pk.length > 1) {
        used.add('primaryKey');
        config.push(`primaryKey({ columns: [${cat.pk.map((c) => `table.${fieldOf(c)}`).join(', ')}] })`);
      }
      for (const idx of cat.indexes) {
        if (idx.name === cat.pkName) continue; // PK index, declared via primaryKey
        const cols = idx.entries.map((e) => {
          // Effective order/nulls (41H): .desc() alone leaves drizzle's
          // nulls='last' default, which is NOT the PG DESC default
          // (NULLS FIRST) -- always pin nulls explicitly with order.
          let c = `table.${fieldOf(e.column)}`;
          if (e.opClass) c += `.op(${quote(e.opClass)})`;
          if (e.order === 'desc') c += '.desc()';
          else if (e.nulls === 'first') c += '.asc()';
          if (e.order === 'desc' || e.nulls === 'first') {
            c += e.nulls === 'first' ? '.nullsFirst()' : '.nullsLast()';
          }
          return c;
        });
        const fn = idx.unique ? 'uniqueIndex' : 'index';
        used.add(fn);
        let expr = idx.method === 'btree'
          ? `${fn}(${quote(idx.name)}).on(${cols.join(', ')})`
          : `${fn}(${quote(idx.name)}).using(${quote(idx.method)}, ${cols.join(', ')})`;
        if (idx.where) { needsSql = true; expr += `.where(${sqlTpl(idx.where)})`; }
        if (idx.include.length) {
          report.includeIndexesSqlOwned.push(`${idx.name} INCLUDE (${idx.include.join(', ')})`);
          expr += ` /* INCLUDE (${idx.include.join(', ')}) SQL-owned: no 0.45 builder */`;
        }
        config.push(expr);
        report.indexesDeclared += 1;
      }
      for (const uq of cat.uniques) {
        used.add('unique');
        config.push(
          `unique(${quote(uq.name)}).on(${uq.columns.map((c) => `table.${fieldOf(c)}`).join(', ')})` +
          (uq.nullsNotDistinct ? '.nullsNotDistinct()' : ''),
        );
        report.uniquesDeclared += 1;
      }
      for (const fk of cat.fks) {
        used.add('foreignKey');
        const target = tableVars.get(fk.foreignTable);
        const targetModel = modelByTable.get(fk.foreignTable);
        if (!target || !targetModel) throw new Error(`FK ${fk.name} target ${fk.foreignTable} unknown`);
        addImport(target.file, target.varName);
        const local = fk.columns.map((c) => `table.${fieldOf(c)}`).join(', ');
        const foreign = fk.foreignColumns
          .map((c) => `${target.varName}.${targetModel.byColumn.get(c).field}`)
          .join(', ');
        config.push(
          `foreignKey({ name: ${quote(fk.name)}, columns: [${local}], foreignColumns: [${foreign}] })` +
          `.onDelete(${quote(fk.onDelete)}).onUpdate(${quote(fk.onUpdate)})`,
        );
        report.fksDeclared += 1;
      }
      for (const chk of cat.checks) {
        used.add('check');
        needsSql = true;
        config.push(`check(${quote(chk.name)}, ${sqlTpl(chk.expr)})`);
        report.checksDeclared += 1;
      }
      if (!cat.rls && cat.policyDetails.length) {
        // 47H: policies on an RLS-off table were dropped silently.
        report.discrepancies.push(
          `${model.table} has ${cat.policyDetails.length} polic(ies) but RLS is off`);
      }
      if (cat.force && !cat.rls) {
        report.discrepancies.push(`${model.table} FORCE RLS but RLS is off`);
      }
      if (cat.rls) {
        used.add('pgPolicy');
        needsSql = true;
        if (!cat.policies.includes('tenant_isolation')) {
          report.discrepancies.push(`${model.table} RLS on but no tenant_isolation policy`);
        }
        // Generator emits the canonical tenant_isolation shape only; any
        // other catalog policy shape is a discrepancy, never silently
        // normalised into the canonical one (41H full-policy diff).
        for (const pol of cat.policyDetails) {
          // 47H exact shape: `tenant_id = (...) OR true` merely
          // mentions current_setting and was normalised silently.
          const canonicalExpr = /^\(?tenant_id = \(NULLIF\(current_setting\('app\.tenant_id'(?:::text)?, true\), ''(?:::text)?\)\)::uuid\)?$/;
          const canonical = pol.name === 'tenant_isolation' && pol.cmd === '*' &&
            pol.permissive && JSON.stringify(pol.roles) === '["public"]' &&
            pol.qual === pol.check && canonicalExpr.test(pol.qual ?? '');
          if (!canonical) {
            report.discrepancies.push(
              `${model.table} policy ${pol.name} non-canonical shape: cmd=${pol.cmd} ` +
              `permissive=${pol.permissive} roles=[${pol.roles}] qual=${pol.qual} check=${pol.check}`,
            );
          }
        }
        config.push(
          `pgPolicy('tenant_isolation', { using: sql\`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid\`, withCheck: sql\`tenant_id = (NULLIF(current_setting('app.tenant_id', true), ''))::uuid\` })`,
        );
        report.policiesDeclared += 1;
      }
      report.generatedTables += 1;
      const varName = tableVars.get(model.table).varName;
      // Self-referencing FK: (table: any): any[] breaks TS7022/7024 implicit-any cycle.
      const selfRef = cyclic.has(model.table);
      bodies.push(
        `export const ${varName} = pgTable(\n  ${quote(model.table)},\n  {\n${colLines.join('\n')}\n  },\n` +
        `  ${selfRef ? '(table: any): any[]' : '(table)'} => [\n${config.map((c) => `    ${c},`).join('\n')}\n  ],\n)` +
        `${cat.rls ? '.enableRLS()' : ''};`,
      );
    }
    const importLines = [];
    if (needsSql) importLines.push(`import { sql } from 'drizzle-orm';`);
    importLines.push(
      `import {\n${[...used].sort().map((u) => `  ${u},`).join('\n')}\n} from 'drizzle-orm/pg-core';`,
    );
    for (const [file, vars] of [...imports.entries()].sort()) {
      importLines.push(`import { ${[...vars].sort().join(', ')} } from './${file}';`);
    }
    files.set(`gate-a-tables-${chunk}.ts`,
      HEADER(`${models.length} tables (model names ${chunk.toUpperCase()}).`, app) +
      importLines.join('\n') + '\n\n' + bodies.join('\n\n') + '\n');
  }
  return { files, report };
}

export async function main(argv = process.argv.slice(2)) {
  const arg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const root = arg('root') ?? process.cwd();
  const app = arg('app') ?? 'backend';
  const catalogPath = arg('catalog');
  if (!catalogPath || !existsSync(catalogPath) || !GATE_A_APPS.includes(app)) {
    console.error('usage: generate-gate-a-schema.mjs --app=<backend|platform-api> --catalog=<scratch-pg catalog.json> [--root=<repo>]');
    return 2;
  }
  const rows = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const { files, report } = generate(root, rows, app);
  const schemaDir = join(root, 'apps', app, 'src/database/schema');
  mkdirSync(schemaDir, { recursive: true });
  // Prettier-format with the backend config so generated files pass the
  // backend lint gate and regeneration is byte-stable.
  let prettier = null;
  try {
    prettier = createRequire(join(root, 'package.json'))('prettier');
  } catch { console.error('warning: prettier not resolvable, writing unformatted'); }
  const prettierRc = [join(root, 'apps', app, '.prettierrc'), join(root, 'apps/backend/.prettierrc')]
    .find((p) => existsSync(p));
  const prettierConfig = prettierRc ? JSON.parse(readFileSync(prettierRc, 'utf8')) : {};
  for (const [name, raw] of files) {
    const content = prettier
      ? await prettier.format(raw, { parser: 'typescript', ...prettierConfig })
      : raw;
    writeFileSync(join(schemaDir, name), content);
    console.log(`wrote apps/${app}/src/database/schema/${name} (${content.split('\n').length} lines)`);
  }
  console.log(JSON.stringify(report, null, 1));
  return report.discrepancies.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
