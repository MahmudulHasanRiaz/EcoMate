import { randomUUID } from 'node:crypto';
import {
  Decimal,
  isDbNullValue,
  isJsonNullValue,
} from '../database/shared-types';
import type { DatabaseService } from '../database/database.service';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  LANE_D_ENUM_DB_VALUES,
  LANE_D_MODELS,
  type LaneDField,
  type LaneDModel,
  type LaneDRelation,
} from './lane-d-model-metadata';

/**
 * Lane-D pinned-legs conversion (wave3): every remaining
 * Prisma delegate leg in the lane-D modules (scanner,
 * order-sms, exchange, blocked-entries, security-dashboard,
 * expenses, common, checkout-leads, gateways, feed,
 * business-analytics, returns, provisioning, rtn, commissions,
 * attendance-devices, referrals, pos, discounts, settings,
 * dashboard, cms-pages, accounting, tasks, reviews, purchases,
 * payroll, hr*, campaigns, suppliers, security, pos-analytics,
 * payments, landing-pages, health, accounts) served by
 * parameterized pure SQL on DatabaseService.withTenant — the
 * marketing/inbox pinned pattern, generalised over the schema
 * metadata in lane-d-model-metadata.ts (generated from
 * prisma/schema.prisma; regenerate on schema change).
 *
 * Contract (same as marketing-pinned-drizzle.repository.ts):
 * - withTenant sets the tx-local app.tenant_id GUC (RLS FORCE)
 *   AND every tenant statement carries an explicit
 *   tenant_id = $1 predicate (defence in depth), including
 *   relation loads and relation filters. The tenantId comes
 *   from the validated tenant context (or DEFAULT_TENANT_ID,
 *   the same maintenance bridge PrismaService used), never
 *   request input.
 * - Money exact: DECIMAL selected ::text -> Prisma.Decimal
 *   (identical class Prisma returns, from the exact string);
 *   writes bind ::numeric. TIMESTAMP(3) read AT TIME ZONE
 *   'UTC', bound naive-UTC; @db.Date read ::text ->
 *   UTC-midnight Date, bound ::date; enums pinned ::text on
 *   read (mapped back from any @map label), cast on write;
 *   JSON binds ::jsonb; scalar lists bind as pg arrays.
 * - Error parity: pg 23505 -> P2002, 23503 -> P2003,
 *   missing-row update/delete -> P2025.
 * - $transaction(fn) runs fn with a delegate client bound to
 *   ONE read-write withTenant tx; nested delegate calls and
 *   helpers receiving that tx (appendOrderTimeline,
 *   compensation, cancel-return-stock, ...) stay in the same
 *   tx. $transaction([...]) runs the (already-created) leg
 *   promises sequentially in one tx — callers in lane D use
 *   the callback form; the array form is kept for parity.
 * - No silent fallback on a Drizzle error. The injected
 *   PrismaService is only used when DatabaseService is not
 *   wired at all (unit constructions / manual `new` in specs);
 *   every production module in lane D imports DatabaseModule
 *   (health/common wiring noted in the lane report), so the
 *   production path is SQL-only. isRestoreWriteBlocked()
 *   delegates to the real DatabaseService restore probe
 *   (STEP2; it used to be a stub returning always false).
 * - Pre-tenant legs: rawSystemQuery (health SELECT 1) runs in
 *   a read-only system-lookup tx; raw SQL whose first bound
 *   parameter is the target tenant UUID (provisioning
 *   export/purge) runs withTenant(that tenant) so RLS matches
 *   the explicit tenant_id predicate; catalog-only raw
 *   SELECTs run in the system-lookup tx.
 */

type Row = Record<string, any>;
type Tx = { query(text: string, params?: unknown[]): Promise<Row[]> };

const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPg(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503') throw codedError('P2003', 'Foreign key constraint failed', err);
  throw err;
}

const delegateToModel = new Map<string, string>();
for (const name of Object.keys(LANE_D_MODELS)) {
  delegateToModel.set(name[0].toLowerCase() + name.slice(1), name);
}

function model(name: string): LaneDModel {
  const m = LANE_D_MODELS[name];
  if (!m) throw new Error(`Unknown lane-D pinned model ${name}`);
  return m;
}
function fields(name: string): readonly LaneDField[] {
  return model(name)[1];
}
function field(name: string, fname: string): LaneDField {
  const f = fields(name).find((x) => x[0] === fname);
  if (!f) throw new Error(`Unknown field ${name}.${fname}`);
  return f;
}
function relation(name: string, rname: string): LaneDRelation | undefined {
  return model(name)[2].find((x) => x[0] === rname);
}
function hasTenant(name: string): boolean {
  return fields(name).some((f) => f[0] === 'tenantId');
}
function table(name: string): string {
  return model(name)[0];
}

function enumDbValue(enumType: string | null | undefined, value: unknown): string {
  const map = enumType ? LANE_D_ENUM_DB_VALUES[enumType] : undefined;
  return map?.[String(value)] ?? String(value);
}
function enumClientValue(enumType: string | null | undefined, value: unknown): unknown {
  const map = enumType ? LANE_D_ENUM_DB_VALUES[enumType] : undefined;
  if (!map) return value;
  for (const [client, db] of Object.entries(map)) if (db === value) return client;
  return value;
}

