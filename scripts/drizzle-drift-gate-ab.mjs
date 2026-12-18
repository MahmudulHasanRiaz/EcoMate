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
 * Packet 35 batch E additions (still UNWIRED, dispatch/local only):
 *  Gate A `generate-diff`: real scratch-copy generate-and-diff logic;
 *    exits 3 NOT-READY listing exact missing prerequisites until
 *    adoption (§7) commits drizzle.config + schema + migration folder
 *    + exact-pinned drizzle-kit. Never fake-passes.
 *  Gate B `scratch-pg`: applies Prisma migration history from empty
 *    into scratch PostgreSQL (PGlite WASM + pg_trgm contrib), dumps
 *    the canonical catalog, asserts tenant-table FORCE RLS + policy,
 *    optionally diffs against a committed golden (--golden). Scratch
 *    bootstrap owner/ACLs are not production posture; live catalog
 *    fetch remains Boss-approved per DB and is NOT implemented.
 * Packet 37 batch H additions (still UNWIRED prep, no live DDL):
 *  Gate A `adoption-report`: per-app adoption inventory — Prisma
 *    models/enums vs hand-written Drizzle pgTable/pgEnum name coverage,
 *    exact missing prerequisites (config/journal/kit/schema entrypoint),
 *    and migration-history counts of SQL-owned objects drizzle-kit
 *    cannot generate (FORCE/policies/triggers/checks/partial+INCLUDE/
 *    extensions/grants/views). Name coverage is NOT column equivalence.
 *    Exits 3 while any app is NOT-READY; never described as Gate A pass.
 *  generate-diff prereqs now include the per-app schema entrypoint
 *    (auth is schema.ts, not schema/) and the scratch copy uses it;
 *    kit version match is exact-token (0.31.110 no longer passes).
 * Packet 38 batch H additions (Gate A pilot, still UNWIRED, no live DDL):
 *  adoption-report now also measures COLUMN coverage inside covered
 *    tables (DB column name, builder category vs Prisma scalar type,
 *    nullability, array-ness) so name coverage cannot masquerade as
 *    equivalence; backend pilot schema tables added under
 *    apps/backend/src/database/schema/gate-a-pilot.ts. Defaults, FKs,
 *    indexes, RLS/FORCE and triggers remain adoption-diff (Gate B)
 *    territory — column coverage is a floor, not a pass.
 * Packet 39 batch D: backend Gate A schema expanded to full 242/242
 * tables, 3093/3093 columns, 88/88 enums (generated gate-a-tables-*.ts
 * + gate-a-enums.ts via scripts/generate-gate-a-schema.mjs) and proven
 * equal to the scratch-PG migration-history catalog by
 * scripts/drizzle-gate-a-verify.mjs (indexes/FKs/CHECKs/policies too;
 * FORCE/triggers/INCLUDE/view residuals enumerated there). Gate A
 * adoption still NOT-READY: drizzle.config + journal + drizzle-kit
 * remain missing/Boss-gated per DB. List-column nullability is
 * history-dependent (see parsePrismaColumns).
 * Packet 40 batch C: platform Gate A schema generated full 65/65
 * tables, 771/771 columns, 41/41 enums (apps/platform-api/src/
 * database/schema/gate-a-*.ts, catalog-verified indexes/FKs/CHECKs);
 * auth catalog-verified 12/12 with 9 exact intentional diffs
 * allowlisted in drizzle-gate-a-verify.mjs. drizzle.config.mjs prep
 * files for all three apps are flag-OFF (throw unless
 * ECOMATE_DRIZZLE_KIT_ADOPTION=<app>), carry no dbCredentials, and
 * are wired into no CI/staging/main job. Adoption still NOT-READY
 * exit 3 everywhere: journal + drizzle-kit@0.31.11 remain Boss-gated.
 * Packet 66 batch H: index-drift tracks CREATE RECURSIVE VIEW
 * -- CREATE [OR REPLACE] [TEMP] RECURSIVE VIEW x creates a real
 * view (relkind v, measured) and squats CREATE INDEX/TABLE
 * IF NOT EXISTS exactly like CREATE VIEW, yet replay required
 * VIEW immediately after CREATE/OR REPLACE/TEMP and registered
 * the squatted creation live (false-pass); auto-names also dedup
 * around it. WITH RECURSIVE queries and a quoted "recursive"
 * view name never match as the keyword. Drop/rename/set-schema
 * reuse the plain-view lifecycle. Residual: CREATE TABLE ...
 * PARTITION OF column proof still untracked (CTAS class).
 * Adoption NOT-READY.
 * Packet 65 batch H: index-drift tracks SELECT INTO table
 * creation -- SELECT ... INTO [TEMP|UNLOGGED] [TABLE] x creates
 * a real table (relkind r, measured) and squats CREATE INDEX/
 * TABLE IF NOT EXISTS exactly like CREATE TABLE, yet replay
 * scanned only CREATE <relation> forms and registered the
 * squatted creation live (false-pass); auto-names also dedup
 * around it. INSERT INTO ... SELECT, PL/pgSQL SELECT INTO
 * <variable> (dollar-quoted, stripped) and a quoted "into"
 * column never match. Its columns stay unproven (CTAS class).
 * Residual closed in Packet 66 (CREATE RECURSIVE VIEW).
 * Adoption NOT-READY.
 * Packet 64 batch H: index-drift tracks ADD/DROP without the
 * optional COLUMN keyword -- PostgreSQL accepts ADD [COLUMN]
 * [IF NOT EXISTS] x ... and DROP [COLUMN] [IF EXISTS] x, yet
 * replay required COLUMN: a legit ADD y text UNIQUE / serial
 * was invisible (false-missing, squat unseen) and DROP x left
 * its unique live forever (false-pass). Table-constraint
 * actions (ADD CONSTRAINT/UNIQUE/PRIMARY KEY/EXCLUDE/CHECK/
 * FOREIGN KEY, DROP CONSTRAINT) never match as columns --
 * those words are not valid unquoted column names (measured).
 * Adoption NOT-READY.
 * Packet 63 batch H: index-drift tracks proven column existence
 * (CREATE TABLE body / LIKE copy / ADD COLUMN) so ADD COLUMN
 * IF NOT EXISTS on an existing column -- a PostgreSQL NOTICE
 * no-op -- no longer registers its UNIQUE/PK constraint or
 * serial/identity sequence as created. Unknown columns (CTAS /
 * PARTITION OF / INHERITS parent /
 * fragment with no CREATE TABLE) stay unproven and register as
 * before. Adoption NOT-READY.
 * Packet 62 batch H: index-drift tracks ALTER TABLE ... ALTER
 * COLUMN x ADD GENERATED ... AS IDENTITY sequences -- 57H tracked
 * identity sequences from CREATE TABLE / ADD COLUMN only, yet the
 * ALTER form creates the same auto-named <table>_<col>_seq
 * (dedup suffix, table-schema/pg_temp placement, DROP IDENTITY /
 * DROP COLUMN removal, rename/set-schema owner moves, LIKE
 * INCLUDING IDENTITY copy -- all measured) and squats CREATE
 * INDEX/TABLE IF NOT EXISTS. SET GENERATED on an existing
 * identity creates no second sequence. Adoption NOT-READY.
 * Packet 61 batch H: index-drift tracks COMPOSITE TYPE relations
 * -- CREATE TYPE x AS (...) owns a pg_class relation (relkind c)
 * and squats CREATE INDEX/TABLE IF NOT EXISTS exactly like a
 * table/view/sequence, yet replay registered the squatted
 * creation live; auto-names also dedup around it. Enum/domain/
 * range types own no relation (measured) and never squat.
 * DROP/ALTER TYPE rename/set-schema move the squat.
 * Adoption NOT-READY.
 * Packet 60 batch H: index-drift tracks UNNAMED CREATE INDEX
 * auto-names (the 46H documented residual) -- PostgreSQL names it
 * <table>_<cols>_idx (unique too, expression element expr, INCLUDE
 * columns count, dedup numeric suffix), yet replay registered
 * nothing: a squatted CREATE INDEX IF NOT EXISTS registered live
 * and the legit unnamed index was invisible. Shape/kind/owner are
 * exact; an unqualified TEMP table's indexes stay in pg_temp.
 * Adoption NOT-READY.
 * Packet 59 batch H: index-drift tracks LIKE INCLUDING
 * INDEXES/ALL copies (a 58H documented residual) -- PostgreSQL
 * copies every source index/constraint under a new auto name on
 * the new table (plain/unique index _idx, unique constraint _key,
 * PK _pkey, exclusion _excl, expression _expr_idx) and INCLUDING
 * IDENTITY/ALL copies the identity sequence, yet replay skipped
 * LIKE elements entirely: a squatted CREATE INDEX IF NOT EXISTS
 * registered live and the legit copy was invisible. Shape/kind
 * are cloned exact; last INCLUDING/EXCLUDING option wins.
 * Adoption NOT-READY.
 * Packet 58 batch H: index-drift tracks EXCLUDE constraint backing
 * indexes (a 57H documented residual) -- unnamed
 * (`<table>_<cols>_excl`, expression element `_expr_excl`) and named
 * (constraint name) exclusion indexes squat CREATE INDEX IF NOT
 * EXISTS exactly like other auto-named relations, yet replay
 * skipped EXCLUDE elements entirely and registered the squatted
 * index live; the legit exclusion index was also invisible
 * (false-missing). Shape is exact (non-unique, method, columns,
 * partial WHERE, deferrable). Adoption NOT-READY.
 * Packet 57 batch H: index-drift tracks AUTO-NAMED relations (the
 * 56H documented residual) and PK constraint indexes -- a serial/
 * identity sequence (`m_id_seq`), an unnamed UNIQUE/PK index
 * (`m_id_key`/`m_pkey`) or a named PK index squats CREATE INDEX
 * IF NOT EXISTS exactly like an explicit relation, yet replay
 * registered the squatted index live; unnamed UNIQUE/PK and named
 * PK creations were also invisible, so a declared unique they
 * satisfy false-missinged. Auto names dedup with numeric suffixes
 * like PostgreSQL; plain DROP COLUMN removes owned indexes/
 * sequences on that column (measured: no CASCADE needed).
 * Adoption NOT-READY.
 * Packet 56 batch H: index-drift tracks relation-name SQUATTING --
 * CREATE INDEX/TABLE IF NOT EXISTS is a PostgreSQL no-op when ANY
 * relation (table/view/sequence/materialized view/foreign table)
 * already owns the name, yet replay registered the index/constraint
 * as created (52H only checked the name already live as an index).
 * Non-index relations are now replayed (create/drop/rename/set-
 * schema/schema-rename/drop-schema) and squatted IF NOT EXISTS
 * creations register nothing. Auto-named relations (serial
 * sequences, unnamed PK/unique indexes) stay untracked residual.
 * Adoption NOT-READY.
 * Packet 54 batch H: index-drift tracks key-column IDENTITY --
 * RENAME COLUMN replay (index created on id, id renamed away and a
 * fresh id added: the index is on the renamed column, yet replay
 * kept columns=[id] and passed; a legit rename TO the declared
 * column false-missinged), inline column UNIQUE constraints
 * (CREATE TABLE x text CONSTRAINT m_id_key UNIQUE registered with
 * unknown columns, so a declared unique on id passed on x; ADD
 * COLUMN ... CONSTRAINT ... UNIQUE was invisible), and DEFERRABLE
 * after index_parameters (UNIQUE (id) INCLUDE (x) DEFERRABLE /
 * WITH (...) DEFERRABLE / USING INDEX TABLESPACE t DEFERRABLE
 * passed -- 52H only checked immediately after the column list).
 * Adoption NOT-READY.
 * Packet 53 batch H: index-drift parses opclass/collation key
 * elements instead of treating them as unknown (unknown stayed
 * present): a declared Gin trgm index created on the WRONG column
 * with gin_trgm_ops, a declared plain index created pattern-ops or
 * COLLATE "C", and a declared ops: index created without/with a
 * different opclass all passed. Declared ops: is now parsed and
 * compared per key; Prisma declares no collation, so any
 * non-default live collation mismatches. Adoption NOT-READY.
 * Packet 52 batch H: index-drift checks index SEMANTICS beyond the
 * 51H shape -- access method (declared type: Gin/Hash/... vs live
 * USING, default btree), per-key sort/nulls ordering (declared
 * sort:/nulls: vs live ASC/DESC/NULLS, defaults resolved), NULLS
 * NOT DISTINCT and DEFERRABLE unique constraints (Prisma uniques
 * are nulls-distinct and immediate), and CREATE INDEX IF NOT
 * EXISTS is a no-op when the name is already live (a wrong-shape
 * index followed by a correct IF NOT EXISTS re-create previously
 * overwrote the tracked shape and passed). Adoption NOT-READY.
 * Packet 51 batch H: index-drift checks the live index's SHAPE --
 * key columns (order included), uniqueness kind and partiality.
 * Name+owner alone false-passed a declared @@index([id]) created
 * on (other_col), as UNIQUE, or partial (WHERE ...), and a declared
 * @@unique created as a plain non-unique index: the declared index
 * does not exist in any of those, yet the gate passed. Expression
 * key elements are provably not the declared field; opclass/
 * collation elements stay unknown (Gate A verify territory).
 * Adoption NOT-READY.
 * Packet 50 batch H: index-drift checks the live index's OWNER
 * table, not just its name -- a declared index created on the wrong
 * table (CREATE INDEX / ADD CONSTRAINT / inline constraint) counted
 * as present, so the declared table could have no such index at all
 * and the gate still passed. Owner was already tracked for DROP
 * TABLE replay; indexDrift never compared it. Adoption NOT-READY.
 * Packet 49 batch H: index-drift replay tracks ALTER SCHEMA RENAME
 * (public renamed away left every index live; another schema renamed
 * to public stayed missing), DROP COLUMN ... CASCADE and DROP
 * MATERIALIZED VIEW (owned indexes stayed live), DROP OWNED BY
 * (fail-closed clear) and TEMP-table inline constraints (pg_temp,
 * not public); catalog queries dump subscriptions, foreign data
 * wrappers/servers/user mappings, languages, conversions, access
 * methods, tablespaces and parameter ACLs (all invisible before;
 * connection/option secrets are md5-hashed, never dumped).
 * Adoption NOT-READY.
 * Packet 48 batch H: index-drift replay tracks SET SCHEMA moves and
 * DROP SCHEMA (a moved/dropped-schema index stayed live), ONLY-form
 * renames, and scanRoot fails on migration-folder holes / model-less
 * schemas (vacuous pass); catalog queries dump partition keys,
 * databases (+ per-database/role settings), transforms, text-search
 * objects, opclass key types, statistics targets, FDW column options,
 * type defined/delim/preferred and extension config tables (all
 * invisible before); scratch-pg status is fail when RLS violations
 * exist (was pass with violations listed). Adoption NOT-READY.
 * Packet 47 batch H: index-drift replay uses PostgreSQL identifier
 * semantics (schema-qualified create/drop in another schema counted
 * as public, unquoted DROP INDEX case-folding was ignored so the
 * index stayed live, >63-byte names were not plain-truncated);
 * allowlist entries for an unknown app or duplicated entries sat
 * silent forever; scanRoot skipped a missing Prisma schema (vacuous
 * pass) and scratch-pg passed an unknown app / zero migrations;
 * rlsViolations only inspected public tenant tables and let a
 * duplicate policy row hide a weakened one; hashTree/diffTrees lost
 * files named __proto__/constructor to prototype keys; adoption
 * parsers counted commented pgTable/@@map and comment/string text
 * as SQL-owned surface; catalog queries dump operators, casts,
 * aggregate transition shape, standalone composite/base types and
 * index primary/exclusion/replica-identity flags (invisible before).
 * Adoption NOT-READY.
 * Packet 46 batch H: scratch-pg RLS assertion is policy-shape-exact
 * (a tenant_isolation policy with USING(true)/restrictive/select-only
 * passed by name), index-drift DROP INDEX lists drop every name (only
 * the first was removed) and an unnamed CREATE INDEX no longer
 * registers a live index literally named "on", generate-diff fails
 * when the kit writes outside the committed out dir (a config whose
 * out points elsewhere passed with schema drift) and hashTree sees
 * symlinks, and catalog queries dump trigger argument VALUES (count
 * only before), function retset/sqlbody/bin, enum owner/ACL,
 * publication schemas, matview populated state, rewrite rules and
 * custom collations (all invisible before). Adoption NOT-READY.
 * Packet 45 batch H: catalog canonicalisation is literal-aware
 * (whitespace collapse + reviewed rewrites previously rewrote string
 * literals, so 'a  b' == 'a b' and a literal 'CURRENT_TIMESTAMP'
 * became now()), stale allowlist entries fail (an entry suppressing
 * nothing would silently suppress the diff's return until expiry),
 * index-drift strips dollar-quoted bodies / nested block comments /
 * E-strings with a scanner (CREATE INDEX text inside a function body
 * counted as creation) and DROP TABLE removes the table's indexes
 * from the live set (dropped-table indexes counted present), and
 * catalog queries dump extension/event-trigger/type owners, table
 * tablespace/partition shape, index clustered/tablespace/persistence,
 * column statistics target/options, constraint NO INHERIT/inheritance,
 * trigger transition tables, sequence owned-by, publications and
 * extended statistics (all invisible before). Adoption NOT-READY.
 * Packet 44 batch H: allowlist expiry is strict (an unparseable
 * expires date suppressed catalog diffs forever -- Invalid Date
 * comparisons are all false), index-drift tracks the LIVE index set
 * in migration order (created-then-dropped previously counted as
 * present), and catalog queries dump view definitions, sequence
 * parameters, role replication/createdb/connlimit, table
 * persistence/reloptions, function strict/parallel/arg-defaults,
 * domain/range types and event triggers (all diffed equal before).
 * Adoption still NOT-READY exit 3.
 * Packet 43 batch H: catalog queries also dump schemas + role
 * memberships, trigger enabled/args (pg_get_triggerdef omits both --
 * a disabled trigger catalog-diffed equal), function lang/kind/rettype,
 * extension schema/relocatable, column collation, foreign tables;
 * enum labels + policy roles are JSON arrays (comma-joined labels
 * collided: ['a,b','c'] == ['a','b,c']). Adoption still NOT-READY.
 * Packet 41 batch H: catalog queries exclude pg_catalog/pg_toast
 * (constraints/indexes previously dumped system objects, inflating
 * counts and making cross-version catalog-diff noisy), policy roles
 * render PUBLIC correctly (was 'unknown (OID=0)'), constraints carry
 * deferred=. Verifier/generator expand to index order/nulls, full
 * policies, UNIQUE constraints and constraint flags -- see
 * drizzle-gate-a-verify.mjs header. Adoption still NOT-READY exit 3.
 * Exit codes: 0 pass, 1 diff/failure, 2 usage, 3 not-ready.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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

// 47H: shared Prisma comment stripping. parsePrismaModels/Columns
// did not strip at all, so a `// @@map("Fake")` comment above the
// real @@map renamed the table in adoption coverage.
function stripPrismaComments(schemaText) {
  return schemaText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('//')) return '';
      const idx = line.indexOf('//');
      return idx >= 0 && line[idx - 1] !== ':' ? line.slice(0, idx) : line;
    })
    .join('\n');
}

/** Parse Prisma schema declared indexes/uniques with DB names. */
export function parsePrismaIndexes(schemaText) {
  // Strip // comments first: schema comments mention @@unique etc.
  schemaText = stripPrismaComments(schemaText);
  const declared = [];
  const modelRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  for (const m of schemaText.matchAll(modelRe)) {
    const [, model, body] = m;
    if (/@@ignore\b/.test(body)) continue; // 47H: no DB table
    const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? model;
    const fieldMap = {};
    for (const line of body.split('\n')) {
      const fm = line.match(/^\s*(\w+)\s+\S+.*@map\("([^"]+)"\)/);
      if (fm && !line.includes('@@')) fieldMap[fm[1]] = fm[2];
    }
    for (const im of body.matchAll(/@@(index|unique)\s*\(/g)) {
      const args = balancedArgs(body, im.index + im[0].length - 1);
      const colsRaw = args.match(/\[([^\]]+)\]/)?.[1] ?? '';
      // 52H: top-level split -- field(sort: Desc, nulls: First)
      // contains a comma the old split(',') turned into a bogus
      // column. Ordering defaults resolved (asc, nulls last for
      // asc / first for desc, PostgreSQL btree defaults).
      const entries = splitTopLevel(colsRaw).map((c) => c.trim()).filter(Boolean);
      const columns = entries.map((c) => {
        const field = c.split('(')[0].trim();
        return fieldMap[field] ?? field;
      });
      const ordering = entries.map((c) => {
        const sort = /sort:\s*Desc/i.test(c) ? 'desc' : 'asc';
        const nulls = /nulls:\s*First/i.test(c) ? 'first'
          : /nulls:\s*Last/i.test(c) ? 'last'
          : sort === 'desc' ? 'first' : 'last';
        return { sort, nulls };
      });
      // 53H: declared per-key opclass (ops: raw("gin_trgm_ops"));
      // absent = the type's default opclass (null). An ops: form
      // this parser cannot read is a sentinel that never matches a
      // live opclass -- fail-closed, not silently default.
      const ops = entries.map((c) => {
        const raw = c.match(/ops:\s*raw\(\s*"([^"]+)"\s*\)/)?.[1];
        if (raw != null) return raw.trim().split('.').pop();
        return /\bops:/.test(c) ? '<unparsed-ops>' : null;
      });
      const mapName = args.match(/map:\s*"([^"]+)"/)?.[1];
      const name =
        mapName ??
        `${table}_${columns.join('_')}_${im[1] === 'unique' ? 'key' : 'idx'}`;
      // 52H: declared access method (type: Gin/Hash/Gist/Brin/
      // SpGist; absent = btree, unique constraints are always btree).
      const method = (args.match(/type:\s*(\w+)/)?.[1] ?? 'btree').toLowerCase();
      declared.push({
        name: truncate63(name), table, columns, kind: im[1], method, ordering, ops,
      });
    }
    for (const line of body.split('\n')) {
      if (line.includes('@@')) continue;
      const um = line.match(/^\s*(\w+)\s+\S+.*@unique\b/);
      if (!um || /@ignore\b/.test(line)) continue;
      const mapName = line.match(/@unique\(\s*map:\s*"([^"]+)"/)?.[1];
      const column = fieldMap[um[1]] ?? um[1];
      declared.push({
        name: truncate63(mapName ?? `${table}_${column}_key`),
        table,
        columns: [column],
        kind: 'unique-field',
        method: 'btree',
        ordering: [{ sort: 'asc', nulls: 'last' }],
        ops: [null],
      });
    }
  }
  return declared;
}

