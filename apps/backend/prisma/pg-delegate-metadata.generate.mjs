#!/usr/bin/env node
/**
 * Regenerate pg-delegate-metadata.ts from a schema.prisma.
 *
 * Usage:
 *   node apps/backend/prisma/pg-delegate-metadata.generate.mjs \
 *     <schema.prisma> <Model1,Model2,...> > <pg-delegate-metadata.ts>
 *
 * Emits only the listed models (the ones the converted seed/backfill/
 * e2e/migration scripts use, plus relation targets they load). Format
 * matches the lane-D pinned metadata
 * (apps/backend/src/common/lane-d-model-metadata.ts):
 *   model    -> [table, fields, relations, uniques]
 *   field    -> [name, column, kind, enumType?, literalDefault?]
 *   relation -> [name, target, isList, fkFields, refFields, relName,
 *                inverseFkFields?, inverseRefFields?]
 * Verified against the lane-D metadata over the full backend schema
 * (chunk F): identical except JSON literal defaults are real []/{} here
 * and @db.Timestamptz fields get kind "datetz".
 */
import { readFileSync } from 'node:fs';

const [schemaPath, modelList] = process.argv.slice(2);
if (!schemaPath || !modelList) {
  console.error('usage: pg-delegate-metadata.generate.mjs <schema.prisma> <Model1,Model2,...>');
  process.exit(1);
}
const only = new Set(modelList.split(',').filter(Boolean));

let text = readFileSync(schemaPath, 'utf8');
// Strip // comments (quote-aware) and /* */ block comments.
text = text
  .split('\n')
  .map((ln) => {
    let inq = false;
    for (let i = 0; i < ln.length; i++) {
      if (ln[i] === '"' && ln[i - 1] !== '\\') inq = !inq;
      if (!inq && ln.slice(i, i + 2) === '//') return ln.slice(0, i);
    }
    return ln;
  })
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '');

const enums = {};
for (const m of text.matchAll(/enum\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
  const vals = {};
  for (const raw of m[2].split('\n')) {
    const ln = raw.trim();
    if (!ln || ln.startsWith('@@')) continue;
    const vm = ln.match(/^(\w+)(.*)$/);
    if (!vm) continue;
    const mp = vm[2].match(/@map\("([^"]*)"\)/);
    vals[vm[1]] = mp ? mp[1] : vm[1];
  }
  enums[m[1]] = vals;
}

const SCALARS = {
  String: 'string', Int: 'int', BigInt: 'bigint', Float: 'float',
  Decimal: 'decimal', Boolean: 'bool', DateTime: 'date', Json: 'json',
  Bytes: 'bytes',
};

const modelsRaw = {};
for (const m of text.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
  modelsRaw[m[1]] = m[2];
}

function parseDefault(rest, kind) {
  const idx = rest.indexOf('@default(');
  if (idx < 0) return [undefined, false];
  let i = idx + '@default('.length;
  let depth = 1;
  let inq = false;
  const start = i;
  while (i < rest.length && depth) {
    const ch = rest[i];
    if (ch === '"' && rest[i - 1] !== '\\') inq = !inq;
    if (!inq) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    i++;
  }
  const inner = rest.slice(start, i - 1).trim();
  if (inner.startsWith('uuid(')) return ['@uuid', true];
  if (inner.startsWith('cuid(')) return ['@cuid', true];
  if (inner.startsWith('now(')) return ['@now', true];
  if (inner.startsWith('dbgenerated(')) return ['@dbgenerated', true];
  if (inner.startsWith('autoincrement(')) return ['@autoincrement', true];
  if (inner === '[]') return [[], true];
  if (inner.startsWith('"')) {
    const s = JSON.parse(inner);
    if (kind === 'json') {
      try { return [JSON.parse(s), true]; } catch { return [s, true]; }
    }
    return [s, true];
  }
  if (inner === 'true' || inner === 'false') return [inner === 'true', true];
  const n = Number(inner);
  if (!Number.isNaN(n)) return [n, true];
  return [inner, true]; // enum literal (client value)
}

const models = {};
for (const [name, body] of Object.entries(modelsRaw)) {
  let table = name;
  const fields = [];
  const relations = [];
  const uniques = [];
  for (const raw of body.split('\n')) {
    const ln = raw.trim();
    if (!ln) continue;
    if (ln.startsWith('@@map')) {
      table = ln.match(/@@map\("([^"]*)"\)/)[1];
      continue;
    }
    if (ln.startsWith('@@unique') || ln.startsWith('@@id')) {
      const cols = ln.match(/\[([^\]]*)\]/)[1];
      uniques.push(cols.split(',').map((c) => c.trim()).filter(Boolean));
      continue;
    }
    if (ln.startsWith('@@')) continue;
    const fm = ln.match(/^(\w+)\s+(\w+)(\[\]|\?)?\s*(.*)$/);
    if (!fm) throw new Error(`unparsed ${name}: ${ln}`);
    const [, fname, ftype, mod, rest] = fm;
    const isList = mod === '[]';
    if (ftype in modelsRaw) {
      let relName = null;
      let fk = null;
      let ref = null;
      const rm = rest.match(/@relation\((.*)\)\s*$/);
      if (rm) {
        const args = rm[1];
        const nm = args.match(/^\s*"([^"]*)"/) || args.match(/name:\s*"([^"]*)"/);
        if (nm) relName = nm[1];
        const fkm = args.match(/fields:\s*\[([^\]]*)\]/);
        if (fkm) fk = fkm[1].split(',').map((c) => c.trim()).filter(Boolean);
        const rfm = args.match(/references:\s*\[([^\]]*)\]/);
        if (rfm) ref = rfm[1].split(',').map((c) => c.trim()).filter(Boolean);
      }
      relations.push([fname, ftype, isList ? 1 : 0, fk, ref, relName, null, null]);
      continue;
    }
    let kind;
    let enumType = null;
    if (ftype in enums) {
      kind = 'enum';
      enumType = ftype;
    } else if (ftype in SCALARS) {
      kind = SCALARS[ftype];
      if (ftype === 'DateTime' && rest.includes('@db.Timestamptz')) kind = 'datetz';
      else if (ftype === 'DateTime' && /@db\.Date(?![A-Za-z])/.test(rest)) kind = 'dateOnly';
    } else {
      throw new Error(`unknown type ${name}.${fname} ${ftype}`);
    }
    if (isList) kind = `list:${kind}`;
    const mp = rest.match(/@map\("([^"]*)"\)/);
    const col = mp ? mp[1] : fname;
    let [def, hasDef] = parseDefault(rest, kind);
    if (rest.includes('@updatedAt')) { def = '@updatedAt'; hasDef = true; }
    const entry = [fname, col, kind, enumType];
    if (hasDef) entry.push(def);
    fields.push(entry);
    if (/@id(?![A-Za-z])/.test(rest) || /@unique(?![A-Za-z])/.test(rest)) {
      uniques.push([fname]);
    }
  }
  models[name] = [table, fields, relations, uniques];
}