/** Bind one scalar value by field kind; returns placeholder SQL. */
function bindScalar(
  params: unknown[],
  kind: string,
  enumType: string | null | undefined,
  value: unknown,
): string {
  // Prisma.DbNull/JsonNull sentinels (shared-types drop-ins): without
  // this, JSON.stringify(sentinel) binds '{}'::jsonb. Mirrors the
  // backup/courier pinned repositories.
  if (isDbNullValue(value)) {
    params.push(null);
    return `$${params.length}::jsonb`;
  }
  if (isJsonNullValue(value)) {
    params.push('null');
    return `$${params.length}::jsonb`;
  }
  if (value === null || value === undefined) {
    params.push(null);
    const p = `$${params.length}`;
    if (kind === 'decimal') return `${p}::numeric`;
    if (kind === 'date') return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
    if (kind === 'dateOnly') return `${p}::date`;
    if (kind === 'enum') return `${p}::"${enumType}"`;
    if (kind === 'json') return `${p}::jsonb`;
    if (kind === 'bigint') return `${p}::bigint`;
    return p;
  }
  if (kind === 'decimal') {
    params.push(String(value));
    return `$${params.length}::numeric`;
  }
  if (kind === 'date') {
    params.push(value instanceof Date ? value.toISOString() : String(value));
    return `($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (kind === 'dateOnly') {
    params.push(
      value instanceof Date
        ? value.toISOString().slice(0, 10)
        : String(value).slice(0, 10),
    );
    return `$${params.length}::date`;
  }
  if (kind === 'enum') {
    params.push(enumDbValue(enumType, value));
    return `$${params.length}::"${enumType}"`;
  }
  if (kind === 'json') {
    params.push(JSON.stringify(value));
    return `$${params.length}::jsonb`;
  }
  if (kind === 'bigint') {
    params.push(String(value));
    return `$${params.length}::bigint`;
  }
  if (kind === 'int' || kind === 'float') {
    params.push(Number(value));
    return `$${params.length}`;
  }
  params.push(value);
  return `$${params.length}`;
}

function bind(params: unknown[], spec: LaneDField, value: unknown): string {
  const kind = spec[2];
  if (kind.startsWith('list:')) {
    const inner = kind.slice(5);
    if (value === null || value === undefined) {
      params.push(null);
      return `$${params.length}`;
    }
    const arr = (value as unknown[]).map((v) =>
      inner === 'enum' ? enumDbValue(spec[3], v) : v,
    );
    params.push(arr);
    const pgType =
      inner === 'int'
        ? 'int[]'
        : inner === 'float' || inner === 'decimal'
          ? 'numeric[]'
          : inner === 'bool'
            ? 'boolean[]'
            : 'text[]';
    return `$${params.length}::${pgType}`;
  }
  return bindScalar(params, kind, spec[3], value);
}

function selectList(name: string, alias: string, only?: string[]): string {
  return fields(name)
    .filter((f) => !only || only.includes(f[0]))
    .map(([fname, col, kind]) => {
      if (kind === 'decimal') return `${alias}."${col}"::text AS "${fname}"`;
      if (kind === 'date')
        return `(${alias}."${col}" AT TIME ZONE 'UTC') AS "${fname}"`;
      if (kind === 'dateOnly' || kind === 'enum')
        return `${alias}."${col}"::text AS "${fname}"`;
      if (kind === 'bigint') return `${alias}."${col}"::text AS "${fname}"`;
      if (kind === 'list:enum')
        return `${alias}."${col}"::text[] AS "${fname}"`;
      return `${alias}."${col}" AS "${fname}"`;
    })
    .join(', ');
}

function mapValue(spec: LaneDField, v: unknown): unknown {
  const kind = spec[2];
  if (v === null || v === undefined) return null;
  if (kind === 'decimal') return new Decimal(String(v));
  if (kind === 'date') return v instanceof Date ? v : new Date(v as string);
  if (kind === 'dateOnly')
    return v instanceof Date
      ? v
      : new Date(`${String(v).slice(0, 10)}T00:00:00.000Z`);
  if (kind === 'enum') return enumClientValue(spec[3], v);
  if (kind === 'bigint') return BigInt(String(v));
  if (kind === 'list:enum')
    return (v as unknown[]).map((x) => enumClientValue(spec[3], x));
  if (kind === 'list:decimal')
    return (v as unknown[]).map((x) => new Decimal(String(x)));
  return v;
}

function mapRow(name: string, row: Row, only?: string[]): Row {
  const out: Row = {};
  for (const spec of fields(name)) {
    if (only && !only.includes(spec[0])) continue;
    out[spec[0]] = mapValue(spec, row[spec[0]]);
  }
  return out;
}

interface Ctx {
  tx: Tx;
  tenantId: string;
  aliasSeq: { n: number };
}

async function run(ctx: Ctx, sql: string, params: unknown[]): Promise<Row[]> {
  try {
    return await ctx.tx.query(sql, params);
  } catch (err) {
    return rethrowPg(err);
  }
}

function tenantCond(
  ctx: Ctx,
  name: string,
  alias: string,
  params: unknown[],
): string | null {
  if (!hasTenant(name)) return null;
  params.push(ctx.tenantId);
  return `${alias}.tenant_id = $${params.length}::uuid`;
}

/** Prisma where-object -> SQL conditions (ANDed). */
function whereSql(
  ctx: Ctx,
  name: string,
  alias: string,
  where: Row | undefined,
  params: unknown[],
): string[] {
  const parts: string[] = [];
  if (!where) return parts;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (key === 'AND' || key === 'OR') {
      const list = (Array.isArray(value) ? value : [value]) as Row[];
      const inner = list
        .map((w) => whereSql(ctx, name, alias, w, params))
        .filter((p) => p.length)
        .map((p) => `(${p.join(' AND ')})`);
      if (inner.length)
        parts.push(`(${inner.join(key === 'AND' ? ' AND ' : ' OR ')})`);
      continue;
    }
    if (key === 'NOT') {
      const list = (Array.isArray(value) ? value : [value]) as Row[];
      for (const w of list) {
        const inner = whereSql(ctx, name, alias, w, params);
        if (inner.length) parts.push(`NOT (${inner.join(' AND ')})`);
      }
      continue;
    }
    const rel = relation(name, key);
    if (rel) {
      parts.push(relationWhereSql(ctx, name, alias, rel, value, params));
      continue;
    }
    // Composite unique key object, e.g. tenantId_type: { tenantId, type }
    const spec = fields(name).find((f) => f[0] === key);
    if (!spec) {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        Object.keys(value as Row).every((k) =>
          fields(name).some((f) => f[0] === k),
        )
      ) {
        parts.push(...whereSql(ctx, name, alias, value as Row, params));
        continue;
      }
      throw new Error(`Unknown where field ${name}.${key}`);
    }
    parts.push(...fieldWhereSql(ctx, name, alias, spec, value, params));
  }
  return parts;
}

function relationWhereSql(
  ctx: Ctx,
  name: string,
  alias: string,
  rel: LaneDRelation,
  value: unknown,
  params: unknown[],
): string {
  const [, target, isList, fk, ref, , invFk, invRef] = rel;
  const sub = `r${ctx.aliasSeq.n++}`;
  // Join condition between parent alias and target sub-alias.
  let join: string;
  if (fk && ref) {
    join = fk
      .map(
        (f, i) =>
          `${sub}."${field(target, ref[i])[1]}" = ${alias}."${field(name, f)[1]}"`,
      )
      .join(' AND ');
  } else if (invFk && invRef) {
    join = invFk
      .map(
        (f, i) =>
          `${sub}."${field(target, f)[1]}" = ${alias}."${field(name, invRef[i])[1]}"`,
      )
      .join(' AND ');
  } else {
    throw new Error(`Unsupported implicit relation filter ${name}.${rel[0]}`);
  }
  const tc = tenantCond(ctx, target, sub, params);
  const base = tc ? `${join} AND ${tc}` : join;
  const exists = (conds: string[]) =>
    `EXISTS (SELECT 1 FROM "${table(target)}" ${sub} WHERE ${base}` +
    (conds.length ? ` AND ${conds.join(' AND ')}` : '') +
    ')';
  if (value === null) return `NOT ${exists([])}`;
  const v = value as Row;
  if (isList) {
    if (v.some !== undefined)
      return exists(whereSql(ctx, target, sub, v.some, params));
    if (v.none !== undefined)
      return `NOT ${exists(whereSql(ctx, target, sub, v.none, params))}`;
    if (v.every !== undefined) {
      const inner = whereSql(ctx, target, sub, v.every, params);
      return inner.length ? `NOT ${exists([`NOT (${inner.join(' AND ')})`])}` : 'TRUE';
    }
    return exists(whereSql(ctx, target, sub, v, params));
  }
  if (v.is === null || v.isNot === null) {
    const e = exists([]);
    return v.is === null ? `NOT ${e}` : e;
  }
  if (v.is !== undefined) return exists(whereSql(ctx, target, sub, v.is, params));
  if (v.isNot !== undefined)
    return `NOT ${exists(whereSql(ctx, target, sub, v.isNot, params))}`;
  return exists(whereSql(ctx, target, sub, v, params));
}

function fieldWhereSql(
  ctx: Ctx,
  name: string,
  alias: string,
  spec: LaneDField,
  value: unknown,
  params: unknown[],
): string[] {
  const col = `${alias}."${spec[1]}"`;
  const kind = spec[2];
  if (value === null || isDbNullValue(value)) return [`${col} IS NULL`];
  if (isJsonNullValue(value)) return [`${col} = 'null'::jsonb`];
  const isOpObject =
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(Decimal.isDecimal(value));
  if (!isOpObject) {
    if (kind.startsWith('list:')) {
      // Scalar-list equality / has handled below; plain array = equals.
      return [`${col} = ${bind(params, spec, value)}`];
    }
    return [`${col} = ${bind(params, spec, value)}`];
  }
  const v = value as Row;
  const parts: string[] = [];
  const mode = v.mode === 'insensitive';
  const likeEscape = (s: string) => s.replace(/[%_\\]/g, (c) => `\\${c}`);
  for (const [op, operand] of Object.entries(v)) {
    if (op === 'mode' || operand === undefined) continue;
    switch (op) {
      case 'equals':
        if (operand === null || isDbNullValue(operand))
          parts.push(`${col} IS NULL`);
        else if (isJsonNullValue(operand))
          parts.push(`${col} = 'null'::jsonb`);
        else if (mode) {
          params.push(String(operand));
          parts.push(`lower(${col}::text) = lower($${params.length})`);
        } else parts.push(`${col} = ${bind(params, spec, operand)}`);
        break;
      case 'not':
        if (operand === null || isDbNullValue(operand))
          parts.push(`${col} IS NOT NULL`);
        else if (isJsonNullValue(operand))
          parts.push(`${col} IS DISTINCT FROM 'null'::jsonb`);
        else if (
          operand &&
          typeof operand === 'object' &&
          !(operand instanceof Date) &&
          !Array.isArray(operand)
        ) {
          const inner = fieldWhereSql(ctx, name, alias, spec, operand, params);
          parts.push(`NOT (${inner.join(' AND ')})`);
        } else
          parts.push(
            `(${col} IS NULL OR ${col} <> ${bind(params, spec, operand)})`,
          );
        break;
      case 'in':
      case 'notIn': {
        const values = operand as unknown[];
        if (!values.length) {
          parts.push(op === 'in' ? 'FALSE' : 'TRUE');
          break;
        }
        const placeholders = values.map((x) => bind(params, spec, x));
        parts.push(
          `${col} ${op === 'in' ? 'IN' : 'NOT IN'} (${placeholders.join(', ')})`,
        );
        break;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const sqlOp = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
        parts.push(`${col} ${sqlOp} ${bind(params, spec, operand)}`);
        break;
      }
      case 'contains':
      case 'startsWith':
      case 'endsWith': {
        const raw = likeEscape(String(operand));
        const pattern =
          op === 'contains'
            ? `%${raw}%`
            : op === 'startsWith'
              ? `${raw}%`
              : `%${raw}`;
        params.push(pattern);
        parts.push(
          `${col}::text ${mode ? 'ILIKE' : 'LIKE'} $${params.length} ESCAPE '\\'`,
        );
        break;
      }
      case 'has':
        parts.push(
          `${bindScalar(params, kind.slice(5), spec[3], operand)} = ANY(${col})`,
        );
        break;
      case 'hasEvery':
      case 'hasSome': {
        const values = operand as unknown[];
        const ph = values.map((x) =>
          bindScalar(params, kind.slice(5), spec[3], x),
        );
        parts.push(
          op === 'hasEvery'
            ? ph.map((p) => `${p} = ANY(${col})`).join(' AND ') || 'TRUE'
            : `(${ph.map((p) => `${p} = ANY(${col})`).join(' OR ') || 'FALSE'})`,
        );
        break;
      }
      case 'isEmpty':
        parts.push(
          operand ? `cardinality(${col}) = 0` : `cardinality(${col}) > 0`,
        );
        break;
      case 'path': {
        // JSON path filter: { path: [...], equals|gt|... }
        const path = (operand as string[])
          .map((p) => `'${String(p).replace(/'/g, "''")}'`)
          .join(', ');
        const jsonCol = `(${col} #>> ARRAY[${path}])`;
        for (const [jop, jval] of Object.entries(v)) {
          if (jop === 'path' || jop === 'mode' || jval === undefined) continue;
          if (jop === 'equals') {
            if (jval === null) parts.push(`${jsonCol} IS NULL`);
            else {
              params.push(String(jval));
              parts.push(`${jsonCol} = $${params.length}`);
            }
          } else if (['gt', 'gte', 'lt', 'lte'].includes(jop)) {
            params.push(String(jval));
            const sqlOp = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[
              jop as 'gt'
            ];
            parts.push(`${jsonCol} ${sqlOp} $${params.length}`);
          } else if (jop === 'not') {
            params.push(String(jval));
            parts.push(`${jsonCol} <> $${params.length}`);
          } else if (jop === 'string_contains') {
            params.push(`%${likeEscape(String(jval))}%`);
            parts.push(`${jsonCol} LIKE $${params.length} ESCAPE '\\'`);
          }
        }
        break;
      }
      case 'equalsJson':
        parts.push(`${col} = ${bind(params, spec, operand)}`);
        break;
      default:
        if (op === 'string_contains' || op === 'array_contains') {
          // handled via path branch / json containment below
          if (op === 'array_contains')
            parts.push(`${col} @> ${bind(params, spec, operand)}`);
        } else throw new Error(`Unsupported where operator ${name}.${spec[0]}.${op}`);
    }
  }
  return parts;
}

