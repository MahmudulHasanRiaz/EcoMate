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
 * Compared exactly: table set, column name/order/type/nullability/PK
 * (name + column order), defaults (semantic canonicalisation), indexes
 * (name/unique/method/columns/opclass/order/nulls/partial WHERE/valid/
 * ready), FKs (name/columns/target/actions), CHECKs, UNIQUE constraints,
 * constraint validated/deferrable/deferred flags, column identity/
 * generated, policies (name/cmd/permissive/roles/qual/withCheck), RLS
 * enabled, enum names/values/order. (Packet 41 batch H expanded the
 * index/policy/constraint surface; DESC was previously misread as an
 * opClass, policies compared by name only, and constraint flags were
 * stripped before comparison -- all three were false-pass paths.)
 * Enumerated SQL-owned residuals (not diffs, never hidden): FORCE RLS,
 * triggers, index INCLUDE columns (no drizzle-orm 0.45 builder), views,
 * sequences, non-public schemas/tables/enums, functions, extensions,
 * schemas, roles/role memberships, default ACLs, table/column ACLs.
 * Packet 49 batch H: subscriptions/foreign/languages/conversions/
 * access_methods/tablespaces/parameter_acls sections residual-
 * enumerated (creating one was invisible).
 * Packet 48 batch H: databases/transforms/text_search sections
 * residual-enumerated (creating one was invisible); objects on
 * non-table relkinds (matview index/policy/check/FK/unique) residual-
 * enumerated (only the view name was listed); policy role order and
 * json/array default spellings canonicalise (false diffs).
 * Packet 47 batch H: operators/casts/opclasses sections residual-
 * enumerated (creating one was invisible); index primary/exclusion/
 * immediate/replident flags and typed-table oftype diff/residual
 * (parsed-then-dropped); JSON defaults canonicalise with sorted
 * keys (jsonb key order false-diffed); character varying/time
 * type aliases canonicalise; a table named __proto__/constructor
 * vanished into / resolved through Object.prototype.
 * Packet 46 batch H: the PK backing index was skipped entirely in
 * the index loop -- an invalid/not-ready, DESC, opclass, INCLUDE,
 * partial or wrong-column PK index (or no PK index row at all)
 * verified clean; it is now shape-checked exactly (schema primaryKey
 * cannot express any non-default form). Rewrite rules / custom
 * collations / enum owner+ACL are residual-enumerated (new catalog
 * sections), matview populated state is in view residuals.
 * Packet 45 batch H: table persistence/reloptions/replident and
 * column storage/compression were parsed (44H) then dropped here --
 * an unlogged table, REPLICA IDENTITY FULL, fillfactor or lz4 column
 * verified clean with no residual; non-default values are now named
 * diffs (schema cannot express them, like collation) and owner/
 * tablespace/statistics-target/index-storage/constraint-inheritance
 * details are residual-enumerated. Non-public columns/constraints/
 * indexes/policies were silently skipped by parseCatalog and unseen
 * here; now residual-enumerated. Publications/statistics sections
 * residual-enumerated.
 * Packet 44 batch H: types/event_triggers sections residual-enumerated
 * (creating a domain/event trigger was invisible), viewdef/sequence/
 * persistence details in residuals, schema index reusing the PK index
 * name is a diff (extra-side loop matched the PK index and skipped),
 * tenant-uuid default token only for the exact reviewed expression
 * (any expression mentioning current_setting collapsed to it),
 * ::text stripping and whitespace collapse are quote-aware (string
 * literals containing ::text or double spaces collapsed), schema-side
 * generated/identity columns diff (previously dropped in describe).
 * Packet 43 batch H: exact-decimal default canonicalisation (Number()
 * collapsed 9007199254740993 onto ...992 and -0 onto 0 -- money-scale
 * false pass), schema-qualified table/enum/FK-target names (a pgSchema
 * table previously diffed as public), partitioned/foreign/other
 * relkinds and unknown catalog sections are named diffs (previously
 * silently ignored), non-default column collation is a named diff,
 * sql template column/parameter chunks render literally (was '?').
 * Exit 0 = no diffs, 1 = diffs,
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

// 44H quote-aware: whitespace inside a string literal is data, not
// formatting -- 'a  b' and 'a b' previously canonicalised equal.
const mapOutsideQuotes = (s, fn) => String(s)
  .split(/('(?:[^']|'')*')/)
  .map((part, i) => (i % 2 ? part : fn(part)))
  .join('');
const normWs = (s) => mapOutsideQuotes(s, (p) => p.replace(/\s+/g, ' ')).trim();
const stripTextCasts = (s) => mapOutsideQuotes(s, (p) => p.replace(/::text\b/g, ''));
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
    .replace(/^"([^"]+)"$/, '$1')
    // 47H: catalog format_type spellings vs drizzle builder types.
    .replace(/^character varying/, 'varchar')
    .replace(/^character\(/, 'char(');
}