// Inverse relations: unnamed pairs with unnamed, named with same name.
for (const [name, [, , relations]] of Object.entries(models)) {
  for (const rel of relations) {
    const [, target, , fk, , relName] = rel;
    if (fk) continue;
    const cands = models[target][2].filter(
      (r) => r[1] === name && r[3] && r[5] === relName,
    );
    if (cands.length === 1) {
      rel[6] = cands[0][3];
      rel[7] = cands[0][4];
    } else if (cands.length > 1) {
      console.error(`WARN ambiguous inverse ${name}.${rel[0]} -> ${target}`);
    }
  }
}

for (const name of only) {
  if (!models[name]) throw new Error(`unknown model ${name} in ${schemaPath}`);
}
const kept = Object.fromEntries(
  Object.entries(models).filter(([name]) => only.has(name)),
);
const usedEnums = new Set();
for (const [, fields] of Object.values(kept)) {
  for (const f of fields) if (f[3]) usedEnums.add(f[3]);
}
const enumDbValues = {};
for (const e of [...usedEnums].sort()) {
  const diff = Object.fromEntries(
    Object.entries(enums[e]).filter(([k, v]) => k !== v),
  );
  if (Object.keys(diff).length) enumDbValues[e] = diff;
}

const out = [
  '/**',
  ` * GENERATED from ${schemaPath} — do not hand-edit.`,
  ' * Model metadata for pg-delegate-client.ts: only the models the',
  ' * converted seed/backfill/e2e scripts use, plus relation targets',
  ' * they load. A script that starts using another model must add it',
  ' * here (the client throws loudly until then). Regenerate with:',
  ` *   node apps/backend/prisma/pg-delegate-metadata.generate.mjs ${schemaPath} ${modelList} > <this file>`,
  ' */',
  "import type { PgDelegateMetadata } from './pg-delegate-client.js';",
  '',
  'export const PG_DELEGATE_METADATA: PgDelegateMetadata = {',
  '  models: {',
  ...Object.keys(kept).sort().map(
    (name) => `    ${JSON.stringify(name)}: ${JSON.stringify(kept[name])},`,
  ),
  '  },',
  `  enumDbValues: ${JSON.stringify(enumDbValues)},`,
  '};',
  '',
];
process.stdout.write(out.join('\n'));