function orderBySql(
  name: string,
  alias: string,
  orderBy: unknown,
): string[] {
  if (!orderBy) return [];
  const list = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Row[];
  const parts: string[] = [];
  for (const entry of list) {
    for (const [key, dir] of Object.entries(entry)) {
      if (dir === undefined) continue;
      const spec = fields(name).find((f) => f[0] === key);
      if (!spec) throw new Error(`Unsupported orderBy ${name}.${key}`);
      const direction =
        typeof dir === 'string' ? dir : ((dir as Row).sort as string);
      const nulls =
        typeof dir === 'object' && (dir as Row).nulls
          ? ` NULLS ${String((dir as Row).nulls).toUpperCase()}`
          : '';
      parts.push(
        `${alias}."${spec[1]}" ${direction.toUpperCase()}${nulls}`,
      );
    }
  }
  return parts;
}

/** Resolve select/include tree into scalar fields + relation loads. */
interface Shape {
  scalars?: string[];
  relations: Array<{ rel: LaneDRelation; args: Row }>;
  countRelations: string[];
}

function shapeOf(name: string, args: Row): Shape {
  const relations: Shape['relations'] = [];
  const countRelations: string[] = [];
  let scalars: string[] | undefined;
  const collect = (tree: Row | string[] | undefined, isSelect: boolean) => {
    if (!tree) return;
    if (Array.isArray(tree)) {
      // Internal array-form select (relation re-key fallback).
      scalars = [...tree];
      return;
    }
    if (isSelect) scalars = [];
    for (const [key, value] of Object.entries(tree)) {
      if (value === undefined || value === false) continue;
      if (key === '_count') {
        const sel = (value as Row)?.select as Row | undefined;
        if (sel)
          for (const [rk, rv] of Object.entries(sel))
            if (rv) countRelations.push(rk);
        continue;
      }
      const rel = relation(name, key);
      if (rel) {
        relations.push({
          rel,
          args: value === true ? {} : (value as Row),
        });
      } else if (isSelect) {
        field(name, key);
        scalars!.push(key);
      }
    }
  };
  if (args.select) collect(args.select as Row, true);
  else if (args.include) collect(args.include as Row, false);
  return { scalars, relations, countRelations };
}