/**
 * Strip SQL comments + string literals so planted text cannot fake DDL.
 * 45H scanner, not regex: PostgreSQL block comments NEST (the old
 * regex ended at the first *​/, so `/* /* *​/ CREATE INDEX x ... *​/`
 * counted a commented index as created), function/DO bodies are
 * dollar-quoted (CREATE INDEX text inside $$...$$ counted), and
 * E'...' strings take backslash escapes (E'it\'s CREATE INDEX ...'
 * ended the literal early). Quoted identifiers are kept (index/table
 * names live there); "" inside them is an escaped quote.
 */
function stripSqlNoise(sql, { keepLiterals = false } = {}) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
    } else if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      out += ' ';
    } else if (ch === '"') {
      // Quoted identifier: keep verbatim (names are parsed from it).
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { out += '"'; i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
    } else if (ch === "'" || ((ch === 'E' || ch === 'e') && next === "'")) {
      const start = i;
      const escape = ch !== "'";
      if (escape) i += 1; // consume E, loop below consumes the quote
      i += 1;
      while (i < sql.length) {
        if (escape && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      out += keepLiterals ? sql.slice(start, i) : "''";
    } else if (ch === '$') {
      const tag = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (tag) {
        const start = i;
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? sql.length : end + tag.length;
        out += keepLiterals ? sql.slice(start, i) : "''";
      } else {
        out += ch;
        i += 1;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const IDENT = String.raw`(?:"([^"]+)"|([A-Za-z_]\w*))`;
const QUAL_IDENT = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
// 47H PostgreSQL identifier semantics: unquoted identifiers fold to
// lower case, quoted preserve case, and every identifier plain-
// truncates at 63 BYTES (Prisma's suffix-preserving truncation is a
// declared-name convention, not PG behaviour). Before this, an
// unquoted `DROP INDEX M_ID_IDX` left the live `m_id_idx` in the set
// (false pass), a >63-byte DROP name never matched the truncated
// live name, and `CREATE INDEX other.m_id_idx` / `DROP TABLE other.m`
// acted on the public object of the same name.
const pgIdent = (quoted, unquoted) => {
  const raw = quoted ?? unquoted;
  if (raw == null) return null;
  const folded = quoted != null ? raw : raw.toLowerCase();
  const buf = Buffer.from(folded, 'utf8');
  return buf.length <= 63 ? folded : buf.subarray(0, 63).toString('utf8');
};
// QUAL_IDENT capture groups at `off`: schemaQ, schemaU, nameQ, nameU.
const qualParts = (m, off) => ({
  schema: pgIdent(m[off], m[off + 1]),
  name: pgIdent(m[off + 2], m[off + 3]),
});
const identAt = (m, off) => pgIdent(m[off], m[off + 1]);

/**
 * 53H: one index key element, PostgreSQL grammar:
 *   column [COLLATE collation] [opclass [(params)]] [ASC|DESC]
 *          [NULLS FIRST|LAST]
 * (suffix order accepted leniently). Returns { column, opclass,
 * collation, ordering } -- opclass/collation null when absent (a
 * collation of "default" is the declared semantics, also null;
 * schema qualifiers are stripped, unquoted names fold). An
 * expression element (function call, cast, operator) yields the
 * '<expr>' column sentinel, provably not the declared field. Null
 * when the element cannot be proven either way (unknown stays
 * present, like unknown owner -- Gate A verify territory).
 * Before 53H any opclass/collation element made the whole column
 * list null, so wrong-column trgm, pattern-ops and COLLATE "C"
 * indexes all false-passed.
 */
function parseKeyElement(el) {
  let rest = el.trim();
  let column;
  const paren = rest.match(new RegExp(String.raw`^\(\s*${IDENT}\s*\)`));
  const plain = rest.match(new RegExp(String.raw`^${IDENT}`));
  if (paren) {
    column = identAt(paren, 1);
    rest = rest.slice(paren[0].length);
  } else if (plain && !/^\(/.test(rest)) {
    column = identAt(plain, 1);
    rest = rest.slice(plain[0].length);
    // ident immediately followed by '(' is a function call.
    if (/^\s*\(/.test(rest)) column = '<expr>';
  } else {
    column = '<expr>';
  }
  let opclass = null;
  let collation = null;
  let sort = 'asc';
  let nulls = null;
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    if (!rest) break;
    let m;
    if ((m = rest.match(new RegExp(
      String.raw`^COLLATE\s+${QUAL_IDENT}(?=\s|$)`, 'i')))) {
      const name = qualParts(m, 1).name;
      collation = name === 'default' ? null : name;
      rest = rest.slice(m[0].length);
    } else if ((m = rest.match(/^(ASC|DESC)(?=\s|$)/i))) {
      sort = m[1].toLowerCase();
      rest = rest.slice(m[0].length);
    } else if ((m = rest.match(/^NULLS\s+(FIRST|LAST)(?=\s|$)/i))) {
      nulls = m[1].toLowerCase();
      rest = rest.slice(m[0].length);
    } else if ((m = rest.match(new RegExp(String.raw`^${QUAL_IDENT}`)))
        && opclass == null
        && !/^(?:collate|asc|desc|nulls)$/i.test(qualParts(m, 1).name ?? '')) {
      // Opclass, optionally schema-qualified and/or parameterised
      // (params stay in the name: declared ops: raw() cannot spell
      // them, so a parameterised opclass mismatches fail-closed).
      opclass = qualParts(m, 1).name;
      rest = rest.slice(m[0].length);
      const params = rest.match(/^\s*\([^()]*\)/);
      if (params) {
        opclass += params[0].replace(/\s+/g, '');
        rest = rest.slice(params[0].length);
      }
    } else {
      // Leftover operator/cast/garbage: an expression when it
      // carries operator characters, otherwise unproven.
      if (/[()=+<>!~@#%^&*|/-]/.test(rest.replace(/^"[^"]+"/, ''))) {
        return {
          column: '<expr>', opclass, collation,
          ordering: { sort, nulls: nulls ?? (sort === 'desc' ? 'first' : 'last') },
        };
      }
      return null;
    }
  }
  return {
    column, opclass, collation,
    ordering: { sort, nulls: nulls ?? (sort === 'desc' ? 'first' : 'last') },
  };
}

/**
 * 51H/52H/53H: key shape of an index/constraint column list --
 * columns in order, per-key ordering (defaults resolved), opclass
 * and collation. Each field is null when any element is unproven
 * (unknown stays present); a null list (USING INDEX constraint
 * form) is all-null.
 */
function parseKeyShape(listText) {
  const unknown = {
    columns: null, ordering: null, opclasses: null, collations: null,
  };
  if (listText == null) return unknown;
  const elements = splitTopLevel(listText).map(parseKeyElement);
  if (elements.some((e) => e == null)) return unknown;
  return {
    columns: elements.map((e) => e.column),
    ordering: elements.map((e) => e.ordering),
    opclasses: elements.map((e) => e.opclass),
    collations: elements.map((e) => e.collation),
  };
}

/**
 * 54H: DEFERRABLE / INITIALLY DEFERRED may follow index_parameters
 * (INCLUDE (...), WITH (...), USING INDEX [TABLESPACE t],
 * TABLESPACE t) -- 52H checked only immediately after the column
 * list, so UNIQUE (id) INCLUDE (x) DEFERRABLE passed as immediate.
 * NOT DEFERRABLE / INITIALLY IMMEDIATE alone is the declared shape.
 */
function deferrableAfter(text) {
  let rest = text;
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    const m = rest.match(
      /^(?:INCLUDE\s*\([^()]*\)|WITH\s*\([^()]*\)|USING\s+INDEX(?:\s+TABLESPACE\s+(?:"[^"]+"|[A-Za-z_]\w*))?|TABLESPACE\s+(?:"[^"]+"|[A-Za-z_]\w*))/i);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  return /^(?:DEFERRABLE\b|INITIALLY\s+DEFERRED\b)/i.test(rest)
    || /^NOT\s+DEFERRABLE\s+INITIALLY\s+DEFERRED\b/i.test(rest);
}

/**
 * 54H: column of an inline column constraint inside CREATE TABLE
 * (`x text CONSTRAINT m_id_key UNIQUE`): the first identifier of
 * the top-level element carrying the CONSTRAINT. Null when the
 * element itself starts with CONSTRAINT (table-level form, e.g.
 * UNIQUE USING INDEX -- columns genuinely unknown) or unparseable.
 * Before 54H the inline form registered with unknown columns, so
 * a declared unique on id passed when the constraint was on x.
 */
function inlineConstraintColumn(createTableMatch) {
  const at = createTableMatch.search(/\bCONSTRAINT\b/i);
  if (at < 0) return null;
  const open = createTableMatch.indexOf('(');
  if (open < 0 || open > at) return null;
  const elements = splitTopLevel(createTableMatch.slice(open + 1, at));
  const element = (elements[elements.length - 1] ?? '').trim();
  if (/^CONSTRAINT\b/i.test(element)) return null;
  const m = element.match(new RegExp(String.raw`^${IDENT}`));
  return m ? identAt(m, 1) : null;
}

/**
 * LIVE index/unique-constraint names after replaying migration history
 * in order (44H). Previously created/dropped were independent sets and
 * indexDrift checked only `created`, so an index created in one
 * migration and dropped in a later one still counted as present --
 * declared-but-dropped false-passed. Renames move the live name;
 * DROP CONSTRAINT removes a unique; unquoted/schema-qualified names
 * parse (previously invisible, false-missing). Comment/string text
 * mentioning CREATE INDEX no longer counts as creation.
 * 47H: only public-schema objects enter/leave the live set (declared
 * Prisma indexes are public); an index/constraint created on a
 * non-public table lives in that schema even when its own name is
 * unqualified, and bare ADD/DROP CONSTRAINT in a multi-action
 * ALTER TABLE inherits that statement's table schema.
 */
export function parseMigrationIndexes(sqlTexts) {
  const live = new Set();
  const dropped = new Set();
  // 45H: owner table per live index/constraint, so DROP TABLE removes
  // its indexes from the live set (previously a dropped table's
  // indexes counted as present forever -- declared index on a table
  // dropped and recreated without it false-passed). 47H: owner is
  // schema-qualified (`public.<table>`).
  const owner = new Map();
  // 48H: non-public indexes/constraints are tracked too (key
  // `<schema>.<name>` -> owner table), so a later SET SCHEMA public
  // brings the object into the live set and SET SCHEMA away removes
  // it -- both directions were invisible (moved-away stayed live:
  // false pass; moved-in stayed missing).
  const away = new Map();
  // 51H: shape per live/away object: { unique, columns, partial }.
  // unique/columns null = unknown (cannot be proven wrong).
  const detail = new Map();
  const awayDetail = new Map();
  // 56H: non-index relation names (`<schema>.<name>`), so an
  // IF NOT EXISTS creation squatted by a table/view/sequence/
  // materialized view/foreign table registers nothing (below).
  const relations = new Set();
  // 57H: auto-named sequence owner (`<schema>.<seq>` ->
  // { table: `<schema>.<table>`, column }), so DROP TABLE / plain
  // DROP COLUMN / SET SCHEMA remove or move the sequence relation
  // with its owning column (explicit sequences need no owner).
  const seqOwner = new Map();
  // 63H: proven column existence (`<schema>.<table>` -> Set of
  // columns), from CREATE TABLE body / LIKE copy / ADD COLUMN.
  // ADD COLUMN IF NOT EXISTS on a proven-existing column is a
  // PostgreSQL NOTICE no-op -- its UNIQUE/PK/serial/identity
  // objects never exist, yet replay registered them. Unknown
  // columns (CTAS/PARTITION OF/INHERITS parent/no CREATE TABLE
  // fragment) are unproven and
  // register as before: suppression only on proof, never guess.
  const tableColumns = new Map();
  const moveColumns = (fromKey, toKey) => {
    if (fromKey === toKey || !tableColumns.has(fromKey)) return;
    tableColumns.set(toKey, tableColumns.get(fromKey));
    tableColumns.delete(fromKey);
  };
  const nameTaken = (schema, name) => relations.has(`${schema}.${name}`)
    || (schema === 'public' ? live.has(name) : away.has(`${schema}.${name}`));
  // PostgreSQL auto-name choice: plain 63-byte truncation, numeric
  // suffix on collision (m_id_key, then m_id_key1 -- measured).
  const autoName = (schema, base) => {
    const plain = (s) => pgIdent(s, undefined);
    let candidate = plain(base);
    for (let i = 1; nameTaken(schema, candidate); i += 1) {
      const suffix = String(i);
      candidate = plain(base.slice(0, 63 - suffix.length)) + suffix;
    }
    return candidate;
  };
  const uniqueShape = (columns, deferrable = false, nullsNotDistinct = false,
    kind = 'unique') => ({
    unique: true,
    kind,
    columns,
    ordering: columns.map(() => ({ sort: 'asc', nulls: 'last' })),
    opclasses: columns.map(() => null),
    collations: columns.map(() => null),
    partial: false,
    method: 'btree',
    nullsNotDistinct,
    deferrable,
  });
  const registerIndex = (schema, name, table, shape) => {
    if (schema === 'public') {
      live.add(name); dropped.delete(name);
      detail.set(name, shape);
      if (table) owner.set(name, `public.${table}`);
    } else {
      away.set(`${schema}.${name}`, table ? `${schema}.${table}` : null);
      awayDetail.set(`${schema}.${name}`, shape);
    }
  };
  const registerSequence = (schema, table, column, identity = false) => {
    const name = autoName(schema, `${table}_${column}_seq`);
    relations.add(`${schema}.${name}`);
    seqOwner.set(`${schema}.${name}`,
      { name, table: `${schema}.${table}`, column, identity });
    return name;
  };
  const events = [];
  for (const sql of sqlTexts) {
    const clean = stripSqlNoise(sql);
    const scan = (re, kind) => {
      for (const m of clean.matchAll(re)) events.push({ at: m.index, kind, m });
    };
    // 46H: name is optional in PG syntax -- an unnamed CREATE INDEX
    // previously registered a live index literally named "on" (the ON
    // keyword), false-passing a declared index of that name and hiding
    // the real auto-named index. 60H: unnamed registers under its
    // PostgreSQL auto name (see create handler).
    scan(new RegExp(
      String.raw`CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF NOT EXISTS\s+)?(?:${QUAL_IDENT}\s+)?ON\s+(?:ONLY\s+)?${QUAL_IDENT}(?:\s+USING\s+[A-Za-z_]\w*)?\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)`, 'gi'),
    'create');
    scan(new RegExp(
      String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}\s+ADD CONSTRAINT\s+${IDENT}\s+UNIQUE(?:\s+NULLS\s+(?:NOT\s+)?DISTINCT)?(?:\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\))?`, 'gi'),
    'add-constraint');
    // Multi-action ALTER TABLE: later ADD CONSTRAINT has no table prefix.
    scan(new RegExp(
      String.raw`ADD CONSTRAINT\s+${IDENT}\s+UNIQUE(?:\s+NULLS\s+(?:NOT\s+)?DISTINCT)?(?:\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\))?`, 'gi'), 'add-constraint-bare');
    // Inline table constraint: CREATE TABLE m (..., CONSTRAINT x UNIQUE(..))
    // 49H: TEMP marker captured -- a temp table's constraint lives in
    // pg_temp, not public, and previously false-passed as live.
    scan(new RegExp(
      String.raw`CREATE\s+(?:UNLOGGED\s+|(TEMP(?:ORARY)?)\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?${QUAL_IDENT}\s*\((?:[^();]|\([^()]*\))*?\bCONSTRAINT\s+${IDENT}\s+UNIQUE(?:\s+NULLS\s+(?:NOT\s+)?DISTINCT)?(?:\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\))?`, 'gi'),
    'create-table-constraint');
    // 46H: DROP INDEX takes a name LIST -- only the first name was
    // removed before, so `DROP INDEX a, b` left b live forever.
    scan(new RegExp(
      String.raw`DROP INDEX\s+(?:CONCURRENTLY\s+)?(?:IF EXISTS\s+)?${QUAL_IDENT}(?:\s*,\s*${QUAL_IDENT})*`, 'gi'),
    'drop-index');
    scan(new RegExp(
      String.raw`DROP CONSTRAINT\s+(?:IF EXISTS\s+)?${IDENT}`, 'gi'), 'drop');
    scan(new RegExp(
      String.raw`ALTER INDEX\s+(?:IF EXISTS\s+)?${QUAL_IDENT}\s+RENAME TO\s+${IDENT}`, 'gi'),
    'rename-index');
    // 48H: ONLY-form renames were invisible (regex had no ONLY).
    scan(new RegExp(
      String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}\s+RENAME CONSTRAINT\s+${IDENT}\s+TO\s+${IDENT}`, 'gi'),
    'rename-constraint');
    scan(new RegExp(
      String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}\s+RENAME TO\s+${IDENT}`, 'gi'),
    'rename-table');
    // 54H: RENAME COLUMN moves the index's key column with it --
    // replay kept the creation-time column name, so create-on-id +
    // rename id away + add fresh id false-passed (index on the
    // renamed column), and a legit rename TO the declared column
    // false-missinged. COLUMN keyword is optional in PG syntax;
    // RENAME TO (table) and RENAME CONSTRAINT cannot match (the
    // first ident would have to be followed by TO).
    scan(new RegExp(
      String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}\s+RENAME\s+(?:COLUMN\s+)?${IDENT}\s+TO\s+${IDENT}`, 'gi'),
    'rename-column');
    // 54H: ADD COLUMN ... CONSTRAINT x UNIQUE is a column unique
    // constraint (bare form; table via alterContext). 64H: the
    // COLUMN keyword is optional, as in PostgreSQL; the lookahead
    // keeps ADD CONSTRAINT/UNIQUE/... table actions from matching
    // as a column named after the keyword. Invisible
    // before -- false-missing for the legit form. Type text between
    // column and CONSTRAINT may carry paren groups (numeric(10,2))
    // but no top-level comma (that would be the next action).
    scan(new RegExp(
      String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF NOT EXISTS\s+)?(?!(?:CONSTRAINT|UNIQUE|PRIMARY|EXCLUDE|CHECK|FOREIGN|GENERATED)\b)${IDENT}(?:\([^()]*\)|[^,;()])*?\bCONSTRAINT\s+${IDENT}\s+UNIQUE(?:\s+NULLS\s+(?:NOT\s+)?DISTINCT)?\b`, 'gi'),
    'add-column-constraint');
    // 57H: auto-named relations + PK constraint indexes (the 56H
    // residual). Scanned before the 56H create-relation scans so a
    // CREATE TABLE's auto objects replay before its own table name
    // enters `relations` (first creation is not self-squatted).
    // CREATE TABLE body is parsed in the handler (balanced parens);
    // ADD COLUMN / ADD UNIQUE|PRIMARY KEY are bare forms resolved
    // through alterContext. Plain DROP COLUMN removes owned
    // indexes/sequences on that column without CASCADE (measured
    // in PostgreSQL; 49H tracked only the CASCADE form).
    scan(new RegExp(
      String.raw`CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(TEMP(?:ORARY)?)\s+|UNLOGGED\s+)?TABLE\s+(IF NOT EXISTS\s+)?${QUAL_IDENT}\s*\(`, 'gi'),
    'create-table-auto');
    scan(new RegExp(
      String.raw`\bADD\s+(?:COLUMN\s+)?(?:IF NOT EXISTS\s+)?(?!(?:CONSTRAINT|UNIQUE|PRIMARY|EXCLUDE|CHECK|FOREIGN|GENERATED)\b)${IDENT}`, 'gi'),
    'add-column-auto');
    scan(new RegExp(
      String.raw`\bADD\s+(?:CONSTRAINT\s+${IDENT}\s+)?(UNIQUE|PRIMARY\s+KEY|EXCLUDE)\b`, 'gi'),
    'add-constraint-auto');
    scan(new RegExp(
      String.raw`\bDROP\s+(?:COLUMN\s+)?(?:IF EXISTS\s+)?(?!(?:CONSTRAINT|IDENTITY|DEFAULT|NOT|EXPRESSION|GENERATED)\b)${IDENT}`, 'gi'),
    'drop-column');
    scan(new RegExp(
      String.raw`ALTER INDEX\s+(?:IF EXISTS\s+)?${QUAL_IDENT}\s+SET SCHEMA\s+${IDENT}`, 'gi'),
    'index-set-schema');
    scan(new RegExp(
      String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}\s+SET SCHEMA\s+${IDENT}`, 'gi'),
    'table-set-schema');
    scan(new RegExp(
      String.raw`DROP SCHEMA\s+(?:IF EXISTS\s+)?${QUAL_IDENT}(?:\s*,\s*${QUAL_IDENT})*`, 'gi'),
    'drop-schema');
    scan(new RegExp(
      String.raw`DROP TABLE\s+(?:IF EXISTS\s+)?${QUAL_IDENT}(?:\s*,\s*${QUAL_IDENT})*`, 'gi'),
    'drop-table');
    // 49H: ALTER SCHEMA RENAME moves every object in the schema --
    // renaming public away left all indexes live, renaming another
    // schema to public stayed missing (SET SCHEMA was tracked, 48H).
    scan(new RegExp(
      String.raw`ALTER SCHEMA\s+${IDENT}\s+RENAME TO\s+${IDENT}`, 'gi'),
    'rename-schema');
    // 49H: DROP COLUMN ... CASCADE drops dependent indexes with the
    // column; DROP MATERIALIZED VIEW drops its indexes; both left
    // owned indexes live forever. DROP OWNED BY drops every object
    // the role owns (owner unknown here -> fail-closed clear).
    // Bare form + alterContext (multi-action ALTER TABLE lists).
    scan(new RegExp(
      String.raw`\bDROP\s+(?:COLUMN\s+)?(?:IF EXISTS\s+)?(?!(?:CONSTRAINT|IDENTITY|DEFAULT|NOT|EXPRESSION|GENERATED)\b)${IDENT}\s+CASCADE\b`, 'gi'),
    'drop-column-cascade');
    scan(new RegExp(
      String.raw`DROP MATERIALIZED VIEW\s+(?:IF EXISTS\s+)?${QUAL_IDENT}(?:\s*,\s*${QUAL_IDENT})*`, 'gi'),
    'drop-matview');
    scan(/\bDROP OWNED BY\b/gi, 'drop-owned-by');
    // 55H: post-creation constraint mutation was invisible.
    // ADD CONSTRAINT x UNIQUE/PRIMARY KEY USING INDEX y adopts the
    // index: PG renames y to x and the constraint takes y's columns
    // -- replay registered x with unknown columns (wrong-column y
    // passed, the 54H documented residual) and kept y live (a
    // declared index/unique named y passed after it ceased to
    // exist). Constraint name is optional (defaults to index name).
    scan(new RegExp(
      String.raw`\bADD\s+(?:CONSTRAINT\s+${IDENT}\s+)?(UNIQUE|PRIMARY\s+KEY)\s+USING\s+INDEX\s+${QUAL_IDENT}`, 'gi'),
    'add-constraint-using-index');
    // 55H: ALTER CONSTRAINT x DEFERRABLE / INITIALLY DEFERRED turns
    // an immediate unique deferrable after creation -- replay kept
    // the creation-time immediate shape and passed. Bare form covers
    // multi-action lists (alterContext names the table); the full
    // ALTER TABLE form matches the same bare pattern.
    scan(new RegExp(
      String.raw`\bALTER\s+CONSTRAINT\s+${IDENT}\s+((?:NOT\s+)?DEFERRABLE|INITIALLY\s+(?:DEFERRED|IMMEDIATE))(?:\s+((?:NOT\s+)?DEFERRABLE|INITIALLY\s+(?:DEFERRED|IMMEDIATE)))?`, 'gi'),
    'alter-constraint');
    // 56H: relation-name squatting. PostgreSQL relation names are
    // schema-unique across tables/indexes/views/sequences/etc, and
    // IF NOT EXISTS checks only the NAME: `CREATE TABLE m_id_idx
    // (...); CREATE INDEX IF NOT EXISTS m_id_idx ON m (id)` is a
    // NOTICE no-op -- no index is created -- yet replay registered
    // it live and the declared index passed. Same for CREATE TABLE
    // IF NOT EXISTS squatted by an existing table/view/index: its
    // inline unique constraint never exists. 52H checked only the
    // name already live AS AN INDEX. Scanned after
    // create-table-constraint so a first creation's constraint
    // replays before its own table enters `relations`.
    scan(new RegExp(
      String.raw`CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(TEMP(?:ORARY)?)\s+|UNLOGGED\s+)?TABLE\s+(?:IF NOT EXISTS\s+)?${QUAL_IDENT}`, 'gi'),
    'create-relation');
    // 66H: RECURSIVE sits between TEMP and VIEW in PostgreSQL
    // syntax (CREATE [OR REPLACE] [TEMP] [RECURSIVE] VIEW x,
    // relkind v measured PG17.5); without it the view was
    // invisible and a squatted IF NOT EXISTS registered live.
    // WITH RECURSIVE (query) and quoted "recursive" never match.
    scan(new RegExp(
      String.raw`CREATE\s+(?:OR REPLACE\s+)?(?:(TEMP(?:ORARY)?)\s+)?(?:RECURSIVE\s+)?VIEW\s+${QUAL_IDENT}`, 'gi'),
    'create-relation');
    scan(new RegExp(
      String.raw`CREATE\s+(MATERIALIZED)\s+VIEW\s+(?:IF NOT EXISTS\s+)?${QUAL_IDENT}`, 'gi'),
    'create-relation');
    scan(new RegExp(
      String.raw`CREATE\s+(?:(TEMP(?:ORARY)?)\s+)?SEQUENCE\s+(?:IF NOT EXISTS\s+)?${QUAL_IDENT}`, 'gi'),
    'create-relation');
    scan(new RegExp(
      String.raw`CREATE\s+(FOREIGN)\s+TABLE\s+(?:IF NOT EXISTS\s+)?${QUAL_IDENT}`, 'gi'),
    'create-relation');
    // 61H: composite type relation (relkind c) squats IF NOT
    // EXISTS; enum/domain/range own no relation and must not
    // register (all measured). Marker group 1 = TYPE.
    scan(new RegExp(
      String.raw`CREATE\s+(TYPE)\s+${QUAL_IDENT}\s+AS\s*\(`, 'gi'),
    'create-relation');
    // 65H: SELECT ... INTO [TEMP|UNLOGGED] [TABLE] x creates a
    // real table (relkind r, measured PG17.5) and squats CREATE
    // INDEX/TABLE IF NOT EXISTS exactly like CREATE TABLE, yet
    // replay scanned only CREATE <relation> forms. Marker group 1
    // = TEMP (handler layout as above). INSERT INTO ... SELECT
    // has no INTO after its SELECT; PL/pgSQL SELECT INTO
    // <variable> is dollar-quoted and stripped (45H); a quoted
    // "into" column / AS into alias must not register a phantom
    // relation named after the following FROM keyword.
    scan(new RegExp(
      String.raw`\bSELECT\b[^;]*?(?<!")\bINTO\s+((?:TEMP(?:ORARY)?)\s+)?(?:UNLOGGED\s+)?(?:TABLE\s+)?(?!(?:FROM|WHERE|GROUP|ORDER|LIMIT|HAVING|WINDOW|UNION|INTERSECT|EXCEPT|JOIN|RETURNING)\b)${QUAL_IDENT}`, 'gi'),
    'create-relation');
    scan(new RegExp(
      String.raw`DROP\s+(?:VIEW|SEQUENCE|FOREIGN\s+TABLE|TYPE)\s+(?:IF EXISTS\s+)?${QUAL_IDENT}(?:\s*,\s*${QUAL_IDENT})*`, 'gi'),
    'drop-relation');
    scan(new RegExp(
      String.raw`ALTER\s+(?:VIEW|SEQUENCE|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|TYPE)\s+(?:IF EXISTS\s+)?${QUAL_IDENT}\s+RENAME TO\s+${IDENT}`, 'gi'),
    'rename-relation');
    scan(new RegExp(
      String.raw`ALTER\s+(?:VIEW|SEQUENCE|MATERIALIZED\s+VIEW|FOREIGN\s+TABLE|TYPE)\s+(?:IF EXISTS\s+)?${QUAL_IDENT}\s+SET SCHEMA\s+${IDENT}`, 'gi'),
    'relation-set-schema');
    // 62H: ALTER COLUMN x ADD GENERATED ... AS IDENTITY creates
    // the auto-named identity sequence (57H tracked CREATE TABLE /
    // ADD COLUMN identity only); DROP IDENTITY removes it. Bare
    // forms resolved through alterContext (multi-action lists).
    // SET GENERATED (existing identity, no new sequence) and
    // GENERATED ... AS (...) STORED (no sequence) never match.
    scan(new RegExp(
      String.raw`\bALTER\s+(?:COLUMN\s+)?${IDENT}\s+ADD\s+GENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b`, 'gi'),
    'add-identity');
    scan(new RegExp(
      String.raw`\bALTER\s+(?:COLUMN\s+)?${IDENT}\s+DROP\s+IDENTITY\b`, 'gi'),
    'drop-identity');
    events.sort((a, b) => a.at - b.at);
    // 47H statement context for bare ADD/DROP CONSTRAINT: the table
    // of the enclosing ALTER TABLE (no ';' between), schema included.
    const alterContext = (at) => {
      const head = clean.slice(0, at);
      const m = [...head.matchAll(new RegExp(
        String.raw`ALTER TABLE\s+(?:IF EXISTS\s+)?(?:ONLY\s+)?${QUAL_IDENT}`, 'gi'))].pop();
      if (!m || head.slice(m.index).includes(';')) return null;
      const { schema, name } = qualParts(m, 1);
      return { schema: schema ?? 'public', table: name,
        qualified: schema != null };
    };
    // 57H: UNIQUE / PRIMARY KEY occurrences in a column element or
    // ADD COLUMN action, named (CONSTRAINT x ...) or unnamed.
    // Quoted "unique" type names and unique(...) calls are not
    // constraints. Named UNIQUE is registered by the pre-57H events
    // (recorded here only so a same-statement PK can reuse it).
    const constraintOccurrences = (text) => {
      const out = [];
      for (const m of text.matchAll(/\b(UNIQUE|PRIMARY\s+KEY)\b/gi)) {
        if (text[m.index - 1] === '"' || text[m.index + m[0].length] === '"') continue;
        if (/^UNIQUE$/i.test(m[1]) && /^\s*\(/.test(text.slice(m.index + m[0].length))) continue;
        const named = text.slice(0, m.index)
          .match(new RegExp(String.raw`CONSTRAINT\s+${IDENT}\s*$`, 'i'));
        out.push({
          kind: /^UNIQUE$/i.test(m[1]) ? 'unique' : 'pk',
          name: named ? identAt(named, 1) : null,
          at: m.index,
          tail: text.slice(m.index + m[0].length),
        });
      }
      return out;
    };
    const deferrableIn = (tail) => /\bINITIALLY\s+DEFERRED\b/i.test(tail)
      || (/\bDEFERRABLE\b/i.test(tail) && !/\bNOT\s+DEFERRABLE\b/i.test(tail));
    // Register one unique/PK constraint index. `stmt` (CREATE TABLE
    // only) tracks same-statement registrations: PostgreSQL reuses
    // a same-columns unique index for the PK (renamed to *_pkey)
    // and creates no second index for a duplicate unnamed unique
    // (both measured); ALTER TABLE ADD UNIQUE dedups to *_key1.
    const registerConstraint = (schema, table, occ, columns, stmt) => {
      const shape = uniqueShape(
        columns, deferrableIn(occ.tail),
        /\bNULLS\s+NOT\s+DISTINCT\b/i.test(occ.tail), occ.kind);
      if (occ.name) {
        if (occ.kind === 'unique') {
          stmt?.push({ name: occ.name, columns, kind: 'unique' });
          return; // pre-57H events register named uniques
        }
        registerIndex(schema, occ.name, table, shape);
        stmt?.push({ name: occ.name, columns, kind: 'pk' });
        return;
      }
      if (stmt) {
        const same = stmt.find((s) => s.kind === 'unique'
          && JSON.stringify(s.columns) === JSON.stringify(columns));
        if (same && occ.kind === 'unique') return;
        if (same && occ.kind === 'pk') {
          const pkName = autoName(schema, `${table}_pkey`);
          if (schema === 'public') {
            live.delete(same.name); detail.delete(same.name);
            owner.delete(same.name); dropped.add(same.name);
          } else {
            away.delete(`${schema}.${same.name}`);
            awayDetail.delete(`${schema}.${same.name}`);
          }
          registerIndex(schema, pkName, table, shape);
          same.name = pkName; same.kind = 'pk';
          return;
        }
      }
      const base = occ.kind === 'pk'
        ? `${table}_pkey`
        : `${table}_${columns.join('_')}_key`;
      const name = autoName(schema, base);
      registerIndex(schema, name, table, shape);
      stmt?.push({ name, columns, kind: occ.kind });
    };
    // 58H: EXCLUDE constraint backing index (57H residual). Unnamed
    // auto-name is <table>_<cols>_excl with `expr` for an expression
    // element, named takes the constraint name (both measured);
    // duplicate identical unnamed exclusion in one CREATE TABLE
    // reuses one index, ALTER ADD dedups to _excl1 (measured).
    // `rest` is the text after the EXCLUDE keyword.
    const registerExclusion = (schema, table, name, rest, stmt) => {
      const head = rest.match(/^\s*(?:USING\s+([A-Za-z_]\w*)\s*)?\(/i);
      if (!head) return;
      const openIdx = head[0].length - 1;
      const elementsText = balancedArgs(rest, openIdx);
      const tail = rest.slice(openIdx + elementsText.length + 2);
      const elements = splitTopLevel(elementsText).map((el) => {
        const withAt = el.search(/\bWITH\b/i);
        return parseKeyElement(withAt >= 0 ? el.slice(0, withAt) : el);
      });
      const known = elements.every((e) => e != null);
      const columns = known ? elements.map((e) => e.column) : null;
      const shape = {
        unique: false,
        kind: 'exclude',
        columns,
        ordering: known ? elements.map((e) => e.ordering) : null,
        opclasses: known ? elements.map((e) => e.opclass) : null,
        collations: known ? elements.map((e) => e.collation) : null,
        partial: /\bWHERE\b/i.test(tail),
        method: (head[1] ?? 'gist').toLowerCase(),
        nullsNotDistinct: false,
        deferrable: deferrableIn(tail),
      };
      const sig = `${shape.method}|${elementsText.replace(/\s+/g, ' ')}`
        + `|${shape.partial}|${shape.deferrable}`;
      if (stmt && !name
          && stmt.some((e) => e.kind === 'exclude' && e.sig === sig)) return;
      const parts = (columns ?? elements.map(() => 'expr'))
        .map((c) => (c === '<expr>' ? 'expr' : c));
      const indexName = name
        ?? autoName(schema, `${table}_${parts.join('_')}_excl`);
      registerIndex(schema, indexName, table, shape);
      stmt?.push({ name: indexName, columns, kind: 'exclude', sig });
    };
    const columnAuto = (schema, table, column, text, stmt) => {
      const rest = text.replace(new RegExp(String.raw`^\s*${IDENT}`), '');
      const identity = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/i
        .test(rest);
      if (/^\s*(?:smallserial|serial|bigserial)\b/i.test(rest) || identity) {
        registerSequence(schema, table, column, identity);
      }
      for (const occ of constraintOccurrences(rest)) {
        registerConstraint(schema, table, occ, [column], stmt);
      }
    };
    for (const { at, kind, m } of events.splice(0)) {
      if (kind === 'create') {
        const idx = qualParts(m, 1);
        const tbl = qualParts(m, 5);
        // 60H: an unqualified table that exists only as TEMP lives
        // in pg_temp (search path puts it first), so its indexes do
        // too -- they must not register as public.
        const tblSchema = tbl.schema
          ?? (tbl.name && relations.has(`pg_temp.${tbl.name}`)
            ? 'pg_temp' : 'public');
        // Index lives in its table's schema unless explicitly qualified.
        const idxSchema = idx.schema ?? tblSchema;
        // 51H shape: UNIQUE keyword, key columns (group 9), and a
        // trailing WHERE in the same statement = partial index.
        const tail = clean.slice(at + m[0].length);
        const stmtTail = tail.slice(0, tail.indexOf(';') === -1 ? tail.length : tail.indexOf(';'));
        const shape = {
          unique: /^CREATE\s+UNIQUE\s+INDEX/i.test(m[0]),
          kind: 'index',
          ...parseKeyShape(m[9]),
          partial: /\bWHERE\b/i.test(stmtTail),
          // 52H semantics: access method (absent USING = btree),
          // per-key ordering, NULLS NOT DISTINCT in the tail.
          method: (m[0].match(/\bUSING\s+([A-Za-z_]\w*)/i)?.[1] ?? 'btree')
            .toLowerCase(),
          nullsNotDistinct: /\bNULLS\s+NOT\s+DISTINCT\b/i.test(stmtTail),
          deferrable: false,
        };
        // 60H: unnamed CREATE INDEX (the 46H residual) auto-names
        // <table>_<cols>_idx in PostgreSQL -- unique too, expression
        // element `expr`, INCLUDE columns count, dedup numeric
        // suffix (all measured) -- so it squats a later IF NOT
        // EXISTS and can satisfy a declared index of that name.
        // Unknown key columns cannot be named and register nothing
        // (fail-closed, as 46H). IF NOT EXISTS without a name is a
        // PostgreSQL syntax error (measured), so no squat check.
        let idxName = idx.name;
        if (!idxName && tbl.name && shape.columns != null) {
          const include = stmtTail.match(
            /^\s*INCLUDE\s*\(([^()]*)\)/i)?.[1];
          const includeCols = include == null ? []
            : splitTopLevel(include).map((c) => parseKeyElement(c)?.column);
          if (!includeCols.includes(undefined)) {
            const parts = [...shape.columns, ...includeCols]
              .map((c) => (c === '<expr>' ? 'expr' : c));
            idxName = autoName(idxSchema,
              `${tbl.name}_${parts.join('_')}_idx`);
          }
        }
        // 52H: CREATE INDEX IF NOT EXISTS with the name already
        // live is a PostgreSQL no-op -- it must not overwrite the
        // tracked owner/shape of the existing (wrong) index.
        // 56H: same when a non-index relation squats the name.
        if (idx.name
            && /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?IF NOT EXISTS\b/i
              .test(m[0])
            && (relations.has(`${idxSchema}.${idx.name}`)
              || (idxSchema === 'public'
                ? live.has(idx.name)
                : away.has(`${idxSchema}.${idx.name}`)))) {
          continue;
        }
        if (idxName && idxSchema === 'public') {
          live.add(idxName); dropped.delete(idxName);
          detail.set(idxName, shape);
          if (tbl.name) owner.set(idxName, `${tblSchema}.${tbl.name}`);
        } else if (idxName) {
          away.set(`${idxSchema}.${idxName}`,
            tbl.name ? `${tblSchema}.${tbl.name}` : null);
          awayDetail.set(`${idxSchema}.${idxName}`, shape);
        }
      } else if (kind === 'drop-index') {
        const list = m[0].replace(
          /^DROP INDEX\s+(?:CONCURRENTLY\s+)?(?:IF EXISTS\s+)?/i, '');
        for (const mm of list.matchAll(new RegExp(QUAL_IDENT, 'g'))) {
          const { schema, name } = qualParts(mm, 1);
          if (!name) continue;
          if (name === 'cascade' || name === 'restrict') continue;
          if ((schema ?? 'public') !== 'public') {
            away.delete(`${schema}.${name}`);
            awayDetail.delete(`${schema}.${name}`);
            continue;
          }
          live.delete(name);
          detail.delete(name);
          owner.delete(name);
          dropped.add(name);
        }
      } else if (kind === 'add-constraint-using-index') {
        // 55H: adopt the target index's known shape under the
        // constraint name and consume the target name (PG renames
        // the index). Untracked target stays unknown-present
        // (documented residual); a target owned by another table
        // cannot be adopted in PG, so fail closed (no registration).
        const ctx = alterContext(at);
        const target = qualParts(m, 4);
        const schema = ctx?.schema ?? target.schema ?? 'public';
        const name = identAt(m, 1) ?? target.name;
        const tail = clean.slice(at + m[0].length);
        const stmtTail = tail.slice(0,
          tail.indexOf(';') === -1 ? tail.length : tail.indexOf(';'));
        const deferrable = /\bINITIALLY\s+DEFERRED\b/i.test(stmtTail)
          || (/\bDEFERRABLE\b/i.test(stmtTail)
            && !/\bNOT\s+DEFERRABLE\b/i.test(stmtTail));
        const awayKey = `${schema}.${target.name}`;
        const targetOwner = schema === 'public'
          ? owner.get(target.name) : away.get(awayKey);
        if (ctx && targetOwner != null
            && targetOwner !== `${ctx.schema}.${ctx.table}`) {
          continue;
        }
        const adopted = schema === 'public'
          ? detail.get(target.name) : awayDetail.get(awayKey);
        const adoptKind = /^PRIMARY/i.test(m[3]) ? 'pk' : 'unique';
        const shape = adopted
          ? { ...adopted, unique: true, kind: adoptKind, partial: false, deferrable }
          : {
              unique: true, kind: adoptKind, columns: null, ordering: null,
              opclasses: null, collations: null, partial: false,
              method: 'btree', nullsNotDistinct: false, deferrable,
            };
        if (schema === 'public') {
          live.delete(target.name); detail.delete(target.name);
          owner.delete(target.name); dropped.add(target.name);
          live.add(name); dropped.delete(name);
          detail.set(name, shape);
          if (ctx) owner.set(name, `public.${ctx.table}`);
          else if (targetOwner) owner.set(name, targetOwner);
        } else {
          away.delete(awayKey); awayDetail.delete(awayKey);
          away.set(`${schema}.${name}`,
            ctx ? `${ctx.schema}.${ctx.table}` : (targetOwner ?? null));
          awayDetail.set(`${schema}.${name}`, shape);
        }
      } else if (kind === 'alter-constraint') {
        // 55H: mutate deferrability in place. INITIALLY DEFERRED
        // implies DEFERRABLE; NOT DEFERRABLE heals to immediate;
        // INITIALLY IMMEDIATE alone keeps a deferrable constraint
        // deferrable (still not the declared immediate unique).
        const ctx = alterContext(at);
        const name = identAt(m, 1);
        const clauses = [m[3], m[4]].filter(Boolean)
          .map((c) => c.replace(/\s+/g, ' ').toUpperCase());
        const schema = ctx?.schema ?? 'public';
        const shape = schema === 'public'
          ? detail.get(name) : awayDetail.get(`${schema}.${name}`);
        if (!shape) continue;
        const own = schema === 'public'
          ? owner.get(name) : away.get(`${schema}.${name}`);
        if (ctx && own != null && own !== `${ctx.schema}.${ctx.table}`) {
          continue;
        }
        if (clauses.includes('NOT DEFERRABLE')) shape.deferrable = false;
        else if (clauses.includes('DEFERRABLE')
            || clauses.includes('INITIALLY DEFERRED')) {
          shape.deferrable = true;
        }
      } else if (kind === 'add-constraint' || kind === 'create-table-constraint') {
        // 55H: UNIQUE USING INDEX is handled by its own event;
        // the generic registration would overwrite the adopted
        // shape with unknown columns.
        if (kind === 'add-constraint'
            && /^\s+USING\s+INDEX\b/i
              .test(clean.slice(at + m[0].length))) continue;
        // 49H: create-table-constraint captures TEMP at group 1,
        // shifting table/name groups by one.
        const isTemp = kind === 'create-table-constraint' && Boolean(m[1]);
        const tbl = qualParts(m, isTemp || kind === 'create-table-constraint' ? 2 : 1);
        const name = identAt(m, kind === 'create-table-constraint' ? 6 : 5);
        const colsText = m[kind === 'create-table-constraint' ? 8 : 7];
        // 54H: no column list inside CREATE TABLE = inline column
        // constraint; its column is the element's first identifier
        // (unknown before, so wrong-column inline uniques passed).
        const inlineCol = colsText == null
          && kind === 'create-table-constraint'
          ? inlineConstraintColumn(m[0]) : null;
        const shape = {
          unique: true,
          kind: 'unique',
          ...(inlineCol != null
            ? {
                columns: [inlineCol],
                ordering: [{ sort: 'asc', nulls: 'last' }],
                opclasses: [null],
                collations: [null],
              }
            : parseKeyShape(colsText)),
          partial: false,
          method: 'btree',
          // 52H: NULLS NOT DISTINCT is inside the match. 54H:
          // DEFERRABLE may follow index_parameters, not only the
          // column list (INCLUDE/WITH/USING INDEX/TABLESPACE).
          nullsNotDistinct: /\bNULLS\s+NOT\s+DISTINCT\b/i.test(m[0]),
          deferrable: deferrableAfter(clean.slice(at + m[0].length)),
        };
        // 52H: CREATE TABLE IF NOT EXISTS re-declaring a live
        // constraint name is a no-op for that constraint.
        // 56H: and when the TABLE name itself is squatted (existing
        // table/view/sequence/index), the whole statement is a
        // no-op -- the inline constraint never exists. This event
        // replays before the statement's own create-relation event,
        // so a first creation is not squatted by itself.
        if (kind === 'create-table-constraint'
            && /\bIF NOT EXISTS\b/i.test(m[0])
            && (live.has(name)
              || relations.has(
                `${isTemp ? 'pg_temp' : (tbl.schema ?? 'public')}.${tbl.name}`)
              || ((tbl.schema ?? 'public') === 'public' && !isTemp
                ? live.has(tbl.name)
                : away.has(`${tbl.schema ?? 'pg_temp'}.${tbl.name}`)))) {
          continue;
        }
        if (isTemp) {
          away.set(`pg_temp.${name}`, `pg_temp.${tbl.name}`);
          awayDetail.set(`pg_temp.${name}`, shape);
          continue;
        }
        if ((tbl.schema ?? 'public') !== 'public') {
          away.set(`${tbl.schema}.${name}`, `${tbl.schema}.${tbl.name}`);
          awayDetail.set(`${tbl.schema}.${name}`, shape);
          continue;
        }
        live.add(name); dropped.delete(name);
        detail.set(name, shape);
        owner.set(name, `public.${tbl.name}`);
      } else if (kind === 'add-constraint-bare') {
        // 55H: see add-constraint -- USING INDEX has its own event.
        if (/^\s+USING\s+INDEX\b/i
            .test(clean.slice(at + m[0].length))) continue;
        const ctx = alterContext(at);
        const name = identAt(m, 1);
        const shape = {
          unique: true, kind: 'unique', ...parseKeyShape(m[3]), partial: false,
          method: 'btree',
          nullsNotDistinct: /\bNULLS\s+NOT\s+DISTINCT\b/i.test(m[0]),
          deferrable: deferrableAfter(clean.slice(at + m[0].length)),
        };
        if (ctx && ctx.schema !== 'public') {
          away.set(`${ctx.schema}.${name}`, `${ctx.schema}.${ctx.table}`);
          awayDetail.set(`${ctx.schema}.${name}`, shape);
          continue;
        }
        live.add(name); dropped.delete(name);
        detail.set(name, shape);
        if (ctx) owner.set(name, `public.${ctx.table}`);
      } else if (kind === 'drop') {
        const ctx = alterContext(at);
        const name = identAt(m, 1);
        if (ctx && ctx.schema !== 'public') {
          away.delete(`${ctx.schema}.${name}`);
          awayDetail.delete(`${ctx.schema}.${name}`);
          continue;
        }
        live.delete(name);
        detail.delete(name);
        owner.delete(name);
        dropped.add(name);
      } else if (kind === 'rename-index') {
        const from = qualParts(m, 1);
        const to = identAt(m, 5);
        if ((from.schema ?? 'public') !== 'public') {
          const key = `${from.schema}.${from.name}`;
          if (away.has(key)) {
            away.set(`${from.schema}.${to}`, away.get(key));
            away.delete(key);
            if (awayDetail.has(key)) {
              awayDetail.set(`${from.schema}.${to}`, awayDetail.get(key));
              awayDetail.delete(key);
            }
          }
          continue;
        }
        if (live.delete(from.name)) {
          live.add(to);
          if (detail.has(from.name)) {
            detail.set(to, detail.get(from.name)); detail.delete(from.name);
          }
          if (owner.has(from.name)) {
            owner.set(to, owner.get(from.name)); owner.delete(from.name);
          }
        }
        dropped.delete(to);
      } else if (kind === 'rename-constraint') {
        const tbl = qualParts(m, 1);
        const from = identAt(m, 5); const to = identAt(m, 7);
        if ((tbl.schema ?? 'public') !== 'public') {
          const key = `${tbl.schema}.${from}`;
          if (away.has(key)) {
            away.set(`${tbl.schema}.${to}`, away.get(key));
            away.delete(key);
            if (awayDetail.has(key)) {
              awayDetail.set(`${tbl.schema}.${to}`, awayDetail.get(key));
              awayDetail.delete(key);
            }
          }
          continue;
        }
        if (live.delete(from)) {
          live.add(to);
          if (detail.has(from)) {
            detail.set(to, detail.get(from)); detail.delete(from);
          }
          if (owner.has(from)) { owner.set(to, owner.get(from)); owner.delete(from); }
        }
        dropped.delete(to);
      } else if (kind === 'rename-table') {
        const tbl = qualParts(m, 1);
        const schema = tbl.schema ?? 'public';
        const to = identAt(m, 5);
        for (const [idx, table] of owner) {
          if (table === `${schema}.${tbl.name}`) owner.set(idx, `${schema}.${to}`);
        }
        for (const [key, table] of away) {
          if (table === `${schema}.${tbl.name}`) away.set(key, `${schema}.${to}`);
        }
        if (relations.delete(`${schema}.${tbl.name}`)) {
          relations.add(`${schema}.${to}`);
        }
        // 57H: auto sequence names do not follow a table rename;
        // only their owner pointer moves.
        for (const seq of seqOwner.values()) {
          if (seq.table === `${schema}.${tbl.name}`) seq.table = `${schema}.${to}`;
        }
        // 63H: proven columns follow the table rename.
        const colSchema = !tbl.schema
            && tableColumns.has(`pg_temp.${tbl.name}`)
          ? 'pg_temp' : schema;
        moveColumns(`${colSchema}.${tbl.name}`, `${colSchema}.${to}`);
      } else if (kind === 'rename-column') {
        // 54H: key columns follow the rename for every index/
        // constraint owned by the table (live and away). Unknown
        // columns stay unknown; unknown-owner objects cannot be
        // attributed and are left (documented residual, as 50H).
        const tbl = qualParts(m, 1);
        const target = `${tbl.schema ?? 'public'}.${tbl.name}`;
        const from = identAt(m, 5);
        const to = identAt(m, 7);
        const renameCols = (shape) => {
          if (shape?.columns != null) {
            shape.columns = shape.columns.map((c) => (c === from ? to : c));
          }
        };
        for (const [idx, table] of owner) {
          if (table === target) renameCols(detail.get(idx));
        }
        for (const [key, table] of away) {
          if (table === target) renameCols(awayDetail.get(key));
        }
        for (const seq of seqOwner.values()) {
          if (seq.table === target && seq.column === from) seq.column = to;
        }
        // 63H: proven column follows the rename (TEMP shadows).
        const colTarget = !tbl.schema
            && relations.has(`pg_temp.${tbl.name}`)
          ? `pg_temp.${tbl.name}` : target;
        const colSet = tableColumns.get(colTarget);
        if (colSet?.has(from)) { colSet.delete(from); colSet.add(to); }
      } else if (kind === 'add-column-constraint') {
        // 54H: column unique constraint via ADD COLUMN. Require the
        // enclosing ALTER TABLE context (fail-closed: no context,
        // no registration -- missing stays visible).
        const ctx = alterContext(at);
        if (!ctx) continue;
        const column = identAt(m, 1);
        // 63H: IF NOT EXISTS on a proven-existing column no-ops.
        // Effective schema: an unqualified TEMP table shadows
        // public (same rule as 60H/62H). This handler only checks;
        // add-column-auto (same offset, later scan) owns adding
        // the column to the proven set, so a legit new column is
        // not suppressed by its sibling event.
        const effSchema = !ctx.qualified
            && relations.has(`pg_temp.${ctx.table}`)
          ? 'pg_temp' : ctx.schema;
        if (/ADD\s+(?:COLUMN\s+)?IF NOT EXISTS/i.test(m[0])
            && tableColumns.get(`${effSchema}.${ctx.table}`)?.has(column)) {
          continue;
        }
        const name = identAt(m, 3);
        const shape = {
          unique: true,
          kind: 'unique',
          columns: [column],
          ordering: [{ sort: 'asc', nulls: 'last' }],
          opclasses: [null],
          collations: [null],
          partial: false,
          method: 'btree',
          nullsNotDistinct: /\bNULLS\s+NOT\s+DISTINCT\b/i.test(m[0]),
          deferrable: deferrableAfter(clean.slice(at + m[0].length)),
        };
        if (ctx.schema !== 'public') {
          away.set(`${ctx.schema}.${name}`, `${ctx.schema}.${ctx.table}`);
          awayDetail.set(`${ctx.schema}.${name}`, shape);
          continue;
        }
        live.add(name); dropped.delete(name);
        detail.set(name, shape);
        owner.set(name, `public.${ctx.table}`);
      } else if (kind === 'create-table-auto') {
        // 57H: parse the CREATE TABLE body for auto-named
        // sequences and unnamed/named-PK constraint indexes.
        const isTemp = Boolean(m[1]);
        const tbl = qualParts(m, 3);
        const schema = isTemp && !tbl.schema ? 'pg_temp' : (tbl.schema ?? 'public');
        // Squatted IF NOT EXISTS: whole statement no-ops (56H), so
        // its auto objects never exist either.
        if (m[2] && nameTaken(schema, tbl.name)) continue;
        const body = balancedArgs(clean, at + m[0].length - 1);
        const stmt = [];
        // 63H: proven columns of this CREATE TABLE (installed
        // below only when the name was not already taken -- a
        // squatted plain CREATE TABLE errors in PostgreSQL and
        // must not replace the existing table's column set).
        const provenCols = new Set();
        const nameWasTaken = nameTaken(schema, tbl.name);
        for (const element of splitTopLevel(body)) {
          const tableConstraint = element.match(new RegExp(
            String.raw`^(?:CONSTRAINT\s+${IDENT}\s+)?(UNIQUE|PRIMARY\s+KEY)\b`, 'i'));
          if (tableConstraint) {
            const colsText = element.slice(tableConstraint[0].length)
              .match(/^\s*(?:NULLS\s+(?:NOT\s+)?DISTINCT\s*)?\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i)?.[1];
            if (colsText == null) continue;
            registerConstraint(schema, tbl.name, {
              kind: /^UNIQUE$/i.test(tableConstraint[3]) ? 'unique' : 'pk',
              name: identAt(tableConstraint, 1),
              tail: element.slice(tableConstraint[0].length),
            }, parseKeyShape(colsText).columns
              ?? splitTopLevel(colsText).map((c) => c.trim()), stmt);
            continue;
          }
          const exclusion = element.match(new RegExp(
            String.raw`^(?:CONSTRAINT\s+${IDENT}\s+)?EXCLUDE\b`, 'i'));
          if (exclusion) {
            registerExclusion(schema, tbl.name, identAt(exclusion, 1),
              element.slice(exclusion[0].length), stmt);
            continue;
          }
          const like = element.match(new RegExp(
            String.raw`^LIKE\s+${QUAL_IDENT}([\s\S]*)$`, 'i'));
          if (like) {
            // 59H: LIKE INCLUDING INDEXES/ALL copies every live
            // source index/constraint under a new auto name on
            // this table (suffix by kind: index _idx, unique
            // _key, PK _pkey, exclusion _excl, expression element
            // expr -- measured); INCLUDING IDENTITY/ALL copies
            // the identity sequence (serial copies none, measured).
            // Last INCLUDING/EXCLUDING option wins (measured).
            // Unknown-column / unknown-owner source indexes cannot
            // be named/attributed and stay residual.
            let copyIndexes = false;
            let copyIdentity = false;
            for (const opt of like[5].matchAll(
              /\b(INCLUDING|EXCLUDING)\s+(ALL|INDEXES|IDENTITY)\b/gi)) {
              const on = /^INCLUDING$/i.test(opt[1]);
              if (/^ALL$/i.test(opt[2])) {
                copyIndexes = on; copyIdentity = on;
              } else if (/^INDEXES$/i.test(opt[2])) copyIndexes = on;
              else copyIdentity = on;
            }
            const srcParts = qualParts(like, 1);
            const srcSchema = srcParts.schema ?? 'public';
            const srcTable = `${srcSchema}.${srcParts.name}`;
            // 63H: LIKE always copies column definitions (the
            // INCLUDING options govern defaults/indexes/etc), so
            // proven source columns are proven on the copy too.
            const srcCols = tableColumns.get(srcTable)
              ?? (!srcParts.schema
                ? tableColumns.get(`pg_temp.${srcParts.name}`) : undefined);
            if (srcCols) for (const c of srcCols) provenCols.add(c);
            if (copyIndexes) {
              const sources = srcSchema === 'public'
                ? [...owner].filter(([, t]) => t === srcTable)
                  .map(([n]) => detail.get(n))
                : [...away].filter(([, t]) => t === srcTable)
                  .map(([k]) => awayDetail.get(k));
              for (const shape of sources) {
                if (!shape || shape.columns == null) continue;
                const parts = shape.columns
                  .map((c) => (c === '<expr>' ? 'expr' : c));
                const base = shape.kind === 'pk'
                  ? `${tbl.name}_pkey`
                  : `${tbl.name}_${parts.join('_')}_${
                    shape.kind === 'unique' ? 'key'
                      : shape.kind === 'exclude' ? 'excl' : 'idx'}`;
                registerIndex(schema, autoName(schema, base), tbl.name, {
                  ...shape,
                  columns: [...shape.columns],
                  ordering: shape.ordering?.map((o) => ({ ...o })) ?? null,
                  opclasses: shape.opclasses ? [...shape.opclasses] : null,
                  collations: shape.collations ? [...shape.collations] : null,
                });
              }
            }
            if (copyIdentity) {
              for (const seq of [...seqOwner.values()]) {
                if (seq.table === srcTable && seq.identity) {
                  registerSequence(schema, tbl.name, seq.column, true);
                }
              }
            }
            continue;
          }
          if (/^(?:CONSTRAINT|CHECK|FOREIGN\s+KEY)\b/i.test(element)) {
            continue;
          }
          const colMatch = element.match(new RegExp(String.raw`^${IDENT}`));
          if (colMatch) {
            provenCols.add(identAt(colMatch, 1));
            columnAuto(schema, tbl.name, identAt(colMatch, 1), element, stmt);
          }
        }
        if (!nameWasTaken) {
          tableColumns.set(`${schema}.${tbl.name}`, provenCols);
        }
      } else if (kind === 'add-column-auto') {
        // 57H: ADD COLUMN serial/identity sequence and unnamed or
        // named-PK unique/PK constraint. 63H: ADD COLUMN
        // IF NOT EXISTS on a proven-existing column no-ops in
        // PostgreSQL and registers nothing; a legit new column
        // registers and becomes proven (so a duplicate
        // IF NOT EXISTS action later in the same statement, or a
        // later migration, no-ops exactly like PostgreSQL).
        const ctx = alterContext(at);
        if (!ctx) continue;
        const column = identAt(m, 1);
        const effSchema = !ctx.qualified
            && relations.has(`pg_temp.${ctx.table}`)
          ? 'pg_temp' : ctx.schema;
        if (/ADD\s+(?:COLUMN\s+)?IF NOT EXISTS/i.test(m[0])
            && tableColumns.get(`${effSchema}.${ctx.table}`)?.has(column)) {
          continue;
        }
        let depth = 0;
        let end = at + m[0].length;
        while (end < clean.length) {
          const ch = clean[end];
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
          else if (depth === 0 && (ch === ',' || ch === ';')) break;
          end += 1;
        }
        columnAuto(ctx.schema, ctx.table, column,
          `${column} ${clean.slice(at + m[0].length, end)}`, null);
        const colKey = `${effSchema}.${ctx.table}`;
        if (!tableColumns.has(colKey)) tableColumns.set(colKey, new Set());
        tableColumns.get(colKey).add(column);
      } else if (kind === 'add-constraint-auto') {
        // 57H: ADD UNIQUE / ADD PRIMARY KEY unnamed (auto name) and
        // ADD CONSTRAINT x PRIMARY KEY (named PK index). Named
        // UNIQUE and USING INDEX forms are pre-57H events.
        const ctx = alterContext(at);
        if (!ctx) continue;
        const tail = clean.slice(at + m[0].length);
        if (/^EXCLUDE$/i.test(m[3])) {
          registerExclusion(ctx.schema, ctx.table, identAt(m, 1), tail, null);
          continue;
        }
        if (/^\s+USING\s+INDEX\b/i.test(tail)) continue;
        const colsMatch = tail.match(
          /^\s*(?:NULLS\s+(?:NOT\s+)?DISTINCT\s*)?\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i);
        if (!colsMatch) continue;
        registerConstraint(ctx.schema, ctx.table, {
          kind: /^UNIQUE$/i.test(m[3]) ? 'unique' : 'pk',
          name: identAt(m, 1),
          tail,
        }, parseKeyShape(colsMatch[1]).columns
          ?? splitTopLevel(colsMatch[1]).map((c) => c.trim()), null);
      } else if (kind === 'drop-column') {
        // 57H: plain DROP COLUMN drops indexes/constraints and the
        // owned sequence on that column (measured, no CASCADE
        // needed); CASCADE form removes every owned index (49H).
        const ctx = alterContext(at);
        if (!ctx) continue;
        const column = identAt(m, 1);
        const target = `${ctx.schema}.${ctx.table}`;
        for (const [idx, table] of [...owner]) {
          if (table === target
              && detail.get(idx)?.columns?.includes(column)) {
            live.delete(idx); owner.delete(idx); dropped.add(idx);
            detail.delete(idx);
          }
        }
        for (const [key, table] of [...away]) {
          if (table === target
              && awayDetail.get(key)?.columns?.includes(column)) {
            away.delete(key); awayDetail.delete(key);
          }
        }
        for (const [key, seq] of [...seqOwner]) {
          if (seq.table === target && seq.column === column) {
            relations.delete(key); seqOwner.delete(key);
          }
        }
        // 63H: dropped column is no longer proven-existing, so a
        // later ADD COLUMN IF NOT EXISTS re-creates it for real.
        const colSchema = !ctx.qualified
            && relations.has(`pg_temp.${ctx.table}`)
          ? 'pg_temp' : ctx.schema;
        tableColumns.get(`${colSchema}.${ctx.table}`)?.delete(column);
      } else if (kind === 'add-identity' || kind === 'drop-identity') {
        // 62H: identity sequence via ALTER COLUMN. An unqualified
        // table that exists only as TEMP lives in pg_temp, so its
        // sequence does too (measured; same rule as 60H indexes).
        const ctx = alterContext(at);
        if (!ctx) continue;
        const column = identAt(m, 1);
        const schema = !ctx.qualified
            && relations.has(`pg_temp.${ctx.table}`)
          ? 'pg_temp' : ctx.schema;
        if (kind === 'add-identity') {
          registerSequence(schema, ctx.table, column, true);
        } else {
          // DROP IDENTITY drops only the identity sequence; a
          // serial sequence on the same column stays (measured:
          // DROP IDENTITY IF EXISTS there is a no-op).
          for (const [key, seq] of [...seqOwner]) {
            if (seq.table === `${schema}.${ctx.table}`
                && seq.column === column && seq.identity) {
              relations.delete(key); seqOwner.delete(key);
            }
          }
        }
      } else if (kind === 'create-relation') {
        // 56H: group 1 is the TEMP/MATERIALIZED/FOREIGN marker
        // (present in every create-relation regex), so the
        // qualified name always starts at group 2.
        const isTemp = /^temp/i.test(m[1] ?? '');
        const rel = qualParts(m, 2);
        if (rel.name) {
          relations.add(
            `${isTemp && !rel.schema ? 'pg_temp' : (rel.schema ?? 'public')}.${rel.name}`);
        }
      } else if (kind === 'drop-relation') {
        const list = m[0].replace(
          /^DROP\s+(?:VIEW|SEQUENCE|FOREIGN\s+TABLE|TYPE)\s+(?:IF EXISTS\s+)?/i, '');
        for (const mm of list.matchAll(new RegExp(QUAL_IDENT, 'g'))) {
          const { schema, name } = qualParts(mm, 1);
          if (!name || name === 'cascade' || name === 'restrict') continue;
          relations.delete(`${schema ?? 'public'}.${name}`);
          seqOwner.delete(`${schema ?? 'public'}.${name}`);
          // 63H: proven columns die with the relation (TEMP
          // shadows public for an unqualified drop).
          if (schema) tableColumns.delete(`${schema}.${name}`);
          else if (tableColumns.has(`pg_temp.${name}`)) {
            tableColumns.delete(`pg_temp.${name}`);
          } else tableColumns.delete(`public.${name}`);
        }
      } else if (kind === 'rename-relation') {
        const from = qualParts(m, 1);
        const to = identAt(m, 5);
        const schema = from.schema ?? 'public';
        if (relations.delete(`${schema}.${from.name}`)) {
          relations.add(`${schema}.${to}`);
        }
        // Materialized-view indexes follow their owner rename.
        for (const [idx, table] of owner) {
          if (table === `${schema}.${from.name}`) {
            owner.set(idx, `${schema}.${to}`);
          }
        }
        for (const [key, table] of away) {
          if (table === `${schema}.${from.name}`) {
            away.set(key, `${schema}.${to}`);
          }
        }
        if (seqOwner.has(`${schema}.${from.name}`)) {
          seqOwner.set(`${schema}.${to}`,
            { ...seqOwner.get(`${schema}.${from.name}`), name: to });
          seqOwner.delete(`${schema}.${from.name}`);
        }
        moveColumns(`${schema}.${from.name}`, `${schema}.${to}`); // 63H
      } else if (kind === 'relation-set-schema') {
        const from = qualParts(m, 1);
        const fromSchema = from.schema ?? 'public';
        const toSchema = identAt(m, 5);
        if (relations.delete(`${fromSchema}.${from.name}`)) {
          relations.add(`${toSchema}.${from.name}`);
        }
        if (seqOwner.has(`${fromSchema}.${from.name}`)) {
          seqOwner.set(`${toSchema}.${from.name}`,
            seqOwner.get(`${fromSchema}.${from.name}`));
          seqOwner.delete(`${fromSchema}.${from.name}`);
        }
        moveColumns(`${fromSchema}.${from.name}`,
          `${toSchema}.${from.name}`); // 63H
      } else if (kind === 'drop-table' || kind === 'drop-matview') {
        const list = m[0].replace(
          /^DROP (?:TABLE|MATERIALIZED VIEW)\s+(?:IF EXISTS\s+)?/i, '');
        const tables = [...list.matchAll(new RegExp(QUAL_IDENT, 'g'))]
          .map((mm) => qualParts(mm, 1))
          .filter(({ name }) => name && name !== 'cascade' && name !== 'restrict')
          .map(({ schema, name }) => `${schema ?? 'public'}.${name}`);
        // 63H: proven columns die with the table; an unqualified
        // drop hits the TEMP table first when one shadows public.
        for (const mm of list.matchAll(new RegExp(QUAL_IDENT, 'g'))) {
          const { schema, name } = qualParts(mm, 1);
          if (!name || name === 'cascade' || name === 'restrict') continue;
          if (schema) tableColumns.delete(`${schema}.${name}`);
          else if (relations.has(`pg_temp.${name}`)) {
            tableColumns.delete(`pg_temp.${name}`);
          } else tableColumns.delete(`public.${name}`);
        }
        for (const [idx, table] of [...owner]) {
          if (tables.includes(table)) {
            live.delete(idx);
            detail.delete(idx);
            owner.delete(idx);
            dropped.add(idx);
          }
        }
        for (const [key, table] of [...away]) {
          if (tables.includes(table)) {
            away.delete(key); awayDetail.delete(key);
          }
        }
        for (const table of tables) relations.delete(table);
        // 57H: owned auto sequences drop with their table.
        for (const [key, seq] of [...seqOwner]) {
          if (tables.includes(seq.table)) {
            relations.delete(key); seqOwner.delete(key);
          }
        }
      } else if (kind === 'index-set-schema') {
        const from = qualParts(m, 1);
        const fromSchema = from.schema ?? 'public';
        const toSchema = identAt(m, 5);
        if (fromSchema === toSchema) continue;
        if (fromSchema === 'public') {
          if (live.delete(from.name)) {
            away.set(`${toSchema}.${from.name}`, owner.get(from.name) ?? null);
            if (detail.has(from.name)) {
              awayDetail.set(`${toSchema}.${from.name}`, detail.get(from.name));
              detail.delete(from.name);
            }
            owner.delete(from.name);
            dropped.add(from.name);
          }
        } else {
          const key = `${fromSchema}.${from.name}`;
          const own = away.get(key);
          away.delete(key);
          const shape = awayDetail.get(key);
          awayDetail.delete(key);
          if (toSchema === 'public') {
            live.add(from.name); dropped.delete(from.name);
            if (shape) detail.set(from.name, shape);
            if (own) owner.set(from.name, own);
          } else {
            away.set(`${toSchema}.${from.name}`, own ?? null);
            if (shape) awayDetail.set(`${toSchema}.${from.name}`, shape);
          }
        }
      } else if (kind === 'table-set-schema') {
        const tbl = qualParts(m, 1);
        const fromSchema = tbl.schema ?? 'public';
        const toSchema = identAt(m, 5);
        if (fromSchema === toSchema) continue;
        const fromOwner = `${fromSchema}.${tbl.name}`;
        const toOwner = `${toSchema}.${tbl.name}`;
        if (relations.delete(fromOwner)) relations.add(toOwner);
        moveColumns(fromOwner, toOwner); // 63H
        // 57H: owned auto sequences move with their table.
        for (const [key, seq] of [...seqOwner]) {
          if (seq.table !== fromOwner) continue;
          relations.delete(key); relations.add(`${toSchema}.${seq.name}`);
          seqOwner.delete(key);
          seqOwner.set(`${toSchema}.${seq.name}`, { ...seq, table: toOwner });
        }
        if (fromSchema === 'public') {
          for (const [idx, table] of [...owner]) {
            if (table !== fromOwner) continue;
            live.delete(idx); owner.delete(idx); dropped.add(idx);
            away.set(`${toSchema}.${idx}`, toOwner);
            if (detail.has(idx)) {
              awayDetail.set(`${toSchema}.${idx}`, detail.get(idx));
              detail.delete(idx);
            }
          }
        } else if (toSchema === 'public') {
          for (const [key, table] of [...away]) {
            if (table !== fromOwner) continue;
            const idx = key.slice(fromSchema.length + 1);
            away.delete(key);
            live.add(idx); dropped.delete(idx); owner.set(idx, toOwner);
            if (awayDetail.has(key)) {
              detail.set(idx, awayDetail.get(key)); awayDetail.delete(key);
            }
          }
        } else {
          for (const [key, table] of [...away]) {
            if (table !== fromOwner) continue;
            const idx = key.slice(fromSchema.length + 1);
            away.delete(key);
            away.set(`${toSchema}.${idx}`, toOwner);
            if (awayDetail.has(key)) {
              awayDetail.set(`${toSchema}.${idx}`, awayDetail.get(key));
              awayDetail.delete(key);
            }
          }
        }
      } else if (kind === 'rename-schema') {
        // 49H: renaming a schema moves every tracked object in it.
        const from = identAt(m, 1);
        const to = identAt(m, 3);
        if (from === to) continue;
        for (const key of [...relations]) {
          if (key.startsWith(`${from}.`)) {
            relations.delete(key);
            relations.add(`${to}.${key.slice(from.length + 1)}`);
          }
        }
        for (const [key, cols] of [...tableColumns]) { // 63H
          if (!key.startsWith(`${from}.`)) continue;
          tableColumns.delete(key);
          tableColumns.set(`${to}.${key.slice(from.length + 1)}`, cols);
        }
        for (const [key, seq] of [...seqOwner]) {
          if (!key.startsWith(`${from}.`)) continue;
          seqOwner.delete(key);
          seqOwner.set(`${to}.${seq.name}`, {
            ...seq,
            table: seq.table.startsWith(`${from}.`)
              ? `${to}.${seq.table.slice(from.length + 1)}` : seq.table,
          });
        }
        if (from === 'public') {
          for (const idx of [...live]) {
            live.delete(idx); dropped.add(idx);
            const own = owner.get(idx) ?? null;
            owner.delete(idx);
            away.set(`${to}.${idx}`,
              own ? `${to}.${own.slice('public.'.length)}` : null);
            if (detail.has(idx)) {
              awayDetail.set(`${to}.${idx}`, detail.get(idx));
              detail.delete(idx);
            }
          }
        } else if (to === 'public') {
          for (const [key, table] of [...away]) {
            if (!key.startsWith(`${from}.`)) continue;
            const idx = key.slice(from.length + 1);
            away.delete(key);
            live.add(idx); dropped.delete(idx);
            if (awayDetail.has(key)) {
              detail.set(idx, awayDetail.get(key)); awayDetail.delete(key);
            }
            if (table) {
              owner.set(idx, table.startsWith(`${from}.`)
                ? `public.${table.slice(from.length + 1)}` : table);
            }
          }
        } else {
          for (const [key, table] of [...away]) {
            if (!key.startsWith(`${from}.`)) continue;
            const idx = key.slice(from.length + 1);
            away.delete(key);
            away.set(`${to}.${idx}`, table?.startsWith(`${from}.`)
              ? `${to}.${table.slice(from.length + 1)}` : table);
            if (awayDetail.has(key)) {
              awayDetail.set(`${to}.${idx}`, awayDetail.get(key));
              awayDetail.delete(key);
            }
          }
        }
      } else if (kind === 'drop-column-cascade') {
        // 63H: the dropped column itself is no longer proven
        // (sibling columns stay proven; drop-column also fires).
        const cascadeCtx = alterContext(at);
        if (cascadeCtx) {
          const cascadeCol = identAt(m, 1);
          const cascadeSchema = !cascadeCtx.qualified
              && relations.has(`pg_temp.${cascadeCtx.table}`)
            ? 'pg_temp' : cascadeCtx.schema;
          tableColumns.get(`${cascadeSchema}.${cascadeCtx.table}`)
            ?.delete(cascadeCol);
        }
        // 49H: CASCADE drops indexes dependent on the column. Index
        // columns are not tracked here, so every index owned by the
        // table is removed -- fail-closed (false-missing is visible,
        // a dropped index counting as present is not). Plain DROP
        // COLUMN removes only known-column dependents (57H).
        const ctx = alterContext(at);
        if (!ctx) continue;
        const target = `${ctx.schema}.${ctx.table}`;
        if (ctx.schema === 'public') {
          for (const [idx, table] of [...owner]) {
            if (table !== target) continue;
            live.delete(idx); owner.delete(idx); dropped.add(idx);
            detail.delete(idx);
          }
        }
        for (const [key, table] of [...away]) {
          if (table === target) {
            away.delete(key); awayDetail.delete(key);
          }
        }
        for (const [key, seq] of [...seqOwner]) {
          if (seq.table === target) {
            relations.delete(key); seqOwner.delete(key);
          }
        }
      } else if (kind === 'drop-owned-by') {
        // 49H: DROP OWNED BY drops every object the role owns; the
        // owner of each tracked index is unknown here, so clear
        // fail-closed rather than keep counting dropped indexes.
        for (const idx of live) dropped.add(idx);
        live.clear(); owner.clear(); away.clear();
        detail.clear(); awayDetail.clear(); relations.clear();
        seqOwner.clear(); tableColumns.clear(); // 63H
      } else if (kind === 'drop-schema') {
        // 48H: DROP SCHEMA public CASCADE removed every live index
        // invisibly -- declared indexes stayed "created" forever.
        const list = m[0].replace(/^DROP SCHEMA\s+(?:IF EXISTS\s+)?/i, '');
        for (const mm of list.matchAll(new RegExp(QUAL_IDENT, 'g'))) {
          const { name } = qualParts(mm, 1);
          if (!name || name === 'cascade' || name === 'restrict') continue;
          if (name === 'public') {
            for (const idx of live) dropped.add(idx);
            live.clear(); owner.clear(); detail.clear();
          }
          for (const key of [...away.keys()]) {
            if (key.startsWith(`${name}.`)) {
              away.delete(key); awayDetail.delete(key);
            }
          }
          for (const key of [...relations]) {
            if (key.startsWith(`${name}.`)) relations.delete(key);
          }
          for (const key of [...seqOwner.keys()]) {
            if (key.startsWith(`${name}.`)) seqOwner.delete(key);
          }
          for (const key of [...tableColumns.keys()]) { // 63H
            if (key.startsWith(`${name}.`)) tableColumns.delete(key);
          }
        }
      }
    }
  }
  // 50H: expose the owner map (live name -> `schema.table`, absent =
  // owner unknown) so indexDrift can compare it with the declared
  // table instead of trusting the name alone.
  return { created: live, dropped, owners: owner, details: detail };
}

export function indexDrift(schemaText, sqlTexts) {
  const declared = parsePrismaIndexes(schemaText);
  const { created, dropped, owners, details } = parseMigrationIndexes(sqlTexts);
  // 50H: name-only presence false-passed a declared index created on
  // the WRONG table -- index names are schema-unique, so the wrong-
  // table index also blocks creating the right one under that name,
  // yet the gate reported the declared index present. A known owner
  // other than `public.<declared table>` is missing (liveOwner named
  // so the report shows where the name actually lives). Unknown
  // owner (bare ADD CONSTRAINT fragment with no ALTER TABLE context;
  // in a real migration file the context is always present) stays
  // present -- it cannot be proven wrong from the fragment.
  // 51H: shape too -- key columns in order, uniqueness kind and
  // partiality. A declared @@index created UNIQUE/partial/on other
  // columns (or a declared @@unique created non-unique) is not the
  // declared index; name+owner alone passed all of those. Unknown
  // columns (unparseable element/USING INDEX) stay present,
  // documented residual for Gate A verify, like unknown owner.
  const shapeMismatch = (d) => {
    const live = details.get(d.name);
    if (!live) return false;
    if (live.partial) return true;
    if (live.unique != null && live.unique !== (d.kind !== 'index')) return true;
    if (live.columns != null
        && JSON.stringify(live.columns) !== JSON.stringify(d.columns)) {
      return true;
    }
    // 52H semantics: method, nulls-distinctness, deferrability and
    // (plain indexes only -- ordering does not change uniqueness)
    // per-key sort/nulls ordering must match the declaration.
    if (live.method != null && d.method != null && live.method !== d.method) {
      return true;
    }
    if (live.nullsNotDistinct || live.deferrable) return true;
    // 53H: per-key opclass must equal the declared ops: (absent =
    // default opclass both sides), and Prisma declares no
    // collation, so any non-default live collation mismatches.
    if (live.opclasses != null && d.ops != null
        && JSON.stringify(live.opclasses) !== JSON.stringify(d.ops)) {
      return true;
    }
    if (live.collations != null && live.collations.some((c) => c != null)) {
      return true;
    }
    return d.kind === 'index' && live.ordering != null && d.ordering != null
      && JSON.stringify(live.ordering) !== JSON.stringify(d.ordering);
  };
  const missing = declared
    .filter((d) => {
      if (!created.has(d.name)) return true;
      const liveOwner = owners.get(d.name);
      if (liveOwner != null && liveOwner !== `public.${d.table}`) return true;
      return shapeMismatch(d);
    })
    .map((d) => (created.has(d.name)
      ? {
          ...d,
          liveOwner: owners.get(d.name),
          liveColumns: details.get(d.name)?.columns ?? null,
          liveUnique: details.get(d.name)?.unique ?? null,
          livePartial: details.get(d.name)?.partial ?? false,
          liveMethod: details.get(d.name)?.method ?? null,
          liveOrdering: details.get(d.name)?.ordering ?? null,
          liveOpclasses: details.get(d.name)?.opclasses ?? null,
          liveCollations: details.get(d.name)?.collations ?? null,
          liveNullsNotDistinct: details.get(d.name)?.nullsNotDistinct ?? false,
          liveDeferrable: details.get(d.name)?.deferrable ?? false,
        }
      : d));
  const declaredNames = new Set(declared.map((d) => d.name));
  const sqlOnly = [...created]
    .filter((n) => !declaredNames.has(n))
    .sort();
  return { declared, missing, sqlOnly, createdCount: created.size, dropped: [...dropped].sort() };
}

/** Strict YYYY-MM-DD expiry; null when unparseable (44H fail-closed). */
export function parseExpiry(expires) {
  if (typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return null;
  const d = new Date(`${expires}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== expires ? null : d;
}

/** Allowlist: [{app?, name, reason, owner, expires}] — expired fails. */
export function applyAllowlist(missing, allowlist, app, now = new Date()) {
  const failures = [];
  const suppressed = [];
  const remaining = [];
  const seenEntries = new Set();
  for (const entry of allowlist) {
    // 47H: an entry for an unknown app (typo) was skipped by every
    // app's stale check and never suppressed anything -- silent
    // forever; a duplicate entry hid behind the first one's use.
    const entryId = `${entry.app ?? '*'} ${entry.name}`;
    if (seenEntries.has(entryId)) {
      failures.push(`allowlist duplicate entry: ${entryId}`);
    }
    seenEntries.add(entryId);
    if (entry.app && !APPS.includes(entry.app)) {
      failures.push(`allowlist entry for unknown app: ${entry.app} ${entry.name}`);
    }
    if (!entry.name || !entry.reason || !entry.owner || !entry.expires) {
      failures.push(`allowlist entry missing name/reason/owner/expires: ${JSON.stringify(entry)}`);
    } else if (!parseExpiry(entry.expires)) {
      // 44H: expires='never' parsed to Invalid Date; every comparison
      // was false, so the entry neither failed nor (here) suppressed --
      // and in diffCatalog it suppressed forever. Fail closed loudly.
      failures.push(`allowlist expires unparseable (want YYYY-MM-DD): ${entry.app ?? '*'} ${entry.name} expires=${entry.expires}`);
    } else if (parseExpiry(entry.expires) < now) {
      failures.push(`allowlist expired ${entry.expires}: ${entry.app ?? '*'} ${entry.name}`);
    }
  }
  const valid = allowlist.filter(
    (e) => e.name && e.reason && e.owner && (!e.app || APPS.includes(e.app))
      && parseExpiry(e.expires) && parseExpiry(e.expires) >= now,
  );
  for (const item of missing) {
    const hit = valid.find(
      (e) => e.name === item.name && (!e.app || e.app === app),
    );
    (hit ? suppressed : remaining).push(item);
  }
  // 45H stale-entry fail-closed: a valid entry for this app that
  // suppresses nothing (drift fixed, or name typo'd) previously sat
  // silent until expiry -- and would silently suppress the diff if
  // it returned. Entries for other apps are not this call's to judge
  // (scanRoot passes the whole file per app).
  for (const entry of valid) {
    if (entry.app && entry.app !== app) continue;
    if (!suppressed.some((item) => item.name === entry.name)) {
      failures.push(
        `allowlist stale (suppresses nothing, remove it): ${entry.app ?? '*'} ${entry.name}`);
    }
  }
  return { remaining, suppressed, failures };
}

export function scanRoot(root, allowlist = [], now = new Date()) {
  const report = { apps: {}, failures: [] };
  for (const app of APPS) {
    const schemaPath = join(root, 'apps', app, 'prisma', 'schema.prisma');
    if (!existsSync(schemaPath)) {
      // 47H: a missing/moved Prisma schema was skipped silently --
      // index-drift passed vacuously for that app.
      report.failures.push(
        `index-drift ${app}: prisma schema missing at apps/${app}/prisma/schema.prisma`);
      continue;
    }
    const migDir = join(root, 'apps', app, 'prisma', 'migrations');
    // 48H: a migration folder without migration.sql was silently
    // skipped here (scratch-pg fixed in 47H, scanRoot had not), a
    // missing migrations dir read as empty history, and a model-less
    // (emptied/truncated) schema declared 0 indexes -- all vacuous
    // passes. Fail closed with the hole named.
    if (!existsSync(migDir)) {
      report.failures.push(
        `index-drift ${app}: prisma migrations dir missing at apps/${app}/prisma/migrations`);
    } else {
      for (const entry of readdirSync(migDir, { withFileTypes: true })) {
        if (entry.isDirectory()
            && !existsSync(join(migDir, entry.name, 'migration.sql'))) {
          report.failures.push(
            `index-drift ${app}: migration folder without migration.sql: ${entry.name}`);
        }
      }
    }
    const schemaText = readFileSync(schemaPath, 'utf8');
    if (!/^model\s+\w+\s*\{/m.test(stripPrismaComments(schemaText))) {
      report.failures.push(
        `index-drift ${app}: prisma schema declares no models (empty/truncated?)`);
    }
    const sqlTexts = existsSync(migDir)
      ? readdirSync(migDir)
          .sort()
          .filter((d) => existsSync(join(migDir, d, 'migration.sql')))
          .map((d) => readFileSync(join(migDir, d, 'migration.sql'), 'utf8'))
      : [];
    const drift = indexDrift(schemaText, sqlTexts);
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
    extversion || ' schema=' || (SELECT nspname FROM pg_namespace
                                  WHERE oid = extnamespace)
      -- 45H: extension owner change diffed equal before.
      || ' owner=' || pg_get_userbyid(extowner)
      || ' relocatable=' || extrelocatable::text
      -- 48H: extension config-table list diffed equal before.
      || ' config=' || coalesce((SELECT string_agg(c.relname, ','
           ORDER BY c.relname) FROM pg_class c
           WHERE c.oid = ANY (extconfig)), '') AS definition
    FROM pg_extension ORDER BY extname`,
  schemas: `SELECT 'schemas' AS section, nspname AS key,
    'owner=' || pg_get_userbyid(nspowner)
      || ' acl=' || coalesce(nspacl::text, '') AS definition
    FROM pg_namespace
    WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  tables: `SELECT 'tables' AS section, n.nspname || '.' || c.relname AS key,
    c.relkind::text || ' owner=' || pg_get_userbyid(c.relowner)
      || ' rls=' || c.relrowsecurity::text || ' force=' || c.relforcerowsecurity::text
      -- 44H: unlogged/temp persistence, storage params, replica identity,
      -- view definition and sequence parameters all diffed equal before
      -- (a changed view query or sequence increment was invisible).
      -- last_value deliberately excluded (volatile, not schema).
      || ' persistence=' || c.relpersistence::text
      || ' reloptions=' || coalesce(c.reloptions::text, '')
      || ' replident=' || c.relreplident::text
      || ' viewdef_md5=' || CASE WHEN c.relkind IN ('v', 'm')
           THEN md5(pg_get_viewdef(c.oid)) ELSE '' END
      || ' seq=' || coalesce((SELECT s.data_type || ',' || s.start_value
           || ',' || s.min_value || ',' || s.max_value || ','
           || s.increment_by || ',' || s.cycle || ',' || s.cache_size
           FROM pg_sequences s
           WHERE s.schemaname = n.nspname AND s.sequencename = c.relname), '')
      -- 45H: tablespace, partition attachment/bound and sequence
      -- OWNED BY all diffed equal before (ATTACH PARTITION invisible).
      || ' tablespace=' || coalesce(
           (SELECT spcname FROM pg_tablespace WHERE oid = c.reltablespace),
           'pg_default')
      || ' ispartition=' || c.relispartition::text
      || ' partbound=' || coalesce(pg_get_expr(c.relpartbound, c.oid), '')
      || ' seq_ownedby=' || coalesce((SELECT tn.nspname || '.' || tc.relname
           || '.' || a.attname
           FROM pg_depend d
           JOIN pg_class tc ON tc.oid = d.refobjid
           JOIN pg_namespace tn ON tn.oid = tc.relnamespace
           JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = d.refobjsubid
           WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass
             AND d.deptype IN ('a', 'i')), '')
      -- 46H: an unpopulated materialized view diffed equal to a
      -- populated one (reads error on the former).
      || ' ispopulated=' || c.relispopulated::text
      -- 47H: a typed table (CREATE TABLE OF type) diffed equal to a
      -- plain table of the same columns.
      || ' oftype=' || coalesce((SELECT tn.nspname || '.' || tt.typname
           FROM pg_type tt JOIN pg_namespace tn ON tn.oid = tt.typnamespace
           WHERE tt.oid = c.reloftype), '')
      -- 48H: partition KEY definition was invisible (a RANGE vs LIST
      -- partitioned parent with the same children diffed equal).
      || ' partkey=' || coalesce(pg_get_partkeydef(c.oid), '')
      || ' acl=' || coalesce(c.relacl::text, '') AS definition
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    ORDER BY 2`,
  columns: `SELECT 'columns' AS section,
    n.nspname || '.' || c.relname || '.' || a.attname AS key,
    a.attnum || ' ' || format_type(a.atttypid, a.atttypmod)
      || ' notnull=' || a.attnotnull::text
      || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
      || ' collation=' || coalesce(
           (SELECT collname FROM pg_collation WHERE oid = a.attcollation
              AND oid <> 100), 'default')
      -- 44H: storage/compression strategy diffed equal before.
      || ' storage=' || a.attstorage::text
      || ' compression=' || coalesce(nullif(a.attcompression::text, ''), 'default')
      -- 45H: statistics target / per-column options diffed equal.
      || ' stattarg=' || coalesce(a.attstattarget::text, '-1')
      || ' options=' || coalesce(a.attoptions::text, '')
      -- 48H: foreign-table column FDW options diffed equal before.
      || ' fdwoptions=' || coalesce(a.attfdwoptions::text, '')
      || ' acl=' || coalesce(a.attacl::text, '') AS definition
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0 AND NOT a.attisdropped
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  constraints: `SELECT 'constraints' AS section,
    n.nspname || '.' || t.relname || '.' || con.conname AS key,
    pg_get_constraintdef(con.oid) || ' validated=' || con.convalidated::text
      || ' deferrable=' || con.condeferrable::text
      || ' deferred=' || con.condeferred::text
      -- 45H: CHECK NO INHERIT + inheritance/partition-clone shape
      -- (pg_get_constraintdef omits all of these).
      || ' noinherit=' || con.connoinherit::text
      || ' local=' || con.conislocal::text
      || ' inhcount=' || con.coninhcount::text
      || ' parent=' || (con.conparentid <> 0)::text AS definition
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  indexes: `SELECT 'indexes' AS section,
    n.nspname || '.' || ic.relname AS key,
    pg_get_indexdef(i.indexrelid)
      || ' valid=' || i.indisvalid::text || ' ready=' || i.indisready::text
      -- 45H: CLUSTER ON choice, index tablespace/persistence and
      -- storage params diffed equal before (indexdef omits clustered).
      || ' clustered=' || i.indisclustered::text
      || ' tablespace=' || coalesce(
           (SELECT spcname FROM pg_tablespace WHERE oid = ic.reltablespace),
           'pg_default')
      || ' persistence=' || ic.relpersistence::text
      || ' reloptions=' || coalesce(ic.reloptions::text, '')
      -- 47H: primary/exclusion/deferred-unique/replica-identity index
      -- flags were invisible (switching REPLICA IDENTITY USING INDEX
      -- to another index, or deferring a unique, diffed equal).
      || ' primary=' || i.indisprimary::text
      || ' exclusion=' || i.indisexclusion::text
      || ' immediate=' || i.indimmediate::text
      || ' replident=' || i.indisreplident::text AS definition
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = ic.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  enums: `SELECT 'enums' AS section, n.nspname || '.' || t.typname AS key,
    -- 46H: enum owner/ACL diffed equal before (labels only). Labels
    -- last so parseCatalog can JSON.parse the tail unambiguously.
    'owner=' || min(pg_get_userbyid(t.typowner))
      || ' acl=' || min(coalesce(t.typacl::text, ''))
      || ' labels=' || jsonb_agg(e.enumlabel ORDER BY e.enumsortorder)::text
      AS definition
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    GROUP BY n.nspname, t.typname ORDER BY 2`,
  policies: `SELECT 'policies' AS section,
    n.nspname || '.' || c.relname || '.' || p.polname AS key,
    p.polcmd::text || ' permissive=' || p.polpermissive::text
      || ' roles=' || coalesce(
           (SELECT jsonb_agg(
              CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r) END
              ORDER BY r)::text
            FROM unnest(p.polroles) AS r), '["public"]')
      || ' qual=' || coalesce(pg_get_expr(p.polqual, p.polrelid), '')
      || ' check=' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')
      AS definition
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  triggers: `SELECT 'triggers' AS section,
    n.nspname || '.' || c.relname || '.' || t.tgname AS key,
    pg_get_triggerdef(t.oid)
      || ' enabled=' || t.tgenabled::text
      || ' args=' || t.tgnargs::text
      -- 46H: argument VALUES were invisible (count only) -- changing
      -- EXECUTE FUNCTION f('a') to f('b') catalog-diffed equal.
      || ' argvals=' || encode(t.tgargs, 'hex')
      -- 45H: partition-clone parent + transition table names.
      || ' parent=' || (t.tgparentid <> 0)::text
      || ' oldtable=' || coalesce(t.tgoldtable, '')
      || ' newtable=' || coalesce(t.tgnewtable, '') AS definition
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  functions: `SELECT 'functions' AS section,
    n.nspname || '.' || p.proname || '(' ||
      pg_get_function_identity_arguments(p.oid) || ')' AS key,
    'owner=' || pg_get_userbyid(p.proowner)
      || ' lang=' || (SELECT lanname FROM pg_language WHERE oid = p.prolang)
      || ' kind=' || p.prokind::text
      || ' rettype=' || format_type(p.prorettype, NULL)
      || ' volatile=' || p.provolatile::text || ' secdef=' || p.prosecdef::text
      -- 44H: strict/parallel/leakproof/cost and argument defaults
      -- (identity arguments carry types only) diffed equal before.
      || ' strict=' || p.proisstrict::text
      || ' parallel=' || p.proparallel::text
      || ' leakproof=' || p.proleakproof::text
      || ' cost=' || p.procost::text || ' rows=' || p.prorows::text
      || ' argdefs=' || pg_get_function_arguments(p.oid)
      -- 45H: planner support / transform functions diffed equal.
      || ' support=' || coalesce(
           (SELECT n2.nspname || '.' || p2.proname FROM pg_proc p2
            JOIN pg_namespace n2 ON n2.oid = p2.pronamespace
            WHERE p2.oid = p.prosupport), '')
      || ' transform=' || coalesce(p.protrftypes::text, '')
      -- 46H: set-returning flag, SQL-standard body (prosrc is empty
      -- for BEGIN ATOMIC functions, so src_md5 was constant) and the
      -- C-library path all diffed equal before.
      || ' retset=' || p.proretset::text
      || ' sqlbody_md5=' || md5(coalesce(p.prosqlbody::text, ''))
      || ' bin=' || coalesce(p.probin, '')
      || ' config=' || coalesce(p.proconfig::text, '')
      || ' acl=' || coalesce(p.proacl::text, '')
      -- 47H: aggregate transition/final/combine functions + state
      -- types live in pg_aggregate, not pg_proc -- changing an
      -- aggregate's sfunc diffed equal (prosrc is empty for aggregates).
      || ' agg=' || coalesce((SELECT a.aggkind::text
           || ',' || a.aggtransfn::regproc::text
           || ',' || coalesce(a.aggfinalfn::regproc::text, '')
           || ',' || coalesce(a.aggcombinefn::regproc::text, '')
           || ',' || coalesce(a.aggserialfn::regproc::text, '')
           || ',' || coalesce(a.aggdeserialfn::regproc::text, '')
           || ',' || coalesce(a.aggmtransfn::regproc::text, '')
           || ',' || coalesce(a.aggminvtransfn::regproc::text, '')
           || ',' || coalesce(a.aggmfinalfn::regproc::text, '')
           || ',' || format_type(a.aggtranstype, NULL)
           || ',' || format_type(a.aggmtranstype, NULL)
           || ',' || coalesce(a.agginitval, '')
           || ',' || coalesce(a.aggminitval, '')
           || ',' || coalesce(a.aggsortop::regoper::text, '')
           || ',' || a.aggnumdirectargs::text
           FROM pg_aggregate a WHERE a.aggfnoid = p.oid), '')
      || ' src_md5=' || md5(p.prosrc) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  roles: `SELECT 'roles' AS section, rolname AS key,
    'super=' || rolsuper::text || ' bypassrls=' || rolbypassrls::text
      || ' login=' || rolcanlogin::text || ' createrole=' || rolcreaterole::text
      -- 44H: a role gaining REPLICATION/CREATEDB, a connlimit or a
      -- validity window diffed equal before.
      || ' createdb=' || rolcreatedb::text
      || ' replication=' || rolreplication::text
      || ' inherit=' || rolinherit::text
      || ' connlimit=' || rolconnlimit::text
      || ' validuntil=' || coalesce(rolvaliduntil::text, '')
      || ' config=' || coalesce(rolconfig::text, '')
      AS definition
    FROM pg_roles ORDER BY rolname`,
  role_members: `SELECT 'role_members' AS section,
    pg_get_userbyid(m.roleid) || '->' || pg_get_userbyid(m.member) AS key,
    'grantor=' || pg_get_userbyid(m.grantor)
      || ' admin=' || m.admin_option::text
      || ' inherit=' || m.inherit_option::text
      || ' set=' || m.set_option::text AS definition
    FROM pg_auth_members m ORDER BY 2`,
  default_acl: `SELECT 'default_acl' AS section,
    pg_get_userbyid(d.defaclrole) || '.' || d.defaclobjtype::text
      || '.' || coalesce((SELECT nspname FROM pg_namespace
                          WHERE oid = d.defaclnamespace), '') AS key,
    coalesce(d.defaclacl::text, '') AS definition
    FROM pg_default_acl d ORDER BY 2`,
  // 44H: domains/range/multirange types and event triggers had no
  // section at all -- creating one was invisible to catalog-diff and
  // the verifier. Enum/array/table-rowtypes excluded (enums have
  // their section; rowtypes mirror their table).
  types: `SELECT 'types' AS section, n.nspname || '.' || t.typname AS key,
    t.typtype::text
      || ' base=' || coalesce(format_type(t.typbasetype, t.typtypmod), '')
      || ' notnull=' || t.typnotnull::text
      || ' default=' || coalesce(t.typdefault, '')
      || ' subtype=' || coalesce((SELECT format_type(r.rngsubtype, NULL)
           FROM pg_range r WHERE r.rngtypid = t.oid), '')
      || ' constraints=' || coalesce((SELECT string_agg(
           pg_get_constraintdef(con.oid), ';' ORDER BY con.conname)
           FROM pg_constraint con WHERE con.contypid = t.oid), '')
      -- 47H: base-type I/O functions and composite attributes were
      -- invisible (only d/r/m types had a section at all).
      || ' io=' || t.typinput::regproc::text || ',' || t.typoutput::regproc::text
      || ',' || t.typreceive::regproc::text || ',' || t.typsend::regproc::text
      || ',' || t.typmodin::regproc::text || ',' || t.typmodout::regproc::text
      || ',' || t.typanalyze::regproc::text
      || ' len=' || t.typlen::text || ' byval=' || t.typbyval::text
      || ' align=' || t.typalign::text || ' category=' || t.typcategory::text
      || ' attrs=' || coalesce((SELECT string_agg(
           a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
           || ' notnull=' || a.attnotnull::text, ',' ORDER BY a.attnum)
           FROM pg_attribute a
           WHERE a.attrelid = t.typrelid AND a.attnum > 0
             AND NOT a.attisdropped), '')
      -- 45H: domain/range owner, ACL, collation, storage.
      || ' owner=' || pg_get_userbyid(t.typowner)
      || ' collation=' || coalesce(
           (SELECT collname FROM pg_collation WHERE oid = t.typcollation
              AND oid <> 100), 'default')
      || ' storage=' || t.typstorage::text
      -- 48H: shell (undefined) type, array delimiter and preferred
      -- category flag diffed equal before.
      || ' defined=' || t.typisdefined::text
      || ' delim=' || t.typdelim::text
      || ' preferred=' || t.typispreferred::text
      || ' acl=' || coalesce(t.typacl::text, '')
      AS definition
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      -- 47H: standalone composite ('c', relkind c -- table rowtypes
      -- mirror their table and stay excluded) and base ('b', array
      -- types excluded via typelem) types had no section.
      AND (t.typtype IN ('d', 'r', 'm')
        OR (t.typtype = 'b' AND t.typelem = 0)
        OR (t.typtype = 'c' AND EXISTS (SELECT 1 FROM pg_class rc
              WHERE rc.oid = t.typrelid AND rc.relkind = 'c')))
    ORDER BY 2`,
  event_triggers: `SELECT 'event_triggers' AS section, evtname AS key,
    evtevent || ' enabled=' || evtenabled::text
      || ' owner=' || pg_get_userbyid(evtowner)
      || ' function=' || (SELECT n.nspname || '.' || p.proname
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.oid = evtfoid)
      || ' tags=' || coalesce(evttags::text, '') AS definition
    FROM pg_event_trigger ORDER BY 2`,
  // 45H: logical-replication publications (incl. table list/row
  // filters) and extended statistics had no section at all -- adding
  // one was invisible. Subscriptions/FDW user mappings deliberately
  // excluded: definitions carry connection strings (secrets).
  publications: `SELECT 'publications' AS section, pubname AS key,
    'owner=' || pg_get_userbyid(pubowner)
      || ' all=' || puballtables::text
      || ' insert=' || pubinsert::text || ' update=' || pubupdate::text
      || ' delete=' || pubdelete::text || ' truncate=' || pubtruncate::text
      || ' viaroot=' || pubviaroot::text
      || ' tables=' || coalesce((SELECT string_agg(
           tn.nspname || '.' || tc.relname
           || coalesce(' rowfilter=' || pg_get_expr(pr.prqual, pr.prrelid), '')
           || coalesce(' cols=' || pr.prattrs::text, ''),
           ',' ORDER BY tn.nspname, tc.relname)
           FROM pg_publication_rel pr
           JOIN pg_class tc ON tc.oid = pr.prrelid
           JOIN pg_namespace tn ON tn.oid = tc.relnamespace
           WHERE pr.prpubid = pub.oid), '')
      -- 46H: FOR TABLES IN SCHEMA publications were invisible
      -- (only the explicit table list was dumped).
      || ' schemas=' || coalesce((SELECT string_agg(sn.nspname, ','
           ORDER BY sn.nspname)
           FROM pg_publication_namespace pn
           JOIN pg_namespace sn ON sn.oid = pn.pnnspid
           WHERE pn.pnpubid = pub.oid), '')
      AS definition
    FROM pg_publication pub ORDER BY 2`,
  statistics: `SELECT 'statistics' AS section,
    n.nspname || '.' || st.stxname AS key,
    'table=' || tn.nspname || '.' || tc.relname
      || ' owner=' || pg_get_userbyid(st.stxowner)
      || ' kinds=' || st.stxkind::text
      -- 48H: extended-statistics target diffed equal before.
      || ' stattarg=' || coalesce(st.stxstattarget::text, '-1')
      || ' cols=' || st.stxkeys::text
      || ' exprs=' || coalesce(pg_get_expr(st.stxexprs, st.stxrelid), '')
      AS definition
    FROM pg_statistic_ext st
    JOIN pg_namespace n ON n.oid = st.stxnamespace
    JOIN pg_class tc ON tc.oid = st.stxrelid
    JOIN pg_namespace tn ON tn.oid = tc.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  // 46H: rewrite rules and custom collations had no section at all --
  // creating either was invisible to catalog-diff and the verifier
  // (a rule can rewrite UPDATEs exactly like a rogue trigger).
  rules: `SELECT 'rules' AS section,
    n.nspname || '.' || c.relname || '.' || rw.rulename AS key,
    'evtype=' || rw.ev_type::text || ' enabled=' || rw.ev_enabled::text
      || ' instead=' || rw.is_instead::text
      || ' def_md5=' || md5(pg_get_ruledef(rw.oid)) AS definition
    FROM pg_rewrite rw
    JOIN pg_class c ON c.oid = rw.ev_class
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE rw.rulename <> '_RETURN'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  collations: `SELECT 'collations' AS section,
    n.nspname || '.' || col.collname AS key,
    'owner=' || pg_get_userbyid(col.collowner)
      || ' provider=' || col.collprovider::text
      || ' deterministic=' || col.collisdeterministic::text
      || ' encoding=' || col.collencoding::text
      || ' collate=' || coalesce(col.collcollate, '')
      || ' ctype=' || coalesce(col.collctype, '')
      || ' version=' || coalesce(col.collversion, '') AS definition
    FROM pg_collation col
    JOIN pg_namespace n ON n.oid = col.collnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  // 47H: operators, casts and operator classes/families had no
  // section at all -- creating or redefining one (e.g. a rogue
  // operator used by a CHECK/index expression) was invisible to
  // catalog-diff and the verifier. Casts are limited to those
  // touching a non-system type (the pg_catalog cast set is version
  // noise, like system schemas elsewhere).
  operators: `SELECT 'operators' AS section,
    n.nspname || '.' || o.oprname || '('
      || CASE WHEN o.oprleft = 0 THEN '-' ELSE format_type(o.oprleft, NULL) END
      || ',' || CASE WHEN o.oprright = 0 THEN '-' ELSE format_type(o.oprright, NULL) END
      || ')' AS key,
    'owner=' || pg_get_userbyid(o.oprowner)
      || ' kind=' || o.oprkind::text
      || ' result=' || format_type(o.oprresult, NULL)
      || ' code=' || o.oprcode::regproc::text
      || ' rest=' || o.oprrest::regproc::text
      || ' join=' || o.oprjoin::regproc::text
      || ' com=' || o.oprcom::regoper::text
      || ' negate=' || o.oprnegate::regoper::text
      || ' canmerge=' || o.oprcanmerge::text
      || ' canhash=' || o.oprcanhash::text AS definition
    FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  casts: `SELECT 'casts' AS section,
    format_type(c.castsource, NULL) || '->' || format_type(c.casttarget, NULL) AS key,
    'func=' || c.castfunc::regproc::text
      || ' context=' || c.castcontext::text
      || ' method=' || c.castmethod::text AS definition
    FROM pg_cast c
    WHERE EXISTS (SELECT 1 FROM pg_type t
                  JOIN pg_namespace n ON n.oid = t.typnamespace
                  WHERE t.oid IN (c.castsource, c.casttarget)
                    AND n.nspname NOT IN ('pg_catalog', 'information_schema'))
    ORDER BY 2`,
  opclasses: `SELECT 'opclasses' AS section,
    n.nspname || '.' || oc.opcname || '(' || am.amname || ','
      || format_type(oc.opcintype, NULL) || ')' AS key,
    'owner=' || pg_get_userbyid(oc.opcowner)
      || ' default=' || oc.opcdefault::text
      -- 48H: opclass storage (key) type diffed equal before.
      || ' keytype=' || format_type(oc.opckeytype, NULL)
      || ' family=' || fn.nspname || '.' || f.opfname
      || ' members=' || coalesce((SELECT string_agg(member, ',' ORDER BY member)
           FROM (SELECT 'op' || ao.amopstrategy::text || ':'
                   || ao.amoppurpose::text || ':'
                   || ao.amopopr::regoper::text || ':'
                   || format_type(ao.amoplefttype, NULL) || ','
                   || format_type(ao.amoprighttype, NULL) AS member
                 FROM pg_amop ao WHERE ao.amopfamily = oc.opcfamily
                 UNION ALL
                 SELECT 'proc' || ap.amprocnum::text || ':'
                   || ap.amproc::regproc::text || ':'
                   || format_type(ap.amproclefttype, NULL) || ','
                   || format_type(ap.amprocrighttype, NULL)
                 FROM pg_amproc ap WHERE ap.amprocfamily = oc.opcfamily) m), '')
      AS definition
    FROM pg_opclass oc
    JOIN pg_namespace n ON n.oid = oc.opcnamespace
    JOIN pg_am am ON am.oid = oc.opcmethod
    JOIN pg_opfamily f ON f.oid = oc.opcfamily
    JOIN pg_namespace fn ON fn.oid = f.opfnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  // 48H: databases themselves had no section -- ALTER DATABASE owner/
  // ACL/connlimit/allowconn and per-database or per-role-in-database
  // SET settings (pg_db_role_setting) were invisible. Connection
  // strings are not stored here; settings values are GUC assignments.
  databases: `SELECT 'databases' AS section, d.datname AS key,
    'owner=' || pg_get_userbyid(d.datdba)
      || ' encoding=' || pg_encoding_to_char(d.encoding)
      || ' collate=' || d.datcollate || ' ctype=' || d.datctype
      || ' tablespace=' || (SELECT spcname FROM pg_tablespace
                              WHERE oid = d.dattablespace)
      || ' allowconn=' || d.datallowconn::text
      || ' istemplate=' || d.datistemplate::text
      || ' connlimit=' || d.datconnlimit::text
      || ' acl=' || coalesce(d.datacl::text, '')
      || ' settings=' || coalesce((SELECT string_agg(
           pg_get_userbyid(s.setrole) || '=' || s.setconfig::text, ';'
           ORDER BY pg_get_userbyid(s.setrole))
           FROM pg_db_role_setting s WHERE s.setdatabase = d.oid), '')
      AS definition
    FROM pg_database d ORDER BY 2`,
  // 48H: CREATE TRANSFORM objects had no section (only the function
  // protrftypes list was dumped, without from/to SQL functions).
  transforms: `SELECT 'transforms' AS section,
    n.nspname || '.' || t.typname || '/' || l.lanname AS key,
    'fromsql=' || tr.trffromsql::regproc::text
      || ' tosql=' || tr.trftosql::regproc::text AS definition
    FROM pg_transform tr
    JOIN pg_type t ON t.oid = tr.trftype
    JOIN pg_namespace n ON n.oid = t.typnamespace
    JOIN pg_language l ON l.oid = tr.trflang
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 2`,
  // 48H: text-search configs/dictionaries/parsers/templates had no
  // section -- a rogue dictionary or remapped config was invisible.
  text_search: `SELECT 'text_search' AS section,
      'config:' || n.nspname || '.' || c.cfgname AS key,
      'owner=' || pg_get_userbyid(c.cfgowner)
        || ' parser=' || (SELECT pn.nspname || '.' || p.prsname
             FROM pg_ts_parser p
             JOIN pg_namespace pn ON pn.oid = p.prsnamespace
             WHERE p.oid = c.cfgparser)
        || ' mappings=' || coalesce((SELECT string_agg(
             m.maptokentype::text || ':' || dn.nspname || '.' || d.dictname
               || '#' || m.mapseqno::text, ','
             ORDER BY m.maptokentype, m.mapseqno)
             FROM pg_ts_config_map m
             JOIN pg_ts_dict d ON d.oid = m.mapdict
             JOIN pg_namespace dn ON dn.oid = d.dictnamespace
             WHERE m.mapcfg = c.oid), '') AS definition
      FROM pg_ts_config c
      JOIN pg_namespace n ON n.oid = c.cfgnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    UNION ALL
    SELECT 'text_search',
      'dict:' || n.nspname || '.' || d.dictname,
      'owner=' || pg_get_userbyid(d.dictowner)
        || ' template=' || (SELECT tn.nspname || '.' || t.tmplname
             FROM pg_ts_template t
             JOIN pg_namespace tn ON tn.oid = t.tmplnamespace
             WHERE t.oid = d.dicttemplate)
        || ' options=' || coalesce(d.dictinitoption, '')
      FROM pg_ts_dict d
      JOIN pg_namespace n ON n.oid = d.dictnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    UNION ALL
    SELECT 'text_search',
      'parser:' || n.nspname || '.' || p.prsname,
      'start=' || p.prsstart::regproc::text
        || ' gettoken=' || p.prstoken::regproc::text
        || ' end=' || p.prsend::regproc::text
        || ' headline=' || p.prsheadline::regproc::text
        || ' lextypes=' || p.prslextype::regproc::text
      FROM pg_ts_parser p
      JOIN pg_namespace n ON n.oid = p.prsnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    UNION ALL
    SELECT 'text_search',
      'template:' || n.nspname || '.' || t.tmplname,
      'init=' || t.tmplinit::regproc::text
        || ' lexize=' || t.tmpllexize::regproc::text
      FROM pg_ts_template t
      JOIN pg_namespace n ON n.oid = t.tmplnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  // 49H: subscriptions had no section -- a logical-replication
  // subscription applies remote writes (normal triggers do not fire
  // in the apply worker) and was invisible. The connection string
  // can carry a password: md5 only, never the value.
  subscriptions: `SELECT 'subscriptions' AS section, s.subname AS key,
    'owner=' || pg_get_userbyid(s.subowner)
      || ' enabled=' || s.subenabled::text
      || ' conninfo_md5=' || md5(s.subconninfo)
      || ' slot=' || coalesce(s.subslotname, '')
      || ' synccommit=' || s.subsynccommit
      || ' publications=' || coalesce(s.subpublications::text, '')
      || ' binary=' || s.subbinary::text
      || ' stream=' || s.substream::text
      || ' twophase=' || s.subtwophasestate::text
      || ' disableonerr=' || s.subdisableonerr::text
      || ' passwordrequired=' || s.subpasswordrequired::text
      || ' runasowner=' || s.subrunasowner::text AS definition
    FROM pg_subscription s ORDER BY 2`,
  // 49H: foreign data wrappers/servers/user mappings had no section
  // (only foreign-table column options were dumped, 48H) -- a rogue
  // server/mapping pointing at another database was invisible.
  // Server/mapping options can carry passwords: md5 only.
  foreign: `SELECT 'foreign' AS section,
      'fdw:' || f.fdwname AS key,
      'owner=' || pg_get_userbyid(f.fdwowner)
        || ' handler=' || coalesce(f.fdwhandler::regproc::text, '-')
        || ' validator=' || coalesce(f.fdwvalidator::regproc::text, '-')
        || ' acl=' || coalesce(f.fdwacl::text, '')
        || ' options_md5=' || md5(coalesce(f.fdwoptions::text, ''))
        AS definition
      FROM pg_foreign_data_wrapper f
    UNION ALL
    SELECT 'foreign',
      'server:' || s.srvname,
      'owner=' || pg_get_userbyid(s.srvowner)
        || ' fdw=' || (SELECT fdwname FROM pg_foreign_data_wrapper
                        WHERE oid = s.srvfdw)
        || ' type=' || coalesce(s.srvtype, '')
        || ' version=' || coalesce(s.srvversion, '')
        || ' acl=' || coalesce(s.srvacl::text, '')
        || ' options_md5=' || md5(coalesce(s.srvoptions::text, ''))
      FROM pg_foreign_server s
    UNION ALL
    SELECT 'foreign',
      'mapping:' || s.srvname || '/'
        || CASE WHEN m.umuser = 0 THEN 'PUBLIC'
                ELSE pg_get_userbyid(m.umuser) END,
      'options_md5=' || md5(coalesce(m.umoptions::text, ''))
      FROM pg_user_mapping m
      JOIN pg_foreign_server s ON s.oid = m.umserver
    ORDER BY 2`,
  // 49H: procedural languages had no section -- CREATE LANGUAGE with
  // a rogue handler/validator (or a trusted-flag flip) was invisible.
  languages: `SELECT 'languages' AS section, l.lanname AS key,
    'owner=' || pg_get_userbyid(l.lanowner)
      || ' ispl=' || l.lanispl::text
      || ' trusted=' || l.lanpltrusted::text
      || ' call=' || coalesce(l.lanplcallfoid::regproc::text, '-')
      || ' inline=' || coalesce(l.laninline::regproc::text, '-')
      || ' validator=' || coalesce(l.lanvalidator::regproc::text, '-')
      || ' acl=' || coalesce(l.lanacl::text, '') AS definition
    FROM pg_language l ORDER BY 2`,
  // 49H: user conversions had no section (pg_catalog built-ins are
  // version surface, excluded like other system objects).
  conversions: `SELECT 'conversions' AS section,
    n.nspname || '.' || c.conname AS key,
    'owner=' || pg_get_userbyid(c.conowner)
      || ' for=' || pg_encoding_to_char(c.conforencoding)
      || ' to=' || pg_encoding_to_char(c.contoencoding)
      || ' proc=' || c.conproc::regproc::text
      || ' default=' || c.condefault::text AS definition
    FROM pg_conversion c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY 2`,
  // 49H: access methods had no section -- a custom index/table AM
  // (handler swap) was invisible; only amname appeared via indexes.
  access_methods: `SELECT 'access_methods' AS section, a.amname AS key,
    'type=' || a.amtype::text
      || ' handler=' || coalesce(a.amhandler::regproc::text, '-')
      AS definition
    FROM pg_am a ORDER BY 2`,
  // 49H: tablespaces had no section (only the name on tables/DBs).
  // Location is machine-specific and deliberately NOT dumped --
  // it would false-diff every cross-host catalog comparison.
  tablespaces: `SELECT 'tablespaces' AS section, t.spcname AS key,
    'owner=' || pg_get_userbyid(t.spcowner)
      || ' acl=' || coalesce(t.spcacl::text, '')
      || ' options=' || coalesce(t.spcoptions::text, '') AS definition
    FROM pg_tablespace t ORDER BY 2`,
  // 49H: parameter ACLs (GRANT ON PARAMETER, PG15+) had no section --
  // who may SET a superuser-context GUC was invisible.
  parameter_acls: `SELECT 'parameter_acls' AS section, p.parname AS key,
    'acl=' || coalesce(p.paracl::text, '') AS definition
    FROM pg_parameter_acl p ORDER BY 2`,
};

export function catalogSql() {
  return Object.entries(CATALOG_QUERIES)
    .map(([name, sql]) => `-- section: ${name}\n${sql};`)
    .join('\n\n');
}

// Reviewed equivalence rewrites only (design §4.3) — no free-for-all.
// 45H: CURRENT_TIMESTAMP rewrites outside literals only (a literal
// 'CURRENT_TIMESTAMP' is data); the '{}' forms are whole literal+cast
// tokens, boundary-guarded so the same text inside a larger literal
// (''{}''::jsonb) is not rewritten.
const REWRITES_OUTSIDE = [[/\bCURRENT_TIMESTAMP\b/g, 'now()']];
const REWRITES_TOKEN = [
  [/(?<!')'\{\}'::text\[\](?!')/g, 'ARRAY[]::text[]'],
  [/(?<!')'\{\}'::jsonb(?!')/g, "'{}'"],
];

// 45H literal-aware: whitespace collapse + reviewed rewrites apply
// OUTSIDE string literals only. Previously 'a  b' canonicalised to
// 'a b' and a literal 'CURRENT_TIMESTAMP' / '{}'::jsonb text was
// rewritten, so a CHECK/default/policy literal change diffed equal
// (the verifier got this fix in 44H; catalog-diff had not).
const mapOutsideLiterals = (s, fn) => String(s)
  .split(/('(?:[^']|'')*')/)
  .map((part, i) => (i % 2 ? part : fn(part)))
  .join('');

export function canonicalizeCatalog(rows) {
  const map = new Map();
  for (const row of rows) {
    let definition = mapOutsideLiterals(
      String(row.definition ?? ''), (p) => p.replace(/\s+/g, ' ')).trim();
    for (const [re, to] of REWRITES_OUTSIDE) {
      definition = mapOutsideLiterals(definition, (p) => p.replace(re, to));
    }
    for (const [re, to] of REWRITES_TOKEN) {
      definition = definition.replace(re, to);
    }
    const id = `${row.section}\u0000${row.key}`;
    // 42H fail-closed: a duplicate section+key previously overwrote
    // silently, hiding one of the two definitions from catalog-diff.
    if (map.has(id)) throw new Error(`duplicate catalog row ${row.section} ${row.key}`);
    map.set(id, definition);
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
  const seenEntries = new Set();
  for (const entry of allowlist) {
    // 47H: duplicate entries hid behind the first one's suppression
    // (stale check matches by shape, so both looked used).
    const entryId = JSON.stringify(
      [entry.section, entry.key, entry.kind, entry.from, entry.to]);
    if (seenEntries.has(entryId)) {
      failures.push(`allowlist duplicate entry: ${entry.section} ${entry.key}`);
    }
    seenEntries.add(entryId);
    if (!entry.section || !entry.key || !entry.reason || !entry.owner || !entry.expires) {
      failures.push(`allowlist entry incomplete: ${JSON.stringify(entry)}`);
    } else if (!parseExpiry(entry.expires)) {
      failures.push(`allowlist expires unparseable (want YYYY-MM-DD): ${entry.section} ${entry.key} expires=${entry.expires}`);
    } else if (parseExpiry(entry.expires) < now) {
      failures.push(`allowlist expired ${entry.expires}: ${entry.section} ${entry.key}`);
    } else valid.push(entry);
  }
  // 44H: an entry may pin kind/from/to; a pinned entry suppresses only
  // that exact diff, so an allowlisted object cannot drift further
  // under the same entry until expiry.
  const matches = (e, d) => e.section === d.section && e.key === d.key
    && (e.kind === undefined || e.kind === d.kind)
    && (e.from === undefined || e.from === d.from)
    && (e.to === undefined || e.to === d.to);
  const remaining = diffs.filter((d) => !valid.some((e) => matches(e, d)));
  // 45H stale-entry fail-closed (same rule as applyAllowlist): a valid
  // entry matching no diff would silently suppress its return.
  for (const entry of valid) {
    if (!diffs.some((d) => matches(entry, d))) {
      failures.push(
        `allowlist stale (suppresses nothing, remove it): ${entry.section} ${entry.key}`);
    }
  }
  return { diffs, remaining, failures };
}

// ---------------------------------------------------------------------------
// Gate A adoption inventory (packet 37 batch H, UNWIRED prep)
// ---------------------------------------------------------------------------
//
// Adoption (§7 of the design) is per DB and Boss-approved. This inventory
// exists so that packet is sized from measurement, not assumption: how
// much of each Prisma schema the hand-written Drizzle schema even names,
// which prerequisites are missing, and how much SQL-owned surface
// drizzle-kit cannot generate (custom-SQL migrations must own it).
// Table/enum NAME coverage only — column/type/default/FK equivalence is
// the adoption diff (Gate B §4.4.1), not this report.

/** Hand-written Drizzle schema entrypoint per app (relative to app dir). */
export const SCHEMA_PATHS = {
  backend: 'src/database/schema',
  'platform-api': 'src/database/schema',
  'auth-service': 'src/database/schema.ts',
};

/** Prisma models with DB table names (@@map-aware) + enum names. */
export function parsePrismaModels(schemaText) {
  schemaText = stripPrismaComments(schemaText);
  const models = [];
  for (const m of schemaText.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    if (/@@ignore\b/.test(m[2])) continue; // 47H: no DB table
    const table = m[2].match(/@@map\("([^"]+)"\)/)?.[1] ?? m[1];
    models.push({ model: m[1], table });
  }
  const enums = [...schemaText.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1]);
  return { models, enums };
}

/** pgTable/pgEnum literal names in Drizzle schema source texts. */
export function parseDrizzleSchema(texts) {
  const tables = [];
  const enums = [];
  for (const text of texts) {
    // 47H: strip // AND /* */ comments (a block-commented pgTable
    // example counted as coverage before), then mask string literals
    // that are not the pgTable/pgEnum name argument itself (a string
    // mentioning pgTable('Fake') counted too).
    const clean = stripTsComments(text).replace(
      /(['"`])(?:\\.|(?!\1)[\s\S])*\1/g,
      (match, _q, offset, whole) =>
        /(?:pgTable|pgEnum)\(\s*$/.test(whole.slice(0, offset)) ? match : "''",
    );
    for (const m of clean.matchAll(/pgTable\(\s*['"]([^'"]+)['"]/g)) tables.push(m[1]);
    for (const m of clean.matchAll(/pgEnum\(\s*['"]([^'"]+)['"]/g)) enums.push(m[1]);
  }
  return { tables, enums };
}

/** Prisma scalar columns per DB table (relations excluded, enums kept). */
export function parsePrismaColumns(schemaText) {
  schemaText = stripPrismaComments(schemaText);
  const { models, enums } = parsePrismaModels(schemaText);
  const modelNames = new Set(models.map((m) => m.model));
  const enumNames = new Set(enums);
  const byTable = {};
  for (const m of schemaText.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    if (/@@ignore\b/.test(m[2])) continue;
    const table = m[2].match(/@@map\("([^"]+)"\)/)?.[1] ?? m[1];
    const cols = [];
    for (const rawLine of m[2].split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('//') || line.startsWith('@@')) continue;
      if (/\s@ignore\b/.test(line)) continue; // 47H: no DB column
      const fm = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/);
      if (!fm) continue;
      const [, field, type, list, optional, rest] = fm;
      if (modelNames.has(type)) continue; // relation, not a DB column
      cols.push({
        field,
        column: rest.match(/@map\("([^"]+)"\)/)?.[1] ?? field,
        type,
        isEnum: enumNames.has(type),
        list: Boolean(list),
        // List nullability is history-dependent, not Prisma-derivable:
        // Prisma-created String[] columns are nullable, but manual-SQL
        // ones are NOT NULL DEFAULT '{}' (measured Packet 39D: 4 of 12
        // backend list columns). null = unknown, skip the check; the
        // catalog verifier (drizzle-gate-a-verify) checks it exactly.
        nullable: list ? null : Boolean(optional),
        dbType: rest.match(/@db\.(\w+)/)?.[1] ?? null,
      });
    }
    byTable[table] = cols;
  }
  return byTable;
}

export function stripTsComments(text) {
  // Scanner, not regex: a line comment mentioning `migrations/*` must
  // not open a block comment, and `//` inside strings/templates is data.
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      out += ' ';
    } else out += ch;
  }
  return out;
}

/** Index just past the balanced closer for the opener at openIdx. */
function balancedEnd(text, openIdx) {
  const open = text[openIdx];
  const close = { '{': '}', '(': ')', '[': ']' }[open];
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if ('({['.includes(ch)) depth += 1;
    else if (')}]'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * Drizzle columns per table: pgTable('Name', { key: builder('col')... }).
 * Builder is the pg-core function name (text/uuid/timestamp/...) or a
 * pgEnum variable name for enum columns.
 */
export function parseDrizzleColumns(texts) {
  const byTable = {};
  for (const text of texts) {
    const clean = stripTsComments(text);
    // Local column helpers, e.g. const ts = (name) => timestamp(name, ...)
    // and const tenantIdColumn = () => uuid('tenant_id').notNull()...
    const helpers = {};
    for (const hm of clean.matchAll(
      /const\s+(\w+)\s*=\s*\([^)]*\)\s*(?::[^=]+)?=>\s*(\w+)\(\s*(?:['"]([^'"]+)['"])?/g,
    )) {
      const tail = clean.slice(hm.index + hm[0].length, hm.index + hm[0].length + 400);
      helpers[hm[1]] = {
        builder: hm[2],
        column: hm[3] ?? null,
        notNull: /\.notNull\(\)/.test(tail.split(/;\n|const\s/)[0]),
      };
    }
    for (const m of clean.matchAll(/pgTable\(\s*['"]([^'"]+)['"]\s*,\s*\{/g)) {
      const openIdx = m.index + m[0].length - 1;
      const body = clean.slice(openIdx + 1, balancedEnd(clean, openIdx) - 1);
      const cols = [];
      for (const entry of splitTopLevel(body)) {
        const em = entry.match(
          /^(\w+)\s*:\s*(\w+)\(\s*(?:['"]([^'"]+)['"])?/,
        );
        if (!em) continue;
        const helper = helpers[em[2]];
        const column = em[3] ?? helper?.column;
        if (!column) continue;
        cols.push({
          field: em[1],
          builder: helper?.builder ?? em[2],
          column,
          notNull: /\.notNull\(\)/.test(entry) || Boolean(helper?.notNull),
          primaryKey: /\.primaryKey\(\)/.test(entry),
          array: /\.array\(\)/.test(entry),
        });
      }
      byTable[m[1]] = cols;
    }
  }
  return byTable;
}

const SCALAR_BUILDERS = {
  String: ['text', 'varchar', 'char', 'uuid'],
  Int: ['integer', 'smallint', 'serial'],
  BigInt: ['bigint', 'bigserial'],
  Boolean: ['boolean'],
  DateTime: ['timestamp', 'date'],
  Decimal: ['numeric', 'decimal'],
  Float: ['doublePrecision', 'real'],
  Json: ['jsonb', 'json'],
  Bytes: ['bytea'],
};

/**
 * Column-level comparison for covered tables only. Returns counts plus
 * named missing/extra/mismatch lists — a covered table with missing or
 * mistyped columns is visible here, never averaged away.
 */
export function columnCoverage(prismaByTable, drizzleByTable) {
  let prismaColumns = 0;
  let coveredColumns = 0;
  const missingColumns = [];
  const extraColumns = [];
  const mismatches = [];
  for (const [table, cols] of Object.entries(prismaByTable)) {
    prismaColumns += cols.length;
    const drizzleCols = drizzleByTable[table];
    if (!drizzleCols) continue;
    const byColumn = new Map(drizzleCols.map((c) => [c.column, c]));
    for (const col of cols) {
      const hit = byColumn.get(col.column);
      if (!hit) {
        missingColumns.push(`${table}.${col.column}`);
        continue;
      }
      coveredColumns += 1;
      const expected = col.isEnum
        ? null // pgEnum variable name; any non-scalar builder accepted
        : SCALAR_BUILDERS[col.type];
      if (col.dbType === 'Uuid' && hit.builder !== 'uuid') {
        mismatches.push(`${table}.${col.column}: @db.Uuid but builder ${hit.builder}`);
      } else if (col.dbType === 'Date' && hit.builder !== 'date') {
        mismatches.push(`${table}.${col.column}: @db.Date but builder ${hit.builder}`);
      } else if (expected && !expected.includes(hit.builder)) {
        mismatches.push(
          `${table}.${col.column}: Prisma ${col.type} but builder ${hit.builder}`,
        );
      } else if (col.isEnum && Object.values(SCALAR_BUILDERS).flat().includes(hit.builder)) {
        mismatches.push(`${table}.${col.column}: Prisma enum ${col.type} but builder ${hit.builder}`);
      }
      if (col.list !== hit.array) {
        mismatches.push(`${table}.${col.column}: list=${col.list} but array=${hit.array}`);
      }
      const drizzleNotNull = hit.notNull || hit.primaryKey;
      if (col.nullable === false && !drizzleNotNull) {
        mismatches.push(`${table}.${col.column}: Prisma required but Drizzle nullable`);
      }
      if (col.nullable === true && drizzleNotNull) {
        mismatches.push(`${table}.${col.column}: Prisma nullable but Drizzle notNull`);
      }
    }
    const prismaNames = new Set(cols.map((c) => c.column));
    for (const c of drizzleCols) {
      if (!prismaNames.has(c.column)) extraColumns.push(`${table}.${c.column}`);
    }
  }
  return {
    prismaColumns,
    coveredColumns,
    missingColumns: missingColumns.sort(),
    extraColumns: extraColumns.sort(),
    mismatches: mismatches.sort(),
  };
}

/**
 * SQL-owned surface in migration HISTORY (statement counts, incl.
 * DROP/re-CREATE pairs — not live catalog counts; Gate B adoption diff
 * establishes catalog truth). These classes are what drizzle-kit does
 * not generate, so adoption needs custom-SQL migrations for them.
 */
export function customSqlInventory(sqlTexts) {
  // 47H: scanner-strip comments only (full-line -- was the only
  // stripping before, so inline/block-comment text mentioning
  // CREATE POLICY / WHERE faked SQL-owned surface). String and
  // dollar-body content is KEPT: dynamic EXECUTE DDL in DO blocks
  // is real history surface (measured: stripping it dropped backend
  // grants 38 -> 0 and FORCE/policy/trigger counts by 4 each).
  const all = stripSqlNoise(sqlTexts.join('\n'), { keepLiterals: true });
  const count = (re) => [...all.matchAll(re)].length;
  const distinct = (re) => new Set([...all.matchAll(re)].map((m) => m[1])).size;
  const statements = all.split(';');
  return {
    forceRls: count(/FORCE ROW LEVEL SECURITY/gi),
    enableRls: count(/ENABLE ROW LEVEL SECURITY/gi),
    createPolicy: count(/CREATE POLICY/gi),
    createTrigger: count(/CREATE TRIGGER/gi),
    triggerNames: distinct(/CREATE TRIGGER\s+"?([\w]+)"?/gi),
    createFunction: count(/CREATE (?:OR REPLACE )?FUNCTION/gi),
    functionNames: distinct(/CREATE (?:OR REPLACE )?FUNCTION\s+(?:public\.)?"?([\w]+)"?\s*\(/gi),
    checkConstraints: count(/(?:ADD\s+)?CONSTRAINT\s+"[^"]+"\s+CHECK/gi),
    partialIndexes: statements.filter(
      (st) => /CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(st) && /\bWHERE\b/i.test(st),
    ).length,
    includeIndexes: statements.filter(
      (st) => /CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(st) && /\bINCLUDE\s*\(/i.test(st),
    ).length,
    extensions: distinct(/CREATE EXTENSION(?:\s+IF NOT EXISTS)?\s+"?([\w]+)"?/gi),
    grants: count(/\bGRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL|USAGE|EXECUTE)\b/gi),
    views: count(/CREATE (?:OR REPLACE )?(?:TEMP(?:ORARY)? )?(?:RECURSIVE )?VIEW/gi), // 66H
  };
}

function readSchemaTexts(appDir, schemaPath) {
  const full = join(appDir, schemaPath);
  if (!existsSync(full)) return [];
  if (schemaPath.endsWith('.ts')) return [readFileSync(full, 'utf8')];
  return readdirSync(full)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .sort()
    .map((f) => readFileSync(join(full, f), 'utf8'));
}

/** Per-app Gate A adoption inventory. Pure read; no DB, no writes. */
export function adoptionReport(root) {
  const apps = {};
  for (const app of APPS) {
    const appDir = join(root, 'apps', app);
    const schemaPath = SCHEMA_PATHS[app];
    const prismaPath = join(appDir, 'prisma', 'schema.prisma');
    const prisma = existsSync(prismaPath)
      ? parsePrismaModels(readFileSync(prismaPath, 'utf8'))
      : { models: [], enums: [] };
    const schemaTexts = readSchemaTexts(appDir, schemaPath);
    const drizzle = parseDrizzleSchema(schemaTexts);
    const columns = columnCoverage(
      existsSync(prismaPath)
        ? parsePrismaColumns(readFileSync(prismaPath, 'utf8'))
        : {},
      parseDrizzleColumns(schemaTexts),
    );
    const prismaTables = new Set(prisma.models.map((m) => m.table));
    const covered = drizzle.tables.filter((t) => prismaTables.has(t));
    const missingTables = prisma.models
      .map((m) => m.table)
      .filter((t) => !drizzle.tables.includes(t))
      .sort();
    const migrations = listMigrations(root, app);
    apps[app] = {
      schemaPath,
      prismaModels: prisma.models.length,
      prismaEnums: prisma.enums.length,
      drizzleTables: drizzle.tables.length,
      drizzleEnums: drizzle.enums.length,
      coveredTables: covered.length,
      missingTables,
      extraTables: drizzle.tables.filter((t) => !prismaTables.has(t)).sort(),
      prismaColumns: columns.prismaColumns,
      coveredColumns: columns.coveredColumns,
      missingColumns: columns.missingColumns,
      extraColumns: columns.extraColumns,
      columnMismatches: columns.mismatches,
      migrations: migrations.length,
      customSql: customSqlInventory(migrations.map((m) => m.sql)),
      missingPrereqs: generateDiffPrereqs(root, app).missing,
    };
  }
  return apps;
}

// ---------------------------------------------------------------------------
// Gate A: generate-and-diff (packet 35 batch E, UNWIRED prep)
// ---------------------------------------------------------------------------
//
// Real logic, honest prerequisites: today no app has a drizzle.config,
// a committed drizzle migration folder, or drizzle-kit in dependencies
// (only drizzle-orm 0.45.4), so `generate-diff` exits 3 NOT-READY and
// lists exactly what is missing per app — it never fake-passes. When
// adoption (§7) lands config+schema+migrations+kit, the same command
// copies the inputs to a scratch dir, runs `drizzle-kit generate`
// there (never in the working tree), and fails on any new/changed/
// removed file vs the committed migration folder. Config must use
// relative schema/out paths inside the copied set; add inputs with
// repeatable --copy=<relpath-from-app-dir>.

export const EXPECTED_KIT_VERSION = '0.31.11'; // DEC-23 exact pin

/** Map of relpath -> sha256 for every file under dir (sorted keys). */
export function hashTree(dir, base = dir, out = Object.create(null)) {
  // 47H: null-prototype map -- a file named __proto__ assigned into a
  // plain object sets the prototype and vanishes from the tree.
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) hashTree(path, base, out);
    else if (entry.isSymbolicLink()) {
      // 46H: a migration file replaced by a symlink was invisible
      // (neither file nor directory in Dirent terms).
      out[relative(base, path)] = createHash('sha256')
        .update(`symlink:${readlinkSync(path)}`)
        .digest('hex');
    } else if (entry.isFile()) {
      out[relative(base, path)] = createHash('sha256')
        .update(readFileSync(path))
        .digest('hex');
    }
  }
  return out;
}

export function diffTrees(before, after) {
  // 47H: `k in obj` sees prototype keys -- an added file named
  // constructor/toString was invisible.
  const added = Object.keys(after).filter((k) => !Object.hasOwn(before, k)).sort();
  const removed = Object.keys(before).filter((k) => !Object.hasOwn(after, k)).sort();
  const changed = Object.keys(before)
    .filter((k) => Object.hasOwn(after, k) && before[k] !== after[k])
    .sort();
  return { added, removed, changed };
}

const CONFIG_NAMES = [
  'drizzle.config.ts',
  'drizzle.config.js',
  'drizzle.config.mjs',
  'drizzle.config.json',
];

/**
 * Prerequisites for Gate A generate-diff in one app. `outDir` is the
 * committed drizzle migration folder relative to the app dir.
 */
export function generateDiffPrereqs(root, app, { kit = null, outDir = 'drizzle' } = {}) {
  const appDir = join(root, 'apps', app);
  const missing = [];
  if (!APPS.includes(app)) missing.push(`unknown app ${app} (want ${APPS.join('|')})`);
  const config = CONFIG_NAMES.find((name) => existsSync(join(appDir, name)));
  if (!config) missing.push(`apps/${app}/drizzle.config.* (none committed)`);
  const journal = join(appDir, outDir, 'meta', '_journal.json');
  if (!existsSync(journal)) {
    missing.push(`apps/${app}/${outDir}/meta/_journal.json (no committed drizzle migrations)`);
  }
  const schemaPath = SCHEMA_PATHS[app] ?? 'src/database/schema';
  if (!existsSync(join(appDir, schemaPath))) {
    missing.push(`apps/${app}/${schemaPath} (no hand-written Drizzle schema entrypoint)`);
  }
  const kitPath =
    kit ??
    [join(root, 'node_modules', '.bin', 'drizzle-kit'),
     join(appDir, 'node_modules', '.bin', 'drizzle-kit')].find((p) => existsSync(p)) ??
    null;
  if (!kitPath) {
    missing.push(`drizzle-kit@${EXPECTED_KIT_VERSION} binary (not in dependencies; DEC-23 exact pin required)`);
  }
  return { app, appDir, config: config ?? null, outDir, schemaPath, kitPath, missing };
}

/**
 * Run generate in a scratch copy and diff the migration folder.
 * Returns {status:'not-ready'|'pass'|'diff'|'error', ...}.
 * `runKit` is injectable for planted-violation tests.
 */
export function generateDiff(root, app, opts = {}) {
  const pre = generateDiffPrereqs(root, app, opts);
  if (pre.missing.length) return { status: 'not-ready', ...pre };
  const runKit =
    opts.runKit ??
    ((kitPath, cwd) =>
      execFileSync(kitPath, ['generate'], { cwd, encoding: 'utf8', timeout: 300_000 }));
  const version = String(
    (opts.kitVersion ?? (() => execFileSync(pre.kitPath, ['--version'], { encoding: 'utf8' })))(),
  ).trim();
  const expected = opts.expectedKitVersion ?? EXPECTED_KIT_VERSION;
  const versionRe = new RegExp(`(^|\\s)v?${expected.replace(/\./g, '\\.')}($|\\s)`);
  if (!versionRe.test(version)) {
    return { status: 'error', ...pre, error: `drizzle-kit version "${version}" != pinned ${expected} (DEC-23)` };
  }
  const committed = hashTree(join(pre.appDir, pre.outDir));
  const scratch = mkdtempSync(join(tmpdir(), `drift-gate-a-${app}-`));
  try {
    const scratchApp = join(scratch, 'app');
    const inputs = [...new Set([pre.config, pre.outDir, pre.schemaPath, ...(opts.copy ?? [])])];
    for (const rel of inputs) {
      const src = join(pre.appDir, rel);
      if (existsSync(src)) cpSync(src, join(scratchApp, rel), { recursive: true });
    }
    // 46H: a config whose `out` points elsewhere (or a kit writing
    // anywhere else) left the committed out dir untouched and passed
    // with real schema drift. Hash the whole scratch app; any change
    // outside the out dir is drift too.
    const beforeTree = hashTree(scratchApp);
    runKit(pre.kitPath, scratchApp);
    const generated = hashTree(join(scratchApp, pre.outDir));
    const diff = diffTrees(committed, generated);
    const outsideAll = diffTrees(beforeTree, hashTree(scratchApp));
    const inOut = (k) => k === pre.outDir || k.startsWith(`${pre.outDir}/`);
    const outside = {
      added: outsideAll.added.filter((k) => !inOut(k)),
      removed: outsideAll.removed.filter((k) => !inOut(k)),
      changed: outsideAll.changed.filter((k) => !inOut(k)),
    };
    const clean = !diff.added.length && !diff.removed.length && !diff.changed.length
      && !outside.added.length && !outside.removed.length && !outside.changed.length;
    return { status: clean ? 'pass' : 'diff', ...pre, version, diff, outside };
  } catch (err) {
    return { status: 'error', ...pre, error: String(err?.message ?? err).slice(0, 500) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Gate B: scratch-PG apply + catalog dump (packet 35 batch E, UNWIRED)
// ---------------------------------------------------------------------------
//
// Applies an app's Prisma migration history from empty into a scratch
// PostgreSQL and dumps the canonical catalog (CATALOG_QUERIES) for
// golden comparison. Engine: PGlite (real PostgreSQL WASM, pg_trgm
// contrib) via --pglite=<path-to-@electric-sql/pglite> or the bare
// specifier if installed; a real PG service container is the CI form
// (design §4.1) — this runner is the local/dispatch prep form and
// must not be described as staging/production catalog proof.
// Semantics mirror `prisma migrate deploy`: migrations in name order,
// one transaction per migration (multi-statement exec), stop at first
// failure. --continue is report-only triage, never a gate pass.
// Bootstrap roles are created NOBYPASSRLS so GRANTs resolve; the
// migrator/owner is the scratch superuser, so owner/ACL rows in the
// dump describe the scratch bootstrap, not production posture.

export const BOOTSTRAP_ROLES = [
  'ecomate_tenant_app',
  'ecomate_app',
  'ecomate_platform_app',
  'auth_app',
  'app',
];

export function listMigrations(root, app) {
  const migDir = join(root, 'apps', app, 'prisma', 'migrations');
  if (!existsSync(migDir)) return [];
  return readdirSync(migDir)
    .sort()
    .filter((d) => existsSync(join(migDir, d, 'migration.sql')))
    .map((d) => ({ name: d, sql: readFileSync(join(migDir, d, 'migration.sql'), 'utf8') }));
}

/**
 * RLS assertion over catalog rows: every public table carrying a
 * tenant_id column must have ENABLE+FORCE and a tenant_isolation
 * policy. Returns violation strings (empty = pass).
 */
// Canonical tenant_isolation shape (measured: all 240 backend
// policies). 46H: name-only presence passed USING(true), restrictive,
// select-only and wrong-role policies -- the exact weakening this
// assertion exists to catch.
const TENANT_POLICY_RE = new RegExp(
  String.raw`^\* permissive=true roles=\["public"\] ` +
  String.raw`qual=\(?tenant_id = \(NULLIF\(current_setting\('app\.tenant_id'(?:::text)?, true\), ''(?:::text)?\)\)::uuid\)? ` +
  String.raw`check=\(?tenant_id = \(NULLIF\(current_setting\('app\.tenant_id'(?:::text)?, true\), ''(?:::text)?\)\)::uuid\)?$`,
);

export function rlsViolations(rows) {
  // 47H: duplicate section+key rows hid behind Map last-wins (a
  // weakened policy row followed by a canonical duplicate passed),
  // only public tenant tables were inspected (a tenant table in
  // another schema with no RLS passed), and rls=/force= were
  // substring-matched anywhere in the definition (acl text could
  // satisfy them). All three now fail closed.
  const violations = [];
  const seen = new Set();
  for (const row of rows) {
    const id = `${row.section}\u0000${row.key}`;
    if (seen.has(id)) violations.push(`duplicate catalog row ${row.section} ${row.key}`);
    seen.add(id);
  }
  const tenantTables = new Set();
  for (const row of rows) {
    if (row.section !== 'columns') continue;
    const m = row.key.match(/^([^.]+)\.(.+)\.tenant_id$/);
    if (m && !['pg_catalog', 'information_schema', 'pg_toast'].includes(m[1])) {
      tenantTables.add(`${m[1]}.${m[2]}`);
    }
  }
  const tables = new Map(
    rows.filter((r) => r.section === 'tables').map((r) => [r.key, r.definition]),
  );
  const policies = new Map(
    rows.filter((r) => r.section === 'policies').map((r) => [r.key, r.definition]),
  );
  for (const qualified of [...tenantTables].sort()) {
    const def = tables.get(qualified) ?? '';
    // 46H: views/matviews carrying a tenant_id column are not tenant
    // tables (RLS lives on the base table) -- they false-failed here.
    const relkind = def.split(' ')[0];
    if (relkind === 'v' || relkind === 'm') continue;
    const head = def.split(' acl=')[0];
    if (!/(?:^| )rls=true(?: |$)/.test(head)) {
      violations.push(`${qualified}: RLS not ENABLED`);
    }
    if (!/(?:^| )force=true(?: |$)/.test(head)) {
      violations.push(`${qualified}: RLS not FORCED`);
    }
    const policy = policies.get(`${qualified}.tenant_isolation`);
    if (policy === undefined) {
      violations.push(`${qualified}: no tenant_isolation policy`);
    } else if (!TENANT_POLICY_RE.test(policy)) {
      violations.push(
        `${qualified}: tenant_isolation policy shape weakened: ${policy}`);
    }
  }
  return violations;
}

export async function scratchPg(root, app, opts = {}) {
  // 47H: an unknown app / missing migrations dir applied 0/0
  // migrations, dumped the bootstrap catalog and PASSED vacuously.
  if (!APPS.includes(app)) {
    return { status: 'not-ready', app, missing: [`unknown app ${app} (want ${APPS.join('|')})`] };
  }
  const migDir = join(root, 'apps', app, 'prisma', 'migrations');
  const incomplete = existsSync(migDir)
    ? readdirSync(migDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !existsSync(join(migDir, d.name, 'migration.sql')))
        .map((d) => d.name)
    : [];
  if (!existsSync(migDir) || listMigrations(root, app).length === 0) {
    return { status: 'not-ready', app, missing: [`apps/${app}/prisma/migrations (no migrations found)`] };
  }
  if (incomplete.length) {
    // A migration folder without migration.sql was silently skipped
    // by listMigrations -- history with a hole must not pass.
    return {
      status: 'fail', app, migrations: listMigrations(root, app).length, applied: 0,
      failures: incomplete.map((name) => ({
        name, code: null, message: 'migration folder without migration.sql',
      })),
      rows: [], rlsViolations: [],
    };
  }
  let PGlite;
  let pgTrgm;
  try {
    const spec = opts.pglite ?? '@electric-sql/pglite';
    ({ PGlite } = await import(spec));
    try {
      // Bare specifier: resolve to its dist/index.js first, otherwise the
      // contrib path below is not a valid specifier and pg_trgm silently
      // drops out (measured Packet 39D: baseline failed 0A000).
      const resolved = spec.startsWith('@')
        ? new URL(import.meta.resolve(spec)).pathname
        : spec;
      ({ pg_trgm: pgTrgm } = await import(
        opts.pgliteContrib ?? `${resolved.replace(/\/dist\/index\.js$/, '')}/dist/contrib/pg_trgm.js`
      ));
    } catch {
      pgTrgm = undefined; // backend baseline will fail loudly on pg_trgm
    }
  } catch (err) {
    return {
      status: 'not-ready',
      app,
      missing: [`@electric-sql/pglite not resolvable (${String(err?.message ?? err).slice(0, 160)}); pass --pglite=<path>`],
    };
  }
  const db = new PGlite(pgTrgm ? { extensions: { pg_trgm: pgTrgm } } : {});
  try {
    const version = (await db.query('SELECT version() AS v')).rows[0].v;
    for (const role of BOOTSTRAP_ROLES) {
      await db.exec(`CREATE ROLE ${role} LOGIN NOBYPASSRLS`);
    }
    const migrations = listMigrations(root, app);
    const failures = [];
    let applied = 0;
    for (const migration of migrations) {
      try {
        await db.exec(migration.sql);
        applied += 1;
      } catch (err) {
        failures.push({
          name: migration.name,
          code: err?.code ?? null,
          message: String(err?.message ?? err).slice(0, 300),
        });
        try { await db.exec('ROLLBACK'); } catch { /* already aborted-clean */ }
        if (!opts.continueOnError) break;
      }
    }
    const rows = [];
    for (const sql of Object.values(CATALOG_QUERIES)) {
      const res = await db.query(sql);
      for (const row of res.rows) {
        rows.push({ section: row.section, key: row.key, definition: String(row.definition ?? '') });
      }
    }
    rows.sort((a, b) => `${a.section}\0${a.key}`.localeCompare(`${b.section}\0${b.key}`));
    const violations = rlsViolations(rows);
    return {
      // 48H: status was 'pass' with RLS violations listed -- an API
      // consumer checking status alone false-passed a weakened policy.
      status: failures.length || violations.length ? 'fail' : 'pass',
      app,
      version,
      migrations: migrations.length,
      applied,
      failures,
      rows,
      rlsViolations: violations,
    };
  } finally {
    await db.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function argValue(argv, name, fallback) {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

export async function main(argv = process.argv.slice(2)) {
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
        'Gate A generate-diff + Gate B scratch-pg are separate unwired commands (packet 35E)',
    );
    return 0;
  }
  if (cmd === 'adoption-report') {
    const root = argValue(rest, 'root', process.cwd());
    const report = adoptionReport(root);
    if (rest.includes('--json')) {
      console.log(JSON.stringify(report, null, 1));
    } else {
      for (const [app, r] of Object.entries(report)) {
        console.log(
          `adoption ${app}: prisma ${r.prismaModels} models/${r.prismaEnums} enums, ` +
            `drizzle ${r.drizzleTables} tables/${r.drizzleEnums} enums ` +
            `(name coverage ${r.coveredTables}/${r.prismaModels}, missing ${r.missingTables.length}, ` +
            `extra ${r.extraTables.length}; column coverage ${r.coveredColumns}/${r.prismaColumns}, ` +
            `missing-in-covered ${r.missingColumns.length}, extra-columns ${r.extraColumns.length}, ` +
            `column-mismatches ${r.columnMismatches.length}), migrations=${r.migrations}, ` +
            `sql-owned(history): force=${r.customSql.forceRls} policy=${r.customSql.createPolicy} ` +
            `trigger=${r.customSql.createTrigger}(${r.customSql.triggerNames} names) ` +
            `function=${r.customSql.createFunction}(${r.customSql.functionNames} names) ` +
            `check=${r.customSql.checkConstraints} partial=${r.customSql.partialIndexes} ` +
            `include=${r.customSql.includeIndexes} ext=${r.customSql.extensions} ` +
            `grant=${r.customSql.grants} view=${r.customSql.views}`,
        );
        for (const m of r.missingPrereqs) console.log(` - missing: ${m}`);
        for (const m of r.missingColumns) console.log(` - missing-column: ${m}`);
        for (const m of r.extraColumns) console.log(` - extra-column: ${m}`);
        for (const m of r.columnMismatches) console.log(` - column-mismatch: ${m}`);
      }
      console.log(
        'adoption-report: name+column coverage only, NOT default/FK/index/RLS equivalence; ' +
          'Gate A adoption is per-DB Boss-approved (design §7)',
      );
    }
    const notReady = Object.values(report).some((r) => r.missingPrereqs.length > 0);
    return notReady ? 3 : 0;
  }
  if (cmd === 'generate-diff') {
    const root = argValue(rest, 'root', process.cwd());
    const apps = argValue(rest, 'app', null)?.split(',') ?? APPS;
    let code = 0;
    for (const app of apps) {
      const result = generateDiff(root, app, {
        kit: argValue(rest, 'kit', null),
        outDir: argValue(rest, 'out', 'drizzle'),
        copy: rest.filter((a) => a.startsWith('--copy=')).map((a) => a.slice(7)),
      });
      if (result.status === 'not-ready') {
        console.log(`generate-diff ${app}: NOT-READY (Gate A adoption incomplete)`);
        for (const m of result.missing) console.log(` - missing: ${m}`);
        if (code === 0) code = 3;
      } else if (result.status === 'pass') {
        console.log(`generate-diff ${app}: OK (kit ${result.version}, no new migration)`);
      } else if (result.status === 'diff') {
        console.error(`generate-diff ${app}: DRIFT schema change without committed migration`);
        for (const k of result.diff.added) console.error(` - added ${k}`);
        for (const k of result.diff.changed) console.error(` - changed ${k}`);
        for (const k of result.diff.removed) console.error(` - removed ${k}`);
        for (const k of result.outside?.added ?? []) console.error(` - added outside out dir ${k}`);
        for (const k of result.outside?.changed ?? []) console.error(` - changed outside out dir ${k}`);
        for (const k of result.outside?.removed ?? []) console.error(` - removed outside out dir ${k}`);
        code = 1;
      } else {
        console.error(`generate-diff ${app}: ERROR ${result.error}`);
        code = 1;
      }
    }
    return code;
  }
  if (cmd === 'scratch-pg') {
    const root = argValue(rest, 'root', process.cwd());
    const apps = argValue(rest, 'app', null)?.split(',') ?? APPS;
    const goldenPath = argValue(rest, 'golden', null);
    const outPath = argValue(rest, 'out', null);
    let code = 0;
    for (const app of apps) {
      const result = await scratchPg(root, app, {
        pglite: argValue(rest, 'pglite', null) ?? undefined,
        continueOnError: rest.includes('--continue'),
      });
      if (result.status === 'not-ready') {
        console.log(`scratch-pg ${app}: NOT-READY`);
        for (const m of result.missing) console.log(` - missing: ${m}`);
        if (code === 0) code = 3;
        continue;
      }
      console.log(
        `scratch-pg ${app}: ${result.applied}/${result.migrations} migrations applied ` +
          `(${result.version.split(' on ')[0]}), catalog rows=${result.rows.length}, ` +
          `rls-violations=${result.rlsViolations.length}`,
      );
      for (const f of result.failures) {
        console.error(` - FAILED ${f.name} [${f.code ?? '?'}] ${f.message}`);
      }
      for (const v of result.rlsViolations) console.error(` - RLS ${v}`);
      if (result.failures.length || result.rlsViolations.length) code = 1;
      if (outPath) {
        const target = apps.length > 1 ? outPath.replace(/\.json$/, `-${app}.json`) : outPath;
        writeFileSync(target, JSON.stringify(result.rows, null, 1) + '\n');
        console.log(`scratch-pg ${app}: catalog written ${target}`);
      }
      if (goldenPath) {
        const golden = JSON.parse(readFileSync(goldenPath, 'utf8'));
        const { remaining, failures } = diffCatalog(golden, result.rows);
        for (const f of failures) console.error(` - ${f}`);
        for (const d of remaining.slice(0, 50)) {
          console.error(` - golden ${d.kind} ${d.section} ${d.key}`);
        }
        if (remaining.length || failures.length) {
          console.error(`scratch-pg ${app}: golden diff ${remaining.length} row(s)`);
          code = 1;
        } else {
          console.log(`scratch-pg ${app}: golden OK (${golden.length} rows)`);
        }
      }
    }
    return code;
  }
  console.error(
    `unknown command: ${cmd} (index-drift | catalog-sql | catalog-diff | adoption-report | generate-diff | scratch-pg)`,
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