/** Semantic default token: catalog expression, SQL text, or JS literal. */
/** Exact decimal token: no float rounding, -0 kept distinct from 0. */
export function canonicalNumeric(raw) {
  const m = String(raw).trim().match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/);
  if (!m || (!m[2] && !m[3])) return null;
  const sign = m[1] === '-' ? '-' : '';
  let coeff = BigInt((m[2] + (m[3] ?? '')) || '0');
  if (coeff === 0n) return `${sign}0`;
  let exp = Number(m[4] ?? 0) - (m[3] ?? '').length;
  while (coeff % 10n === 0n) { coeff /= 10n; exp += 1; }
  const digits = coeff.toString();
  if (exp >= 0) return `${sign}${digits}${'0'.repeat(exp)}`;
  const point = digits.length + exp;
  return point > 0
    ? `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
    : `${sign}0.${'0'.repeat(-point)}${digits}`;
}

// 47H: jsonb stores keys sorted (length-then-byte); a schema object
// literal in another key order is the same default, not a diff.
const stableStringify = (v) => Array.isArray(v)
  ? `[${v.map(stableStringify).join(',')}]`
  : v && typeof v === 'object'
    ? `{${Object.keys(v).sort().map(
        (k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`
    : JSON.stringify(v);

export function canonicalDefault(value) {
  if (value === undefined || value === null) return 'none';
  if (typeof value === 'boolean') return `bool:${value}`;
  if (typeof value === 'number') {
    return `num:${Object.is(value, -0) ? '-0' : canonicalNumeric(String(value))}`;
  }
  if (Array.isArray(value)) return value.length ? `array:${stableStringify(value)}` : 'empty-array';
  if (typeof value === 'object') return `json:${stableStringify(value)}`;
  // JS literal defaults are tagged by describeSchema so a plain string
  // literal is not mistaken for a SQL expression.
  if (typeof value === 'string' && value.startsWith('\u0000lit:')) {
    return `str:${value.slice(5)}`;
  }
  const s = stripOuterParens(String(value));
  if (/^(CURRENT_TIMESTAMP|now\(\))$/i.test(s)) return 'now';
  // 44H exact reviewed form only: coalesce(current_setting(...), <any
  // fallback>) previously collapsed to the same token as the NULLIF
  // form, hiding a changed tenant fallback.
  if (/^\(?NULLIF\(current_setting\('app\.tenant_id'(?:::text)?, true\), ''(?:::text)?\)\)?::uuid$/i.test(s)) {
    return 'tenant-uuid';
  }
  if (/^(true|false)$/.test(s)) return `bool:${s}`;
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
    return `num:${canonicalNumeric(s)}`;
  }
  if (s === 'ARRAY[]::text[]' || s === "'{}'::text[]") return 'empty-array';
  // 48H: ARRAY[...] literal defaults vs schema JS array defaults, and
  // '[]'::jsonb / '{}'::json spellings, false-diffed before.
  const arr = s.match(/^ARRAY\[(.*?)\](?:::[\w"]+(?:\[\])?)?$/);
  if (arr) {
    const items = arr[1].trim() === '' ? [] : arr[1].split(',').map((raw) => {
      const item = raw.trim();
      const q = item.match(/^'((?:[^']|'')*)'(?:::[\w"]+)?$/);
      if (q) return q[1].replace(/''/g, "'");
      if (/^(true|false)$/.test(item)) return item === 'true';
      if (/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(item)) return Number(item);
      return null;
    });
    if (!items.includes(null)) {
      return items.length ? `array:${stableStringify(items)}` : 'empty-array';
    }
  }
  const lit = s.match(/^'((?:[^']|'')*)'(?:::[\w"]+(?:\[\])?)?$/);
  if (lit) {
    const v = lit[1].replace(/''/g, "'");
    if (s.endsWith('::jsonb') || s.endsWith('::json')) {
      try {
        const parsed = JSON.parse(v);
        // Schema JS array defaults canonicalise as array:/empty-array
        // regardless of column type (type itself diffs separately).
        if (Array.isArray(parsed)) {
          return parsed.length
            ? `array:${stableStringify(parsed)}` : 'empty-array';
        }
        return `json:${stableStringify(parsed)}`;
      } catch { /* fall through */ }
    }
    return `str:${v}`;
  }
  return `raw:${stripTextCasts(normWs(s))}`;
}

function sqlToString(sqlObj) {
  if (!sqlObj || !Array.isArray(sqlObj.queryChunks)) return String(sqlObj);
  return sqlObj.queryChunks.map((chunk) => {
    if (chunk && Array.isArray(chunk.value)) return chunk.value.join('');
    if (chunk && Array.isArray(chunk.queryChunks)) return sqlToString(chunk);
    // 43H: column refs and bound parameters render literally -- the
    // old '?' made different columns/values indistinguishable.
    if (chunk && typeof chunk.name === 'string' && chunk.table) {
      return `"${chunk.name}"`;
    }
    if (typeof chunk === 'number' || typeof chunk === 'boolean') {
      return String(chunk);
    }
    if (typeof chunk === 'string') return `'${chunk.replace(/'/g, "''")}'`;
    if (chunk === null) return 'NULL';
    // 47H: distinct bound values must not collapse to one '?'.
    if (chunk instanceof Date) return `'${chunk.toISOString()}'`;
    if (typeof chunk === 'bigint') return chunk.toString();
    return `?${chunk?.constructor?.name ?? typeof chunk}`;
  }).join('');
}