async function loadRelations(
  ctx: Ctx,
  name: string,
  rows: Row[],
  shape: Shape,
): Promise<void> {
  for (const { rel, args } of shape.relations) {
    const [rname, target, isList, fk, ref, , invFk, invRef] = rel;
    if (!rows.length) continue;
    if (fk && ref) {
      // Many-to-one / one-to-one via FK on parent rows.
      const ids = [
        ...new Set(rows.map((r) => r[fk[0]]).filter((v) => v != null)),
      ];
      const byKey = new Map<unknown, Row>();
      if (ids.length) {
        const childRows = await selectRows(ctx, target, {
          ...args,
          where: {
            ...(args.where as Row | undefined),
            [ref[0]]: { in: ids },
          },
        });
        for (const c of childRows) byKey.set(c[ref[0]], c);
        // select may omit the ref field; re-key via raw select fallback
        if (childRows.length && childRows[0][ref[0]] === undefined) {
          const raw = await selectRows(ctx, target, {
            where: { [ref[0]]: { in: ids } },
            select: [ref[0]],
          });
          raw.forEach((r, i) => byKey.set(r[ref[0]], childRows[i]));
        }
      }
      for (const r of rows) r[rname] = byKey.get(r[fk[0]]) ?? null;
    } else if (invFk && invRef) {
      const ids = [
        ...new Set(rows.map((r) => r[invRef[0]]).filter((v) => v != null)),
      ];
      const grouped = new Map<unknown, Row[]>();
      if (ids.length) {
        const childArgs: Row = {
          ...args,
          where: {
            ...(args.where as Row | undefined),
            [invFk[0]]: { in: ids },
          },
        };
        // take applies per parent in Prisma; fetch unbounded then slice.
        const take = childArgs.take as number | undefined;
        delete childArgs.take;
        delete childArgs.skip;
        const childRows = await selectRows(ctx, target, childArgs, invFk[0]);
        for (const c of childRows) {
          const key = c[`__fk_${invFk[0]}`] ?? c[invFk[0]];
          delete c[`__fk_${invFk[0]}`];
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key)!.push(c);
        }
        if (take !== undefined)
          for (const [k, list] of grouped) grouped.set(k, list.slice(0, take));
      }
      for (const r of rows) {
        const list = grouped.get(r[invRef[0]]) ?? [];
        r[rname] = isList ? list : (list[0] ?? null);
      }
    } else {
      throw new Error(`Unsupported implicit relation load ${name}.${rname}`);
    }
  }
  for (const rname of shape.countRelations) {
    const rel = relation(name, rname);
    if (!rel || !rows.length) continue;
    const [, target, , , , , invFk, invRef] = rel;
    if (!invFk || !invRef) continue;
    const ids = rows.map((r) => r[invRef[0]]).filter((v) => v != null);
    const params: unknown[] = [];
    const tc = tenantCond(ctx, target, 'c', params);
    params.push(ids);
    const sql =
      `SELECT c."${field(target, invFk[0])[1]}" AS k, count(*)::text AS n ` +
      `FROM "${table(target)}" c WHERE ${tc ? `${tc} AND ` : ''}` +
      `c."${field(target, invFk[0])[1]}" = ANY($${params.length}) GROUP BY 1`;
    const counts = await run(ctx, sql, params);
    const byKey = new Map(counts.map((c) => [c.k, Number(c.n)]));
    for (const r of rows) {
      r._count = r._count ?? {};
      r._count[rname] = byKey.get(r[invRef[0]]) ?? 0;
    }
  }
}

async function selectRows(
  ctx: Ctx,
  name: string,
  args: Row,
  // FK field the caller groups by: select it even when the
  // caller's select omits it, then hand it back as __fk_<field>
  // so the returned rows keep exactly the selected shape.
  keepFkField?: string,
): Promise<Row[]> {
  const shape = shapeOf(name, args);
  const params: unknown[] = [];
  const where: string[] = [];
  const tc = tenantCond(ctx, name, 'a', params);
  if (tc) where.push(tc);
  where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
  // Cursor pagination: id cursor + skip (pos-analytics pattern).
  const cursor = args.cursor as Row | undefined;
  let skip = (args.skip as number | undefined) ?? 0;
  if (cursor) {
    const [ckey, cval] = Object.entries(cursor)[0];
    const order = orderBySql(name, 'a', args.orderBy);
    const desc = order.some((o) => o.includes(' DESC'));
    where.push(
      `a."${field(name, ckey)[1]}" ${desc ? '<=' : '>='} ${bind(params, field(name, ckey), cval)}`,
    );
  }
  const scalars = shape.scalars ? [...shape.scalars] : undefined;
  // Relation loads need FK/ref scalars even when select omits them.
  const extra: string[] = [];
  if (keepFkField) extra.push(keepFkField);
  for (const { rel } of shape.relations) {
    if (rel[3]) extra.push(rel[3][0]);
    if (rel[7]) extra.push(rel[7][0]);
  }
  for (const rname of shape.countRelations) {
    const rel = relation(name, rname);
    if (rel?.[7]) extra.push(rel[7][0]);
  }
  const selectFields = scalars
    ? [...new Set([...scalars, ...extra.filter((e) => fields(name).some((f) => f[0] === e))])]
    : undefined;
  let sql =
    `SELECT ${selectList(name, 'a', selectFields)} FROM "${table(name)}" a` +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '');
  const order = orderBySql(name, 'a', args.orderBy);
  if (order.length) sql += ` ORDER BY ${order.join(', ')}`;
  if (args.take !== undefined) {
    params.push(args.take);
    sql += ` LIMIT $${params.length}`;
  }
  if (skip) {
    params.push(skip);
    sql += ` OFFSET $${params.length}`;
  }
  const raw = await run(ctx, sql, params);
  const rows = raw.map((r) => mapRow(name, r, selectFields));
  await loadRelations(ctx, name, rows, shape);
  if (scalars) {
    const keep = new Set([
      ...scalars,
      ...shape.relations.map((r) => r.rel[0]),
      ...(shape.countRelations.length ? ['_count'] : []),
    ]);
    for (const r of rows) {
      for (const k of Object.keys(r)) {
        if (!keep.has(k)) {
          if (keepFkField && k === keepFkField) {
            r[`__fk_${k}`] = r[k];
          }
          delete r[k];
        }
      }
    }
  }
  return rows;
}

function prepareCreate(
  ctx: Ctx,
  name: string,
  data: Row,
): { scalars: Row; nested: Array<{ rel: LaneDRelation; value: unknown }> } {
  const scalars: Row = {};
  const nested: Array<{ rel: LaneDRelation; value: unknown }> = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const rel = relation(name, key);
    if (rel) {
      nested.push({ rel, value });
      continue;
    }
    field(name, key);
    scalars[key] = value;
  }
  for (const spec of fields(name)) {
    const [fname, , , , literalDefault] = spec;
    if (scalars[fname] !== undefined) continue;
    if (fname === 'tenantId') scalars[fname] = ctx.tenantId;
    else if (literalDefault === '@uuid' || literalDefault === '@cuid')
      scalars[fname] = randomUUID();
    else if (literalDefault === '@now' || literalDefault === '@updatedAt')
      scalars[fname] = new Date();
    else if (
      literalDefault !== undefined &&
      literalDefault !== '@dbgenerated' &&
      literalDefault !== '@autoincrement'
    )
      scalars[fname] = literalDefault;
  }
  return { scalars, nested };
}

async function insertRow(
  ctx: Ctx,
  name: string,
  data: Row,
  conflict?: { fields: string[]; update: Row },
): Promise<Row> {
  const { scalars, nested } = prepareCreate(ctx, name, data);
  // Relation connect/create on the FK side resolves before insert.
  for (const { rel, value } of nested) {
    const [, target, , fk, ref] = rel;
    if (!fk || !ref) continue;
    const v = value as Row;
    if (v.connect) {
      const where = v.connect as Row;
      scalars[fk[0]] = where[ref[0]] ?? where.id;
    } else if (v.create) {
      const created = await insertRow(ctx, target, v.create as Row);
      scalars[fk[0]] = created[ref[0]];
    } else if (v.connectOrCreate) {
      const coc = v.connectOrCreate as Row;
      const existing = await selectRows(ctx, target, {
        where: coc.where as Row,
        take: 1,
      });
      const row =
        existing[0] ?? (await insertRow(ctx, target, coc.create as Row));
      scalars[fk[0]] = row[ref[0]];
    }
  }
  const cols = fields(name).filter((f) => scalars[f[0]] !== undefined);
  const params: unknown[] = [];
  let sql =
    `INSERT INTO "${table(name)}" (${cols.map((f) => `"${f[1]}"`).join(', ')}) ` +
    `VALUES (${cols.map((f) => bind(params, f, scalars[f[0]])).join(', ')})`;
  if (conflict) {
    const targetCols = conflict.fields
      .map((f) => `"${field(name, f)[1]}"`)
      .join(', ');
    const update = { ...conflict.update };
    const sets = updateSets(ctx, name, update, params, true);
    sql += sets.length
      ? ` ON CONFLICT (${targetCols}) DO UPDATE SET ${sets.join(', ')}`
      : ` ON CONFLICT (${targetCols}) DO NOTHING`;
  }
  sql += ` RETURNING ${selectList(name, `"${table(name)}"`)}`;
  let rows = await run(ctx, sql, params);
  if (!rows.length && conflict) {
    // DO NOTHING: re-read the conflicting row.
    const where: Row = {};
    for (const f of conflict.fields) where[f] = scalars[f];
    rows = (await selectRows(ctx, name, { where, take: 1 })) as Row[];
    return rows[0];
  }
  const row = mapRow(name, rows[0]);
  // Nested creates on the inverse (list) side.
  for (const { rel, value } of nested) {
    const [, target, isList, fk, , , invFk, invRef] = rel;
    if (fk || !invFk || !invRef) continue;
    const v = value as Row;
    const creates = v.create
      ? Array.isArray(v.create)
        ? v.create
        : [v.create]
      : v.createMany?.data
        ? (v.createMany.data as Row[])
        : [];
    for (const child of creates as Row[]) {
      await insertRow(ctx, target, { ...child, [invFk[0]]: row[invRef[0]] });
    }
    if (v.connect) {
      const connects = Array.isArray(v.connect) ? v.connect : [v.connect];
      for (const c of connects as Row[]) {
        await updateRows(ctx, target, { where: c, data: { [invFk[0]]: row[invRef[0]] } }, false);
      }
    }
    void isList;
  }
  return row;
}

function updateSets(
  ctx: Ctx,
  name: string,
  data: Row,
  params: unknown[],
  forUpsert = false,
): string[] {
  const sets: string[] = [];
  const update: Row = { ...data };
  for (const [key, value] of Object.entries(update)) {
    if (value === undefined) continue;
    const rel = relation(name, key);
    if (rel) continue; // handled by caller for update(); skipped in upsert sets
    const spec = field(name, key);
    const col = `"${spec[1]}"`;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !(Decimal.isDecimal(value))
    ) {
      const v = value as Row;
      if ('set' in v) {
        sets.push(`${col} = ${bind(params, spec, v.set)}`);
        continue;
      }
      if ('increment' in v || 'decrement' in v || 'multiply' in v || 'divide' in v) {
        const [op, operand] =
          'increment' in v
            ? ['+', v.increment]
            : 'decrement' in v
              ? ['-', v.decrement]
              : 'multiply' in v
                ? ['*', v.multiply]
                : ['/', v.divide];
        sets.push(
          `${col} = ${col} ${op} ${bind(params, spec, operand)}`,
        );
        continue;
      }
      if ('push' in v) {
        sets.push(
          `${col} = ${col} || ${bind(params, spec, Array.isArray(v.push) ? v.push : [v.push])}`,
        );
        continue;
      }
    }
    sets.push(`${col} = ${bind(params, spec, value)}`);
  }
  if (
    !forUpsert &&
    fields(name).some((f) => f[0] === 'updatedAt') &&
    update.updatedAt === undefined
  ) {
    sets.push(
      `"${field(name, 'updatedAt')[1]}" = ${bind(params, field(name, 'updatedAt'), new Date())}`,
    );
  }
  if (
    forUpsert &&
    sets.length &&
    fields(name).some((f) => f[0] === 'updatedAt') &&
    update.updatedAt === undefined
  ) {
    sets.push(
      `"${field(name, 'updatedAt')[1]}" = ${bind(params, field(name, 'updatedAt'), new Date())}`,
    );
  }
  void ctx;
  return sets;
}