/** Policy qual/check canonical form: deparse casts/parens removed. */
export function canonicalPolicyExpr(expr) {
  if (expr === null || expr === undefined || expr === '') return null;
  return stripOuterParens(
    mapOutsideQuotes(stripTextCasts(normWs(expr)), (p) => p.replace(/\s*::/g, '::')),
  );
}

/** Extract plain description from loaded Drizzle schema exports. */
export function describeSchema(exportsList, getTableConfig) {
  // Maps internally, plain objects out: Object.fromEntries creates
  // __proto__ as an own property instead of setting the prototype.
  const tables = new Map();
  const enums = new Map();
  // 42H fail-closed: two DIFFERENT objects claiming one table/enum
  // name previously overwrote silently (last file won), so the losing
  // definition was never diffed. Same object re-exported is deduped.
  const seenObjects = new Map();
  for (const value of exportsList) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) continue;
    if (typeof value.enumName === 'string' && Array.isArray(value.enumValues)) {
      // 43H: pgSchema enum is not the public enum of the same name.
      const qualified = value.schema && value.schema !== 'public'
        ? `${value.schema}.${value.enumName}` : value.enumName;
      const prev = seenObjects.get(`enum:${qualified}`);
      if (prev && prev !== value) {
        throw new Error(`duplicate enum definition in schema: ${qualified}`);
      }
      seenObjects.set(`enum:${qualified}`, value);
      enums.set(qualified, [...value.enumValues]);
      continue;
    }
    let config;
    try { config = getTableConfig(value); } catch { continue; }
    if (!config?.name || !Array.isArray(config.columns)) continue;
    // 43H: pgSchema table is not the public table of the same name.
    const qualified = config.schema && config.schema !== 'public'
      ? `${config.schema}.${config.name}` : config.name;
    const prevTable = seenObjects.get(`table:${qualified}`);
    if (prevTable && prevTable !== value) {
      throw new Error(`duplicate table definition in schema: ${qualified}`);
    }
    seenObjects.set(`table:${qualified}`, value);
    const pkCols = [];
    let pkName = null;
    for (const col of config.columns) if (col.primary) pkCols.push(col.name);
    for (const pk of config.primaryKeys ?? []) {
      if (pk.name) pkName = pk.name;
      for (const col of pk.columns) pkCols.push(col.name);
    }
    // Column-level .primaryKey() has no explicit name: PG/kit default.
    if (!pkName && pkCols.length) pkName = `${config.name}_pkey`;
    tables.set(qualified, {
      rls: Boolean(config.enableRLS),
      columns: config.columns.map((col) => ({
        name: col.name,
        type: canonicalType(col.getSQLType()),
        notNull: Boolean(col.notNull),
        // 44H: schema-side generated/identity was dropped here, so a
        // generated column diffed equal to a plain catalog column.
        generated: col.generated ? String(col.generated.type ?? 'stored') : null,
        identity: col.identity ? String(col.identity.type ?? 'identity') : null,
        default: canonicalDefault(
          col.default && Array.isArray(col.default.queryChunks)
            ? sqlToString(col.default)
            : typeof col.default === 'string'
              ? `\u0000lit:${col.default}`
              : col.default,
        ),
      })),
      pk: pkCols,
      pkName,
      uniques: [
        ...(config.uniqueConstraints ?? []).map((uq) => ({
          name: uq.name,
          columns: uq.columns.map((c) => c.name),
          nullsNotDistinct: Boolean(uq.nullsNotDistinct),
        })),
        ...config.columns.filter((c) => c.isUnique).map((c) => ({
          name: c.uniqueName,
          columns: [c.name],
          nullsNotDistinct: c.uniqueType === 'not distinct',
        })),
      ],
      indexes: (config.indexes ?? []).map((idx) => ({
        name: idx.config.name,
        unique: Boolean(idx.config.unique),
        method: idx.config.method ?? 'btree',
        entries: idx.config.columns.map((c) => ({
          column: c.name,
          opClass: c.indexConfig?.opClass ?? null,
          // Effective order/nulls, canonicalised like parseCatalog:
          // no indexConfig = PG default ASC NULLS LAST. Note .desc()
          // alone leaves nulls='last' in drizzle config, which diffs
          // against a catalog DESC (NULLS FIRST) -- pin .nullsFirst().
          order: c.indexConfig?.order ?? 'asc',
          nulls: c.indexConfig?.nulls ?? 'last',
        })),
        where: idx.config.where ? stripOuterParens(sqlToString(idx.config.where)) : null,
      })),
      fks: (config.foreignKeys ?? []).map((fk) => {
        const ref = fk.reference();
        return {
          name: fk.getName(),
          columns: ref.columns.map((c) => c.name),
          foreignTable: (() => {
            const fc = getTableConfig(ref.foreignTable);
            return fc.schema && fc.schema !== 'public'
              ? `${fc.schema}.${fc.name}` : fc.name;
          })(),
          foreignColumns: ref.foreignColumns.map((c) => c.name),
          onDelete: fk.onDelete ?? 'no action',
          onUpdate: fk.onUpdate ?? 'no action',
        };
      }),
      checks: (config.checks ?? []).map((chk) => ({
        name: chk.name,
        expr: stripOuterParens(sqlToString(chk.value)),
      })),
      policies: (config.policies ?? []).map((p) => ({
        name: p.name,
        // pgPolicy defaults: permissive / ALL / PUBLIC.
        cmd: { all: '*', select: 'r', insert: 'a', update: 'w', delete: 'd' }[
          p.for ?? 'all'
        ] ?? p.for,
        permissive: (p.as ?? 'permissive') === 'permissive',
        roles: p.to === undefined
          ? ['public']
          : (Array.isArray(p.to) ? p.to : [p.to]).map(String),
        qual: p.using ? canonicalPolicyExpr(sqlToString(p.using)) : null,
        check: p.withCheck ? canonicalPolicyExpr(sqlToString(p.withCheck)) : null,
      })).sort((a, b) => a.name.localeCompare(b.name)),
    });
  }
  return { tables: Object.fromEntries(tables), enums: Object.fromEntries(enums) };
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
    viewDetails: [], sequences: [], nonPublicTables: [], functions: 0,
    triggerDetails: [], functionDetails: [],
    nonPublicEnums: catalog.nonPublicEnums ?? [],
    extensions: [], schemas: [], roles: [], roleMembers: [],
    defaultAcls: [], tableAclDetails: [], columnAclDetails: [],
    types: [], eventTriggers: [],
    publications: [], statistics: [], nonPublicObjects: [],
    tableShapeDetails: [], columnShapeDetails: [],
    indexShapeDetails: [], constraintShapeDetails: [],
    rules: [], collations: [], enumDetails: catalog.enumDetails ?? [],
    operators: [], casts: [], opclasses: [],
    databases: [], transforms: [], textSearch: [], nonTableObjects: [],
    subscriptions: [], foreign: [], languages: [], conversions: [],
    accessMethods: [], tablespaces: [], parameterAcls: [],
  };
  // 43H: every catalog section is diffed, residual-enumerated, or a
  // named diff -- an unknown/ignored section previously false-passed.
  const KNOWN_SECTIONS = new Set([
    'tables', 'columns', 'constraints', 'indexes', 'enums', 'policies',
    'triggers', 'functions', 'extensions', 'schemas', 'roles',
    'role_members', 'default_acl', 'types', 'event_triggers',
    'publications', 'statistics', 'rules', 'collations',
    'operators', 'casts', 'opclasses',
    'databases', 'transforms', 'text_search',
    'subscriptions', 'foreign', 'languages', 'conversions',
    'access_methods', 'tablespaces', 'parameter_acls',
  ]);
  for (const row of catalogRows) {
    if (!KNOWN_SECTIONS.has(row.section)) {
      diffs.push(`unknown catalog section: ${row.section} ${row.key}`);
      continue;
    }
    if (row.section === 'triggers') {
      residuals.triggers += 1;
      residuals.triggerDetails.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'functions') {
      residuals.functions += 1;
      residuals.functionDetails.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'tables' && !row.key.startsWith('public.')) {
      residuals.nonPublicTables.push(row.key);
    }
    if (row.section === 'extensions') {
      residuals.extensions.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'schemas') {
      residuals.schemas.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'roles') {
      residuals.roles.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'role_members') {
      residuals.roleMembers.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'default_acl') {
      residuals.defaultAcls.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'types') {
      residuals.types.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'event_triggers') {
      residuals.eventTriggers.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'publications') {
      residuals.publications.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'statistics') {
      residuals.statistics.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'rules') {
      residuals.rules.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'collations') {
      residuals.collations.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'operators') {
      residuals.operators.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'casts') {
      residuals.casts.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'opclasses') {
      residuals.opclasses.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'databases') {
      residuals.databases.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'transforms') {
      residuals.transforms.push(`${row.key} = ${row.definition}`);
    }
    if (row.section === 'text_search') {
      residuals.textSearch.push(`${row.key} = ${row.definition}`);
    }
    // 49H: new catalog sections residual-enumerated, never hidden.
    for (const [section, field] of [
      ['subscriptions', 'subscriptions'], ['foreign', 'foreign'],
      ['languages', 'languages'], ['conversions', 'conversions'],
      ['access_methods', 'accessMethods'],
      ['tablespaces', 'tablespaces'],
      ['parameter_acls', 'parameterAcls'],
    ]) {
      if (row.section === section) {
        residuals[field].push(`${row.key} = ${row.definition}`);
      }
    }
    // 45H: parseCatalog skips non-public rows; columns/constraints/
    // indexes/policies in another schema were invisible here (only
    // the table/enum was residual-enumerated).
    if (['columns', 'constraints', 'indexes', 'policies'].includes(row.section)
        && !row.key.startsWith('public.')) {
      residuals.nonPublicObjects.push(`${row.section} ${row.key}`);
    }
  }
  const catTables = new Map(
    [...catalog.tables].filter(([, t]) => t.relkind === 'r'),
  );
  for (const [name, t] of catalog.tables) {
    if (t.relkind === 'v' || t.relkind === 'm') {
      residuals.views.push(name);
      residuals.viewDetails.push(
        `${name} owner=${t.owner} viewdef_md5=${t.viewdefMd5 ?? ''} ` +
        `ispopulated=${t.isPopulated ?? ''} acl=${t.acl}`);
    } else if (t.relkind === 'S') {
      residuals.sequences.push(
        `${name} owner=${t.owner} seq=${t.seq ?? ''} ` +
        `ownedby=${t.seqOwnedBy ?? ''} acl=${t.acl}`);
    } else if (t.relkind !== 'r') {
      // 43H: partitioned/foreign/other relkinds were silently ignored
      // (columns never diffed) -- Gate A schema cannot express them.
      diffs.push(
        `table ${name}: relkind=${t.relkind} not expressible in Gate A schema description`);
    }
    if (t.force) residuals.forceRlsTables += 1;
    // 48H: indexes/policies/checks/FKs/uniques on a matview, foreign
    // or partitioned table were attached by parseCatalog and then
    // never diffed or enumerated (only the view name was listed).
    if (t.relkind !== 'r') {
      for (const idx of t.indexes) {
        residuals.nonTableObjects.push(
          `index ${idx.name} on ${name} (${t.relkind})`);
      }
      for (const pol of t.policyDetails) {
        residuals.nonTableObjects.push(
          `policy ${name}.${pol.name} (${t.relkind})`);
      }
      for (const chk of t.checks) {
        residuals.nonTableObjects.push(
          `check ${name}.${chk.name} (${t.relkind})`);
      }
      for (const fk of t.fks) {
        residuals.nonTableObjects.push(`fk ${name}.${fk.name} (${t.relkind})`);
      }
      for (const uq of t.uniques) {
        residuals.nonTableObjects.push(
          `unique ${name}.${uq.name} (${t.relkind})`);
      }
      if (t.partkey) {
        residuals.nonTableObjects.push(
          `partkey ${name} ${t.partkey} (${t.relkind})`);
      }
    }
    // 45H: parsed-then-dropped table shape. Non-default persistence/
    // replica-identity/reloptions/partition-attachment is not
    // expressible in the schema description -> named diff (measured
    // real catalogs: all p/d/empty/not-partition, so no false diff);
    // owner/tablespace are SQL-owned residuals with details.
    if (t.relkind === 'r') {
      if (t.persistence && t.persistence !== 'p') {
        diffs.push(`${name}: persistence catalog=${t.persistence} not expressible in Gate A schema description`);
      }
      if (t.replident && t.replident !== 'd') {
        diffs.push(`${name}: replident catalog=${t.replident} not expressible in Gate A schema description`);
      }
      if (t.reloptions) {
        diffs.push(`${name}: reloptions catalog=${t.reloptions} not expressible in Gate A schema description`);
      }
      if (t.isPartition) {
        diffs.push(`${name}: attached partition (partbound=${t.partbound ?? ''}) not expressible in Gate A schema description`);
      }
      if (t.ofType) {
        diffs.push(`${name}: typed table OF ${t.ofType} not expressible in Gate A schema description`);
      }
      if (t.owner || (t.tablespace && t.tablespace !== 'pg_default')) {
        residuals.tableShapeDetails.push(
          `${name} owner=${t.owner ?? ''} tablespace=${t.tablespace ?? ''}`);
      }
    }
    if (t.acl) residuals.tableAclDetails.push(`${name} acl=${t.acl}`);
    for (const col of t.columns) {
      if (col.acl) residuals.columnAclDetails.push(`${name}.${col.name} acl=${col.acl}`);
    }
  }
  const counts = {
    catalogTables: catTables.size,
    schemaTables: Object.keys(desc.tables).length,
    catalogColumns: 0, schemaColumns: 0,
    catalogIndexes: 0, schemaIndexes: 0,
    catalogFks: 0, schemaFks: 0,
    catalogChecks: 0, schemaChecks: 0,
    catalogPolicies: 0, schemaPolicies: 0,
    catalogUniques: 0, schemaUniques: 0,
    catalogEnums: catalog.enums.size,
    schemaEnums: Object.keys(desc.enums).length,
  };
  for (const name of catTables.keys()) {
    if (!Object.hasOwn(desc.tables, name)) diffs.push(`table missing in schema: ${name}`);
  }
  for (const name of Object.keys(desc.tables)) {
    if (!catTables.has(name)) diffs.push(`table extra in schema: ${name}`);
  }
  for (const [name, cat] of catTables) {
    const sch = Object.hasOwn(desc.tables, name) ? desc.tables[name] : undefined;
    counts.catalogColumns += cat.columns.length;
    counts.catalogIndexes += cat.indexes.filter((i) => i.name !== cat.pkName).length;
    counts.catalogFks += cat.fks.length;
    counts.catalogChecks += cat.checks.length;
    counts.catalogPolicies += cat.policyDetails.length;
    counts.catalogUniques += cat.uniques.length;
    for (const idx of cat.indexes) {
      // 42H: INCLUDE columns named, not just the index -- a changed
      // INCLUDE list was invisible in residual output before.
      if (idx.include.length) {
        residuals.includeIndexes.push(`${idx.name} INCLUDE (${idx.include.join(', ')})`);
      }
    }
    if (!sch) continue;
    counts.schemaColumns += sch.columns.length;
    counts.schemaIndexes += sch.indexes.length;
    counts.schemaFks += sch.fks.length;
    counts.schemaChecks += sch.checks.length;
    counts.schemaPolicies += sch.policies.length;
    counts.schemaUniques += sch.uniques.length;
    if (sch.rls !== cat.rls) diffs.push(`${name}: rls schema=${sch.rls} catalog=${cat.rls}`);
    const catOrder = cat.columns.map((c) => c.name);
    const schOrder = sch.columns.map((c) => c.name);
    if (JSON.stringify(catOrder) !== JSON.stringify(schOrder)) {
      diffs.push(`${name}: column order/set differs schema=[${schOrder}] catalog=[${catOrder}]`);
    }
    // 42H: duplicate names inside the schema description hide behind
    // the Map lookups below (last wins) -- name them as diffs.
    for (const [kind, items] of [
      ['column', sch.columns], ['index', sch.indexes], ['fk', sch.fks],
      ['check', sch.checks], ['unique', sch.uniques], ['policy', sch.policies],
    ]) {
      const names = (items ?? []).map((i) => i.name);
      if (new Set(names).size !== names.length) {
        diffs.push(`${name}: duplicate ${kind} name in schema: ${names.join(',')}`);
      }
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
      // 45H: column compression/storage/statistics shape was parsed
      // then dropped. Compression is explicit-only -> diff; storage
      // 'e' (external) is never a type default -> residual detail;
      // stattarg/options are SQL-owned tuning -> residual detail.
      if (col.compression && col.compression !== 'default') {
        diffs.push(
          `${name}.${col.name}: compression catalog=${col.compression} ` +
          'not expressible in Gate A schema description');
      }
      if (col.storage === 'e'
          || (col.stattarg && col.stattarg !== '-1') || col.options
          || col.fdwOptions) {
        residuals.columnShapeDetails.push(
          `${name}.${col.name} storage=${col.storage ?? ''} ` +
          `stattarg=${col.stattarg ?? ''} options=${col.options ?? ''} ` +
          `fdwoptions=${col.fdwOptions ?? ''}`);
      }
      if (col.collation && col.collation !== 'default') {
        diffs.push(
          `${name}.${col.name}: collation catalog=${col.collation} ` +
          'not expressible in Gate A schema description');
      }
      if (col.identity || col.generated) {
        diffs.push(
          `${name}.${col.name}: identity/generated catalog=${col.identity}/${col.generated} ` +
          'not expressible in Gate A schema description',
        );
      }
      if ((hit.generated || hit.identity) && !col.generated && !col.identity) {
        diffs.push(
          `${name}.${col.name}: generated/identity schema=${hit.generated}/${hit.identity} ` +
          'catalog=plain');
      }
      const catDefault = canonicalDefault(col.default);
      // numeric columns: Drizzle string-mode default '0' == catalog 0.
      const numericEq = hit.type.startsWith('numeric') &&
        hit.default.startsWith('str:') && catDefault.startsWith('num:') &&
        canonicalNumeric(hit.default.slice(4)) === catDefault.slice(4);
      if (hit.default !== catDefault && !numericEq) {
        diffs.push(`${name}.${col.name}: default schema=${hit.default} catalog=${catDefault} (${col.default})`);
      }
    }
    if (JSON.stringify(sch.pk) !== JSON.stringify(cat.pk ?? [])) {
      diffs.push(`${name}: pk columns/order schema=[${sch.pk}] catalog=[${cat.pk}]`);
    }
    if ((sch.pkName ?? null) !== (cat.pkName ?? null)) {
      diffs.push(`${name}: pk name schema=${sch.pkName} catalog=${cat.pkName}`);
    }
    // Constraint flags: drizzle 0.45 schema cannot express deferrable/
    // not-validated, so any non-default flag is a named diff, never
    // stripped (41H). Adoption must adjudicate it as SQL-owned first.
    for (const flag of cat.constraintFlags) {
      if (!flag.validated || flag.deferrable || flag.deferred) {
        diffs.push(
          `${name}: constraint ${flag.name} validated=${flag.validated} ` +
          `deferrable=${flag.deferrable} deferred=${flag.deferred} not in schema description`,
        );
      }
      // 45H: CHECK NO INHERIT not expressible -> diff; inheritance/
      // partition-clone shape residual-enumerated. (PG sets
      // connoinherit=true on every PK/FK/UNIQUE -- only CHECK can
      // inherit, measured 540 false diffs before this guard.)
      if (flag.noInherit && cat.checks.some((c) => c.name === flag.name)) {
        diffs.push(
          `${name}: constraint ${flag.name} noinherit=true not in schema description`);
      }
      if (flag.local === false || flag.inhCount > 0 || flag.parent) {
        residuals.constraintShapeDetails.push(
          `${name}.${flag.name} local=${flag.local} ` +
          `inhcount=${flag.inhCount} parent=${flag.parent}`);
      }
    }
    const schUq = new Map(sch.uniques.map((u) => [u.name, u]));
    for (const uq of cat.uniques) {
      const hit = schUq.get(uq.name);
      if (!hit) { diffs.push(`${name}: UNIQUE constraint missing in schema: ${uq.name}`); continue; }
      if (JSON.stringify(hit.columns) !== JSON.stringify(uq.columns) ||
          hit.nullsNotDistinct !== uq.nullsNotDistinct) {
        diffs.push(`${uq.name}: unique schema=${JSON.stringify(hit)} catalog=${JSON.stringify(uq)}`);
      }
    }
    for (const uq of sch.uniques) {
      if (!cat.uniques.some((u) => u.name === uq.name)) {
        diffs.push(`${name}: UNIQUE constraint extra in schema: ${uq.name}`);
      }
    }
    const schIdx = new Map(sch.indexes.map((i) => [i.name, i]));
    // 46H: PK backing index shape was never checked (skipped below):
    // invalid/not-ready, DESC/opclass/INCLUDE/partial/wrong-column PK
    // indexes -- and a missing PK index row -- verified clean. The
    // schema primaryKey description can express only the canonical
    // unique btree ASC NULLS LAST form, so any other shape is a diff.
    if (cat.pkName && !cat.indexes.some((i) => i.name === cat.pkName)) {
      diffs.push(`${name}: PK index missing in catalog: ${cat.pkName}`);
    }
    for (const idx of cat.indexes) {
      if (idx.name === cat.pkName) {
        const canonicalEntries = (cat.pk ?? []).map((column) => ({
          column, opClass: null, order: 'asc', nulls: 'last',
        }));
        if (!idx.unique || idx.method !== 'btree' || idx.where
            || idx.include.length || idx.valid === false || idx.ready === false
            || idx.exclusion || idx.immediate === false
            || JSON.stringify(idx.entries) !== JSON.stringify(canonicalEntries)) {
          diffs.push(
            `${idx.name}: PK index shape catalog=${JSON.stringify(idx)} ` +
            'not expressible in Gate A schema description');
        }
        if (idx.clustered || idx.replident
            || (idx.tablespace && idx.tablespace !== 'pg_default')
            || (idx.persistence && idx.persistence !== 'p') || idx.reloptions) {
          residuals.indexShapeDetails.push(
            `${idx.name} clustered=${idx.clustered} replident=${idx.replident} ` +
            `tablespace=${idx.tablespace ?? ''} ` +
            `persistence=${idx.persistence ?? ''} reloptions=${idx.reloptions ?? ''}`);
        }
        continue;
      }
      const hit = schIdx.get(idx.name);
      if (!hit) { diffs.push(`${name}: index missing in schema: ${idx.name}`); continue; }
      if (hit.unique !== idx.unique) diffs.push(`${idx.name}: unique schema=${hit.unique} catalog=${idx.unique}`);
      if (hit.method !== idx.method) diffs.push(`${idx.name}: method schema=${hit.method} catalog=${idx.method}`);
      if (JSON.stringify(hit.entries) !== JSON.stringify(idx.entries)) {
        diffs.push(`${idx.name}: entries schema=${JSON.stringify(hit.entries)} catalog=${JSON.stringify(idx.entries)}`);
      }
      if (idx.valid === false || idx.ready === false) {
        diffs.push(`${idx.name}: index valid=${idx.valid} ready=${idx.ready} in catalog`);
      }
      // 47H: deferred-unique / exclusion / stray primary flags are
      // not expressible in the schema description.
      if (idx.immediate === false || idx.exclusion || idx.primary) {
        diffs.push(
          `${idx.name}: index primary=${idx.primary} exclusion=${idx.exclusion} ` +
          `immediate=${idx.immediate} not in schema description`);
      }
      const catWhere = idx.where ? stripOuterParens(idx.where) : null;
      if (hit.where !== catWhere) diffs.push(`${idx.name}: where schema=${hit.where} catalog=${catWhere}`);
      // 45H: clustered/tablespace/persistence/reloptions residual.
      if (idx.clustered || idx.replident
          || (idx.tablespace && idx.tablespace !== 'pg_default')
          || (idx.persistence && idx.persistence !== 'p') || idx.reloptions) {
        residuals.indexShapeDetails.push(
          `${idx.name} clustered=${idx.clustered} replident=${idx.replident} ` +
          `tablespace=${idx.tablespace ?? ''} ` +
          `persistence=${idx.persistence ?? ''} reloptions=${idx.reloptions ?? ''}`);
      }
    }
    for (const idx of sch.indexes) {
      // 44H: a schema index reusing the PK index name matched the
      // catalog PK index here and was skipped in the catalog loop --
      // any columns/unique/method false-passed.
      if (idx.name === cat.pkName) {
        diffs.push(`${name}: index extra in schema (PK index name): ${idx.name}`);
      } else if (!cat.indexes.some((i) => i.name === idx.name)) {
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
    // 42H: extra CHECK in schema was the one object class with no
    // extra-side loop (index/FK/unique all had one) -- false pass.
    for (const chk of sch.checks) {
      if (!cat.checks.some((c) => c.name === chk.name)) {
        diffs.push(`${name}: CHECK extra in schema: ${chk.name}`);
      }
    }
    // 48H: catalog roles aggregate by role OID, schema roles in
    // written order -- same set in another order false-diffed.
    const sortRoles = (pol) => ({ ...pol, roles: [...pol.roles].sort() });
    const catPolicies = cat.policyDetails.map((pol) => sortRoles({
      ...pol,
      qual: canonicalPolicyExpr(pol.qual),
      check: canonicalPolicyExpr(pol.check),
    })).sort((a, b) => a.name.localeCompare(b.name));
    const schPolicies = sch.policies.map(sortRoles)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (JSON.stringify(schPolicies) !== JSON.stringify(catPolicies)) {
      diffs.push(
        `${name}: policies schema=${JSON.stringify(schPolicies)} ` +
        `catalog=${JSON.stringify(catPolicies)}`,
      );
    }
  }
  for (const [name, values] of catalog.enums) {
    if (!Object.hasOwn(desc.enums, name)) diffs.push(`enum missing in schema: ${name}`);
    else if (JSON.stringify(desc.enums[name]) !== JSON.stringify(values)) {
      diffs.push(`enum ${name}: values schema=[${desc.enums[name]}] catalog=[${values}]`);
    }
  }
  for (const name of Object.keys(desc.enums)) {
    if (!catalog.enums.has(name)) diffs.push(`enum extra in schema: ${name}`);
  }
  residuals.includeIndexes.sort();
  residuals.views.sort();
  residuals.viewDetails.sort();
  residuals.sequences.sort();
  residuals.nonPublicTables.sort();
  residuals.triggerDetails.sort();
  residuals.functionDetails.sort();
  residuals.extensions.sort();
  residuals.schemas.sort();
  residuals.roles.sort();
  residuals.roleMembers.sort();
  residuals.defaultAcls.sort();
  residuals.tableAclDetails.sort();
  residuals.columnAclDetails.sort();
  residuals.types.sort();
  residuals.eventTriggers.sort();
  residuals.publications.sort();
  residuals.statistics.sort();
  residuals.nonPublicObjects.sort();
  residuals.tableShapeDetails.sort();
  residuals.columnShapeDetails.sort();
  residuals.indexShapeDetails.sort();
  residuals.constraintShapeDetails.sort();
  residuals.rules.sort();
  residuals.collations.sort();
  residuals.operators.sort();
  residuals.casts.sort();
  residuals.opclasses.sort();
  residuals.databases.sort();
  residuals.transforms.sort();
  residuals.textSearch.sort();
  residuals.nonTableObjects.sort();
  residuals.subscriptions.sort();
  residuals.foreign.sort();
  residuals.languages.sort();
  residuals.conversions.sort();
  residuals.accessMethods.sort();
  residuals.tablespaces.sort();
  residuals.parameterAcls.sort();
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
    `policies ${counts.schemaPolicies}/${counts.catalogPolicies} ` +
    `uniques ${counts.schemaUniques}/${counts.catalogUniques} ` +
    `enums ${counts.schemaEnums}/${counts.catalogEnums}`,
  );
  console.log(
    `sql-owned residuals: force-rls-tables=${residuals.forceRlsTables} ` +
    `triggers=${residuals.triggers} include-indexes=[${residuals.includeIndexes.join(', ')}] ` +
    `views=[${residuals.views.join(', ')}] sequences=[${residuals.sequences.join(', ')}] ` +
    `non-public=[${residuals.nonPublicTables.join(', ')}] ` +
    `non-public-enums=[${(residuals.nonPublicEnums ?? []).join(', ')}] ` +
    `functions=${residuals.functions} extensions=[${residuals.extensions.join(', ')}] ` +
    `schemas=[${residuals.schemas.join(', ')}] roles=${residuals.roles.length} ` +
    `role-members=${residuals.roleMembers.length} default-acls=${residuals.defaultAcls.length} ` +
    `table-acls=${residuals.tableAclDetails.length} column-acls=${residuals.columnAclDetails.length} ` +
    `publications=${residuals.publications.length} statistics=${residuals.statistics.length} ` +
    `non-public-objects=${residuals.nonPublicObjects.length} ` +
    `table-shape=${residuals.tableShapeDetails.length} ` +
    `column-shape=${residuals.columnShapeDetails.length} ` +
    `index-shape=${residuals.indexShapeDetails.length} ` +
    `constraint-shape=${residuals.constraintShapeDetails.length} ` +
    `rules=${residuals.rules.length} collations=${residuals.collations.length} ` +
    `operators=${residuals.operators.length} casts=${residuals.casts.length} ` +
    `opclasses=${residuals.opclasses.length} ` +
    `databases=${residuals.databases.length} ` +
    `transforms=${residuals.transforms.length} ` +
    `text-search=${residuals.textSearch.length} ` +
    `non-table-objects=${residuals.nonTableObjects.length} ` +
    `subscriptions=${residuals.subscriptions.length} ` +
    `foreign=${residuals.foreign.length} ` +
    `languages=${residuals.languages.length} ` +
    `conversions=${residuals.conversions.length} ` +
    `access-methods=${residuals.accessMethods.length} ` +
    `tablespaces=${residuals.tablespaces.length} ` +
    `parameter-acls=${residuals.parameterAcls.length} ` +
    `enum-owner-acl=${residuals.enumDetails.length}`,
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