async function updateRows(
  ctx: Ctx,
  name: string,
  args: Row,
  requireOne: boolean,
): Promise<Row[]> {
  const data = (args.data ?? {}) as Row;
  // Relation connect/disconnect/set on FK side -> scalar FK.
  const scalarData: Row = { ...data };
  for (const [key, value] of Object.entries(data)) {
    const rel = relation(name, key);
    if (!rel) continue;
    delete scalarData[key];
    const [, , , fk, ref] = rel;
    if (fk && ref) {
      const v = value as Row;
      if (v.connect) scalarData[fk[0]] = (v.connect as Row)[ref[0]] ?? (v.connect as Row).id;
      else if (v.disconnect) scalarData[fk[0]] = null;
      else if (v.create) {
        const created = await insertRow(ctx, rel[1], v.create as Row);
        scalarData[fk[0]] = created[ref[0]];
      }
    }
  }
  const params: unknown[] = [];
  const sets = updateSets(ctx, name, scalarData, params);
  const where: string[] = [];
  const tc = tenantCond(ctx, name, `"${table(name)}"`, params);
  if (tc) where.push(tc);
  where.push(
    ...whereSql(ctx, name, `"${table(name)}"`, args.where as Row, params),
  );
  const sql =
    `UPDATE "${table(name)}" SET ${sets.join(', ')}` +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ` RETURNING ${selectList(name, `"${table(name)}"`)}`;
  const raw = await run(ctx, sql, params);
  if (requireOne && !raw.length)
    throw codedError('P2025', 'Record to update not found');
  const rows = raw.map((r) => mapRow(name, r));
  // Inverse-side nested writes (create/connect/set/deleteMany...).
  for (const [key, value] of Object.entries(data)) {
    const rel = relation(name, key);
    if (!rel || rel[3] || !rel[6] || !rel[7] || !rows.length) continue;
    const [, target, , , , , invFk, invRef] = rel;
    const v = value as Row;
    for (const row of rows) {
      if (v.create) {
        const creates = Array.isArray(v.create) ? v.create : [v.create];
        for (const child of creates as Row[])
          await insertRow(ctx, target, { ...child, [invFk[0]]: row[invRef[0]] });
      }
      if (v.createMany?.data)
        for (const child of v.createMany.data as Row[])
          await insertRow(ctx, target, { ...child, [invFk[0]]: row[invRef[0]] });
      if (v.connect) {
        const connects = Array.isArray(v.connect) ? v.connect : [v.connect];
        for (const c of connects as Row[])
          await updateRows(ctx, target, { where: c, data: { [invFk[0]]: row[invRef[0]] } }, false);
      }
      if (v.disconnect) {
        const discs = Array.isArray(v.disconnect) ? v.disconnect : [v.disconnect];
        for (const c of discs as Row[])
          await updateRows(ctx, target, { where: c, data: { [invFk[0]]: null } }, false);
      }
      if (v.deleteMany)
        await deleteRows(ctx, target, {
          where: { ...(v.deleteMany as Row), [invFk[0]]: row[invRef[0]] },
        });
      if (v.updateMany) {
        const ums = Array.isArray(v.updateMany) ? v.updateMany : [v.updateMany];
        for (const um of ums as Row[])
          await updateRows(ctx, target, {
            where: { ...(um.where as Row), [invFk[0]]: row[invRef[0]] },
            data: um.data as Row,
          }, false);
      }
    }
  }
  const shape = shapeOf(name, args);
  await loadRelations(ctx, name, rows, shape);
  if (shape.scalars) {
    const keep = new Set([
      ...shape.scalars,
      ...shape.relations.map((r) => r.rel[0]),
    ]);
    for (const r of rows)
      for (const k of Object.keys(r)) if (!keep.has(k)) delete r[k];
  }
  return rows;
}

async function deleteRows(ctx: Ctx, name: string, args: Row): Promise<Row[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  const tc = tenantCond(ctx, name, `"${table(name)}"`, params);
  if (tc) where.push(tc);
  where.push(
    ...whereSql(ctx, name, `"${table(name)}"`, args.where as Row, params),
  );
  const sql =
    `DELETE FROM "${table(name)}"` +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ` RETURNING ${selectList(name, `"${table(name)}"`)}`;
  const raw = await run(ctx, sql, params);
  return raw.map((r) => mapRow(name, r));
}

function aggregateSelect(
  name: string,
  args: Row,
  params: unknown[],
): { selects: string[]; shape: (row: Row) => Row } {
  void params;
  const selects: string[] = [];
  const kinds = ['_count', '_sum', '_avg', '_min', '_max'] as const;
  for (const kind of kinds) {
    const spec = args[kind];
    if (!spec) continue;
    if (spec === true) {
      selects.push(`count(*)::text AS "${kind}"`);
      continue;
    }
    for (const [fname, on] of Object.entries(spec as Row)) {
      if (!on) continue;
      if (fname === '_all') {
        selects.push(`count(*)::text AS "${kind}__all"`);
        continue;
      }
      const f = field(name, fname);
      const fn = kind.slice(1);
      selects.push(
        `${fn}(a."${f[1]}")::text AS "${kind}_${fname}"`,
      );
    }
  }
  const shape = (row: Row): Row => {
    const out: Row = {};
    for (const kind of kinds) {
      const spec = args[kind];
      if (!spec) continue;
      if (spec === true) {
        out[kind] = Number(row[kind] ?? 0);
        continue;
      }
      out[kind] = {};
      for (const [fname, on] of Object.entries(spec as Row)) {
        if (!on) continue;
        if (fname === '_all') {
          out[kind]._all = Number(row[`${kind}__all`] ?? 0);
          continue;
        }
        const raw = row[`${kind}_${fname}`];
        if (raw === null || raw === undefined) out[kind][fname] = null;
        else if (kind === '_count') out[kind][fname] = Number(raw);
        else out[kind][fname] = mapValue(field(name, fname), raw);
      }
    }
    return out;
  };
  return { selects, shape };
}

async function delegateCall(
  ctx: Ctx,
  name: string,
  method: string,
  args: Row,
): Promise<unknown> {
  switch (method) {
    case 'findMany':
      return selectRows(ctx, name, args);
    case 'findFirst':
    case 'findUnique': {
      const rows = await selectRows(ctx, name, { ...args, take: 1 });
      return rows[0] ?? null;
    }
    case 'findFirstOrThrow':
    case 'findUniqueOrThrow': {
      const rows = await selectRows(ctx, name, { ...args, take: 1 });
      if (!rows.length) throw codedError('P2025', 'Record not found');
      return rows[0];
    }
    case 'create': {
      const row = await insertRow(ctx, name, args.data as Row);
      const shape = shapeOf(name, args);
      await loadRelations(ctx, name, [row], shape);
      if (shape.scalars) {
        const keep = new Set([
          ...shape.scalars,
          ...shape.relations.map((r) => r.rel[0]),
        ]);
        for (const k of Object.keys(row)) if (!keep.has(k)) delete row[k];
      }
      return row;
    }
    case 'createMany': {
      const data = (args.data as Row[]) ?? [];
      let count = 0;
      for (const row of data) {
        try {
          await insertRow(ctx, name, row);
          count++;
        } catch (err) {
          if (!args.skipDuplicates) throw err;
        }
      }
      return { count };
    }
    case 'createManyAndReturn': {
      const data = (args.data as Row[]) ?? [];
      const out: Row[] = [];
      for (const row of data) out.push(await insertRow(ctx, name, row));
      return out;
    }
    case 'update': {
      const rows = await updateRows(ctx, name, args, true);
      return rows[0];
    }
    case 'updateMany': {
      const rows = await updateRows(ctx, name, args, false);
      return { count: rows.length };
    }
    case 'upsert': {
      const where = (args.where ?? {}) as Row;
      // Conflict target: composite-key object or flat unique fields.
      let conflictFields: string[] = [];
      const entries = Object.entries(where);
      if (
        entries.length === 1 &&
        entries[0][1] &&
        typeof entries[0][1] === 'object' &&
        !(entries[0][1] instanceof Date)
      ) {
        conflictFields = Object.keys(entries[0][1] as Row);
      } else {
        conflictFields = entries.map(([k]) => k);
      }
      const create = { ...(args.create as Row) };
      // Fill conflict fields from where when create omits them.
      const flatWhere: Row =
        entries.length === 1 &&
        entries[0][1] &&
        typeof entries[0][1] === 'object'
          ? (entries[0][1] as Row)
          : where;
      for (const f of conflictFields)
        if (create[f] === undefined && flatWhere[f] !== undefined)
          create[f] = flatWhere[f];
      const row = await insertRow(ctx, name, create, {
        fields: conflictFields,
        update: (args.update ?? {}) as Row,
      });
      const shape = shapeOf(name, args);
      await loadRelations(ctx, name, [row], shape);
      return row;
    }
    case 'delete': {
      const rows = await deleteRows(ctx, name, args);
      if (!rows.length) throw codedError('P2025', 'Record to delete not found');
      return rows[0];
    }
    case 'deleteMany': {
      const rows = await deleteRows(ctx, name, args);
      return { count: rows.length };
    }
    case 'count': {
      if (args.select) {
        const out: Row = {};
        for (const [fname, on] of Object.entries(args.select as Row)) {
          if (!on) continue;
          const params: unknown[] = [];
          const where: string[] = [];
          const tc = tenantCond(ctx, name, 'a', params);
          if (tc) where.push(tc);
          where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
          const col =
            fname === '_all' ? '*' : `a."${field(name, fname)[1]}"`;
          const rows = await run(
            ctx,
            `SELECT count(${col})::text AS n FROM "${table(name)}" a` +
              (where.length ? ` WHERE ${where.join(' AND ')}` : ''),
            params,
          );
          out[fname] = Number(rows[0]?.n ?? 0);
        }
        return out;
      }
      const params: unknown[] = [];
      const where: string[] = [];
      const tc = tenantCond(ctx, name, 'a', params);
      if (tc) where.push(tc);
      where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
      const rows = await run(
        ctx,
        `SELECT count(*)::text AS n FROM "${table(name)}" a` +
          (where.length ? ` WHERE ${where.join(' AND ')}` : ''),
        params,
      );
      return Number(rows[0]?.n ?? 0);
    }
    case 'aggregate': {
      const params: unknown[] = [];
      const where: string[] = [];
      const tc = tenantCond(ctx, name, 'a', params);
      if (tc) where.push(tc);
      where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
      const { selects, shape } = aggregateSelect(name, args, params);
      const rows = await run(
        ctx,
        `SELECT ${selects.join(', ')} FROM "${table(name)}" a` +
          (where.length ? ` WHERE ${where.join(' AND ')}` : ''),
        params,
      );
      return shape(rows[0] ?? {});
    }
    case 'groupBy': {
      const by = (Array.isArray(args.by) ? args.by : [args.by]) as string[];
      const params: unknown[] = [];
      const where: string[] = [];
      const tc = tenantCond(ctx, name, 'a', params);
      if (tc) where.push(tc);
      where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
      const { selects, shape } = aggregateSelect(name, args, params);
      const bySelects = by.map((b) => {
        const f = field(name, b);
        return f[2] === 'decimal' || f[2] === 'dateOnly' || f[2] === 'enum'
          ? `a."${f[1]}"::text AS "${b}"`
          : f[2] === 'date'
            ? `(a."${f[1]}" AT TIME ZONE 'UTC') AS "${b}"`
            : `a."${f[1]}" AS "${b}"`;
      });
      const groupCols = by.map((b) => `a."${field(name, b)[1]}"`).join(', ');
      let sql =
        `SELECT ${[...bySelects, ...selects].join(', ')} FROM "${table(name)}" a` +
        (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
        ` GROUP BY ${groupCols}`;
      if (args.having) {
        const having = whereSql(ctx, name, 'a', args.having as Row, params);
        // Prisma having references aggregate aliases; lane-D callers do
        // not use it — surface loudly rather than silently mis-filter.
        if (having.length)
          throw new Error(`Unsupported groupBy having on ${name}`);
      }
      const order = orderBySql(name, 'a', args.orderBy);
      if (order.length) sql += ` ORDER BY ${order.join(', ')}`;
      if (args.take !== undefined) {
        params.push(args.take);
        sql += ` LIMIT $${params.length}`;
      }
      if (args.skip) {
        params.push(args.skip);
        sql += ` OFFSET $${params.length}`;
      }
      const rows = await run(ctx, sql, params);
      return rows.map((r) => {
        const out: Row = {};
        for (const b of by) out[b] = mapValue(field(name, b), r[b]);
        return { ...out, ...shape(r) };
      });
    }
    default:
      throw new Error(`Unsupported lane-D pinned delegate ${name}.${method}`);
  }
}

const READ_METHODS = new Set([
  'findMany',
  'findFirst',
  'findUnique',
  'findFirstOrThrow',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

function currentTenantId(): string | undefined {
  // Partial tenant-context mocks in unit specs may omit the getter.
  return typeof getTenantContext === 'function'
    ? getTenantContext()?.tenantId
    : undefined;
}

function resolveTenantId(explicit?: string): string {
  const tenantId =
    explicit || currentTenantId() || process.env.DEFAULT_TENANT_ID;
  if (!tenantId || !UUID_RE.test(tenantId)) {
    throw new Error(
      'Tenant context is required (no tenant in context and no DEFAULT_TENANT_ID configured)',
    );
  }
  return tenantId;
}

export interface LaneDPinnedClient {
  [delegate: string]: any;
  // Explicit members: an index signature alone does not satisfy
  // named-property interfaces (ProfileReader, PermissionsLoaderClient,
  // ResponseTimeStatsExecutor), and untyped (any) members reject
  // explicit type arguments ($queryRawUnsafe<T> in tenant-data).
  $queryRawUnsafe<T = any>(sql: string, ...params: unknown[]): Promise<T>;
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number>;
  $queryRaw<T = any>(sql: unknown, ...values: unknown[]): Promise<T>;
  $executeRaw(sql: unknown, ...values: unknown[]): Promise<number>;
  $transaction<T>(
    fn: (tx: any) => Promise<T>,
    options?: unknown,
  ): Promise<T>;
  $transaction<T>(operations: Promise<T>[]): Promise<T[]>;
  // Optional: a Prisma TransactionClient is also passed where a
  // LaneDPinnedClient is expected (tx legs), and it lacks these.
  isRestoreWriteBlocked?(): Promise<boolean>;
  rawSystemQuery?(text: string): Promise<any>;
  rawQuery?(text: string): Promise<any>;
  // Delegate-shaped (any): named so structural readers
  // (ProfileReader/PermissionsLoaderClient) are satisfied, without
  // narrowing the delegate surface callers already use.
  userProfile: any;
  userPermissionOverride: any;
  employee: any;
}

/**
 * Build the pinned delegate client. `database` wired (production)
 * => SQL only. `database` undefined (unit construction) => the
 * injected Prisma double is returned unchanged so existing specs
 * keep exercising their mocks; a Drizzle error never falls back.
 */
export function laneDPinned(
  database: DatabaseService | undefined,
  fallback: unknown,
): LaneDPinnedClient {
  if (!database) return fallback as LaneDPinnedClient;

  const makeClient = (boundTx?: Tx, boundTenant?: string): LaneDPinnedClient => {
    const call = async (
      name: string,
      method: string,
      args: Row,
    ): Promise<unknown> => {
      if (boundTx && boundTenant) {
        return delegateCall(
          { tx: boundTx, tenantId: boundTenant, aliasSeq: { n: 0 } },
          name,
          method,
          args,
        );
      }
      const tenantId = resolveTenantId();
      const options = READ_METHODS.has(method) ? READ_OPTIONS : WRITE_OPTIONS;
      return database.withTenant(
        tenantId,
        (tx) =>
          delegateCall(
            { tx: tx as Tx, tenantId, aliasSeq: { n: 0 } },
            name,
            method,
            args,
          ),
        options,
      );
    };

    const raw = async (
      text: string,
      params: unknown[],
      execute: boolean,
    ): Promise<unknown> => {
      const runRaw = async (tx: Tx): Promise<unknown> => {
        let sql = text;
        if (
          execute &&
          /^\s*(DELETE|UPDATE|INSERT)\b/i.test(sql) &&
          !/\bRETURNING\b/i.test(sql)
        ) {
          sql = `${sql.replace(/;\s*$/, '')} RETURNING 1`;
        }
        try {
          const rows = await tx.query(sql, params);
          return execute ? rows.length : rows;
        } catch (err) {
          return rethrowPg(err);
        }
      };
      if (boundTx) return runRaw(boundTx);
      const contextTenant = currentTenantId();
      const paramTenant =
        typeof params[0] === 'string' && UUID_RE.test(params[0])
          ? (params[0] as string)
          : undefined;
      const tenantId = contextTenant || paramTenant || process.env.DEFAULT_TENANT_ID;
      if (tenantId && UUID_RE.test(tenantId)) {
        return database.withTenant(tenantId, (tx) => runRaw(tx as Tx), {
          accessMode: execute ? 'read-write' : 'read-only',
          operationClass: execute ? 'write' : 'read',
        });
      }
      if (execute) {
        throw new Error(
          'Tenant context is required for raw write (no tenant in context)',
        );
      }
      // Catalog-only SELECT (provisioning table discovery).
      return database.withSystemLookup('tenant-status-check', (tx) =>
        runRaw(tx as Tx),
      );
    };

    const tagged =
      (execute: boolean) =>
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        let text = strings[0];
        values.forEach((v, i) => {
          text += `$${i + 1}${strings[i + 1]}`;
        });
        return raw(text, values, execute);
      };

    const client: Row = {
      $transaction: async (arg: unknown, _options?: unknown) => {
        if (boundTx && boundTenant) {
          // Already inside a pinned tx: reuse it (savepoint semantics
          // are DatabaseService nesting's job for withTenant callers).
          if (typeof arg === 'function')
            return (arg as (tx: LaneDPinnedClient) => Promise<unknown>)(
              makeClient(boundTx, boundTenant),
            );
          return Promise.all(arg as Promise<unknown>[]);
        }
        const tenantId = resolveTenantId();
        return database.withTenant(
          tenantId,
          async (tx) => {
            const txClient = makeClient(tx as Tx, tenantId);
            if (typeof arg === 'function')
              return (arg as (tx: LaneDPinnedClient) => Promise<unknown>)(
                txClient,
              );
            return Promise.all(arg as Promise<unknown>[]);
          },
          WRITE_OPTIONS,
        );
      },
      $queryRawUnsafe: (text: string, ...params: unknown[]) =>
        raw(text, params, false),
      $executeRawUnsafe: (text: string, ...params: unknown[]) =>
        raw(text, params, true),
      $queryRaw: tagged(false),
      $executeRaw: tagged(true),
      isRestoreWriteBlocked: () => database.isRestoreWriteBlocked(),
      rawSystemQuery: async (text: string) => {
        if (boundTx) return boundTx.query(text, []);
        return database.withSystemLookup('tenant-status-check', (tx) =>
          (tx as Tx).query(text, []),
        );
      },
      rawQuery: (text: string) => raw(text, [], false),
    };

    return new Proxy(client, {
      get(target, prop) {
        if (typeof prop !== 'string') return (target as any)[prop];
        if (prop in target) return target[prop];
        const modelName = delegateToModel.get(prop);
        if (!modelName) return undefined;
        return new Proxy(
          {},
          {
            get(_t, method) {
              if (typeof method !== 'string') return undefined;
              return (args: Row = {}) => call(modelName, method, args ?? {});
            },
          },
        );
      },
    }) as LaneDPinnedClient;
  };

  return makeClient();
}
