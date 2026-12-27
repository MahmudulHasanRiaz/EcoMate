/**
 * Generic Prisma-delegate -> SQL client over a caller-owned `pg` Pool.
 *
 * Prisma-removal chunk F: seeds / backfill / e2e / migration scripts keep
 * their existing delegate call sites (`prisma.product.upsert(...)`,
 * `tx.order.update(...)`, `$queryRaw`, `$transaction`, ...) and only swap
 * client construction. The delegate surface is translated to parameterized
 * pure SQL from generated model metadata (see pg-delegate-metadata.ts),
 * adapting the proven lane-D pinned repository
 * (apps/backend/src/common/lane-d-pinned-drizzle.repository.ts) with two
 * deliberate differences:
 *
 * 1. NO forced tenant predicate and NO tenant-context requirement. The
 *    pinned client scopes every statement to the validated tenant; seed /
 *    backfill / migration scripts are operator tools that legitimately run
 *    cross-tenant or pre-tenant, exactly as they did under PrismaClient.
 *    A `tenantId` the script does not set is left out of the INSERT so the
 *    column's dbgenerated default (`current_setting('app.tenant_id')`)
 *    applies, byte-for-byte the Prisma behaviour. RLS therefore behaves
 *    exactly as it did for the Prisma scripts on the same connection role.
 * 2. Self-contained: no Nest / DatabaseService / src imports, so the file
 *    ships wherever the script ships (backend + platform-api `prisma/`
 *    COPY, auth-service `scripts/` COPY in the migration-runner image).
 *
 * Semantics preserved from Prisma for the surface the scripts use:
 * - upsert = INSERT ... ON CONFLICT (<where fields>) DO UPDATE / DO
 *   NOTHING (empty update), re-reading the row on DO NOTHING. When the
 *   where is only part of a compound unique (seed scripts key Warehouse/
 *   Category/Attribute/... on slug/name alone against
 *   @@unique([tenantId, slug])), ON CONFLICT cannot infer an arbiter, so
 *   it falls back to Prisma's own select-then-write: select by the where,
 *   update that row, else insert (same race window Prisma had). Nested
 *   creates in the create branch run only when the row was inserted
 *   (xmax check), never on the conflict-update path.
 * - Client-side defaults Prisma applied are applied here too: uuid(),
 *   now()/@updatedAt, literal defaults. dbgenerated/autoincrement are
 *   left to the database.
 * - DECIMAL reads as a Decimal, writes bind ::numeric (auth schema has
 *   no Decimal fields; see the minimal Decimal below). TIMESTAMP(3) is naive-UTC in the DB: bound from ISO via
 *   timestamptz AT TIME ZONE 'UTC', read back as an explicit UTC ISO
 *   string -> Date, so the Node process timezone cannot shift values.
 *   @db.Date reads as UTC-midnight Date. Enums map client<->db labels
 *   (@map) and bind with an explicit cast. JSON binds ::jsonb, scalar
 *   lists bind as pg arrays.
 * - Errors carry Prisma codes where scripts branch on them:
 *   23505 -> P2002, 23503 -> P2003, 23502 -> P2011, missing-row
 *   update/delete/findUniqueOrThrow -> P2025 (original pg error as cause).
 * - $transaction(fn) runs fn on ONE pooled client inside BEGIN/COMMIT
 *   (ROLLBACK + rethrow on error). $transaction([...]) runs the already
 *   created promises sequentially, as the pinned client does; prefer the
 *   callback form (array-form legs start before BEGIN).
 * - $disconnect() is a no-op: the Pool is caller-owned and every script
 *   already ends it itself.
 *
 * Fail-loud, never silent: an unknown delegate/model/field/operator, a
 * nested write shape outside create/createMany/connect/connectOrCreate/
 * disconnect/deleteMany/updateMany, negative take, or groupBy having
 * throws instead of approximating. Metadata covers the models the
 * converted scripts use plus the relation targets they load; regenerate
 * pg-delegate-metadata.ts (header has the command) when a script starts
 * using another model.
 *
 * No session state is touched: date binds/selects carry explicit UTC
 * conversion, so neither the DB session timezone nor the Node process
 * timezone can shift values, and raw SQL on the same pool is unaffected.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
// The auth schema has no Decimal fields and neither auth-service nor
// migration-runner depends on bignumber.js, so this copy carries a
// minimal string-backed Decimal: isDecimal() guards in the delegate
// translation work, and a Decimal value would round-trip via String().
// If a Decimal column is ever added to the auth schema, swap this for
// the bignumber.js variant in apps/backend/prisma/pg-delegate-client.ts.
class PgDecimal {
  private readonly v: string;
  constructor(v: unknown) {
    this.v = String(v);
  }
  toString(): string {
    return this.v;
  }
  toJSON(): string {
    return this.v;
  }
  valueOf(): string {
    return this.v;
  }
  toNumber(): number {
    return Number(this.v);
  }
  toFixed(dp?: number): string {
    return Number(this.v).toFixed(dp);
  }
}
const Decimal = Object.assign(PgDecimal, {
  isDecimal: (v: unknown): boolean => v instanceof PgDecimal,
});

type Row = Record<string, any>;

/** field -> [name, column, kind, enumType?, literalDefault?] */
export type PgDelegateField = readonly [
  string,
  string,
  string,
  (string | null)?,
  unknown?,
];
/** relation -> [name, target, isList, fkFields, refFields, relName, inverseFkFields?, inverseRefFields?] */
export type PgDelegateRelation = readonly [
  string,
  string,
  number,
  (readonly string[] | null)?,
  (readonly string[] | null)?,
  (string | null)?,
  (readonly string[] | null)?,
  (readonly string[] | null)?,
];
/** model -> [table, fields, relations, uniques] */
export type PgDelegateModel = readonly [
  string,
  readonly PgDelegateField[],
  readonly PgDelegateRelation[],
  readonly (readonly string[])[],
];
export interface PgDelegateMetadata {
  models: Record<string, PgDelegateModel>;
  enumDbValues: Record<string, Record<string, string>>;
}

export interface PgDelegateClient {
  [delegate: string]: any;
  $transaction<T>(fn: (tx: PgDelegateClient) => Promise<T>): Promise<T>;
  $transaction<T>(operations: Promise<T>[]): Promise<T[]>;
  $queryRaw<T = any>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T>;
  $queryRawUnsafe<T = any>(sql: string, ...params: unknown[]): Promise<T>;
  $executeRaw(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number>;
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number>;
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
}

interface Ctx {
  query(text: string, params?: unknown[]): Promise<Row[]>;
  aliasSeq: { n: number };
}

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function rethrowPg(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505')
    throw codedError('P2002', 'Unique constraint failed', err);
  if (code === '23503')
    throw codedError('P2003', 'Foreign key constraint failed', err);
  if (code === '23502')
    throw codedError('P2011', 'Null constraint violation', err);
  throw err;
}

export function createPgDelegateClient(
  pool: Pool,
  metadata: PgDelegateMetadata,
): PgDelegateClient {
  const MODELS = metadata.models;
  const ENUM_DB_VALUES = metadata.enumDbValues;
  const delegateToModel = new Map<string, string>();
  for (const name of Object.keys(MODELS)) {
    delegateToModel.set(name[0].toLowerCase() + name.slice(1), name);
  }

  function model(name: string): PgDelegateModel {
    const m = MODELS[name];
    if (!m)
      throw new Error(
        `Unknown pg-delegate model ${name} — regenerate pg-delegate-metadata.ts including it`,
      );
    return m;
  }
  function fields(name: string): readonly PgDelegateField[] {
    return model(name)[1];
  }
  function field(name: string, fname: string): PgDelegateField {
    const f = fields(name).find((x) => x[0] === fname);
    if (!f) throw new Error(`Unknown field ${name}.${fname}`);
    return f;
  }
  function relation(
    name: string,
    rname: string,
  ): PgDelegateRelation | undefined {
    return model(name)[2].find((x) => x[0] === rname);
  }
  function table(name: string): string {
    return model(name)[0];
  }

  function enumDbValue(
    enumType: string | null | undefined,
    value: unknown,
  ): string {
    const map = enumType ? ENUM_DB_VALUES[enumType] : undefined;
    return map?.[String(value)] ?? String(value);
  }
  function enumClientValue(
    enumType: string | null | undefined,
    value: unknown,
  ): unknown {
    const map = enumType ? ENUM_DB_VALUES[enumType] : undefined;
    if (!map) return value;
    for (const [client, db] of Object.entries(map))
      if (db === value) return client;
    return value;
  }

  /** Bind one scalar value by field kind; returns placeholder SQL. */
  function bindScalar(
    params: unknown[],
    kind: string,
    enumType: string | null | undefined,
    value: unknown,
  ): string {
    if (value === null || value === undefined) {
      params.push(null);
      const p = `$${params.length}`;
      if (kind === 'decimal') return `${p}::numeric`;
      if (kind === 'date')
        return `(${p}::timestamptz AT TIME ZONE 'UTC')`;
      if (kind === 'datetz') return `${p}::timestamptz`;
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
    if (kind === 'datetz') {
      params.push(value instanceof Date ? value.toISOString() : String(value));
      return `$${params.length}::timestamptz`;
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

  function bind(
    params: unknown[],
    spec: PgDelegateField,
    value: unknown,
  ): string {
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
        if (kind === 'decimal')
          return `${alias}."${col}"::text AS "${fname}"`;
        if (kind === 'date')
          // Naive-UTC column -> explicit UTC ISO text (process-TZ proof).
          return `to_char(${alias}."${col}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${fname}"`;
        if (kind === 'datetz')
          return `to_char(${alias}."${col}" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${fname}"`;
        if (kind === 'dateOnly' || kind === 'enum')
          return `${alias}."${col}"::text AS "${fname}"`;
        if (kind === 'bigint') return `${alias}."${col}"::text AS "${fname}"`;
        if (kind === 'list:enum')
          return `${alias}."${col}"::text[] AS "${fname}"`;
        return `${alias}."${col}" AS "${fname}"`;
      })
      .join(', ');
  }

  function mapValue(spec: PgDelegateField, v: unknown): unknown {
    const kind = spec[2];
    if (v === null || v === undefined) return null;
    if (kind === 'decimal') return new Decimal(String(v));
    if (kind === 'date' || kind === 'datetz')
      return v instanceof Date ? v : new Date(v as string);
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

  async function run(
    ctx: Ctx,
    sql: string,
    params: unknown[],
  ): Promise<Row[]> {
    try {
      return await ctx.query(sql, params);
    } catch (err) {
      return rethrowPg(err);
    }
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
    rel: PgDelegateRelation,
    value: unknown,
    params: unknown[],
  ): string {
    const [, target, isList, fk, ref, , invFk, invRef] = rel;
    const sub = `r${ctx.aliasSeq.n++}`;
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
      throw new Error(
        `Unsupported implicit relation filter ${name}.${rel[0]}`,
      );
    }
    const exists = (conds: string[]) =>
      `EXISTS (SELECT 1 FROM "${table(target)}" ${sub} WHERE ${join}` +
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
        return inner.length
          ? `NOT ${exists([`NOT (${inner.join(' AND ')})`])}`
          : 'TRUE';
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

  const WHERE_OPERATORS = new Set([
    'equals', 'not', 'in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'contains',
    'startsWith', 'endsWith', 'mode', 'has', 'hasEvery', 'hasSome',
    'isEmpty', 'path', 'string_contains', 'array_contains', 'equalsJson',
  ]);

  function fieldWhereSql(
    ctx: Ctx,
    name: string,
    alias: string,
    spec: PgDelegateField,
    value: unknown,
    params: unknown[],
  ): string[] {
    const col = `${alias}."${spec[1]}"`;
    const kind = spec[2];
    if (value === null) return [`${col} IS NULL`];
    const isOpObject =
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !(value instanceof Date) &&
      !Decimal.isDecimal(value) &&
      // Plain JSON object/array value = equality, not an operator bag.
      !(kind === 'json' &&
        !Object.keys(value as Row).some((k) => WHERE_OPERATORS.has(k)));
    if (!isOpObject) {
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
          if (operand === null) parts.push(`${col} IS NULL`);
          else if (mode) {
            params.push(String(operand));
            parts.push(`lower(${col}::text) = lower($${params.length})`);
          } else parts.push(`${col} = ${bind(params, spec, operand)}`);
          break;
        case 'not':
          if (operand === null) parts.push(`${col} IS NOT NULL`);
          else if (
            operand &&
            typeof operand === 'object' &&
            !(operand instanceof Date) &&
            !Array.isArray(operand) &&
            !Decimal.isDecimal(operand)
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
          const path = (operand as string[])
            .map((p) => `'${String(p).replace(/'/g, "''")}'`)
            .join(', ');
          const jsonCol = `(${col} #>> ARRAY[${path}])`;
          for (const [jop, jval] of Object.entries(v)) {
            if (jop === 'path' || jop === 'mode' || jval === undefined)
              continue;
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
            } else
              throw new Error(
                `Unsupported JSON path operator ${name}.${spec[0]}.${jop}`,
              );
          }
          break;
        }
        case 'equalsJson':
          parts.push(`${col} = ${bind(params, spec, operand)}`);
          break;
        case 'string_contains':
          // Only valid alongside `path` (handled there); standalone is a
          // Prisma JSON filter without path — fail loud.
          if (!('path' in v))
            throw new Error(
              `Unsupported where operator ${name}.${spec[0]}.string_contains without path`,
            );
          break;
        case 'array_contains':
          parts.push(`${col} @> ${bind(params, spec, operand)}`);
          break;
        default:
          throw new Error(
            `Unsupported where operator ${name}.${spec[0]}.${op}`,
          );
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
    relations: Array<{ rel: PgDelegateRelation; args: Row }>;
    countRelations: string[];
  }

  function shapeOf(name: string, args: Row): Shape {
    const relations: Shape['relations'] = [];
    const countRelations: string[] = [];
    let scalars: string[] | undefined;
    const collect = (tree: Row | string[] | undefined, isSelect: boolean) => {
      if (!tree) return;
      if (Array.isArray(tree)) {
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
        } else {
          throw new Error(`Unknown include ${name}.${key}`);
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
            for (const [k, list] of grouped)
              grouped.set(k, list.slice(0, take));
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
      if (!invFk || !invRef)
        throw new Error(`Unsupported _count relation ${name}.${rname}`);
      const ids = rows.map((r) => r[invRef[0]]).filter((v) => v != null);
      const params: unknown[] = [ids];
      const sql =
        `SELECT c."${field(target, invFk[0])[1]}" AS k, count(*)::text AS n ` +
        `FROM "${table(target)}" c WHERE ` +
        `c."${field(target, invFk[0])[1]}" = ANY($1) GROUP BY 1`;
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
    keepFkField?: string,
  ): Promise<Row[]> {
    if (typeof args.take === 'number' && args.take < 0)
      throw new Error(`Unsupported negative take on ${name}`);
    const shape = shapeOf(name, args);
    const params: unknown[] = [];
    const where: string[] = [];
    where.push(...whereSql(ctx, name, 'a', args.where as Row, params));
    const cursor = args.cursor as Row | undefined;
    const skip = (args.skip as number | undefined) ?? 0;
    if (cursor) {
      const [ckey, cval] = Object.entries(cursor)[0];
      const order = orderBySql(name, 'a', args.orderBy);
      const desc = order.some((o) => o.includes(' DESC'));
      where.push(
        `a."${field(name, ckey)[1]}" ${desc ? '<=' : '>='} ${bind(params, field(name, ckey), cval)}`,
      );
    }
    const scalars = shape.scalars ? [...shape.scalars] : undefined;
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
      ? [
          ...new Set([
            ...scalars,
            ...extra.filter((e) => fields(name).some((f) => f[0] === e)),
          ]),
        ]
      : undefined;
    const distinct = args.distinct
      ? ((Array.isArray(args.distinct)
          ? args.distinct
          : [args.distinct]) as string[])
      : undefined;
    let sql =
      `SELECT ${distinct ? `DISTINCT ON (${distinct.map((d) => `a."${field(name, d)[1]}"`).join(', ')}) ` : ''}` +
      `${selectList(name, 'a', selectFields)} FROM "${table(name)}" a` +
      (where.length ? ` WHERE ${where.join(' AND ')}` : '');
    let order = orderBySql(name, 'a', args.orderBy);
    if (distinct) {
      // DISTINCT ON requires the distinct columns to lead ORDER BY.
      const lead = distinct.map((d) => `a."${field(name, d)[1]}" ASC`);
      order = [...lead, ...order.filter((o) => !lead.some((l) => o.startsWith(l.slice(0, -4))))];
    }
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
    name: string,
    data: Row,
  ): {
    scalars: Row;
    nested: Array<{ rel: PgDelegateRelation; value: unknown }>;
  } {
    const scalars: Row = {};
    const nested: Array<{ rel: PgDelegateRelation; value: unknown }> = [];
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
      // tenantId / dbgenerated / autoincrement: omit so the DB default
      // fires, exactly as Prisma omitted them.
      if (literalDefault === '@uuid' || literalDefault === '@cuid')
        scalars[fname] = randomUUID();
      else if (literalDefault === '@now' || literalDefault === '@updatedAt')
        scalars[fname] = new Date();
      else if (
        literalDefault !== undefined &&
        literalDefault !== '@dbgenerated' &&
        literalDefault !== '@autoincrement'
      )
        scalars[fname] =
          literalDefault && typeof literalDefault === 'object'
            ? JSON.parse(JSON.stringify(literalDefault))
            : literalDefault;
    }
    return { scalars, nested };
  }

  const NESTED_WRITE_KEYS = new Set([
    'create', 'createMany', 'connect', 'connectOrCreate', 'disconnect',
    'deleteMany', 'updateMany', 'set',
  ]);

  function assertNestedKeys(name: string, relName: string, value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const k of Object.keys(value as Row)) {
      if (!NESTED_WRITE_KEYS.has(k))
        throw new Error(
          `Unsupported nested write ${name}.${relName}.${k} in pg-delegate client`,
        );
    }
  }

  async function resolveConnect(
    ctx: Ctx,
    target: string,
    refField: string,
    where: Row,
  ): Promise<unknown> {
    if (where[refField] !== undefined) return where[refField];
    const rows = await selectRows(ctx, target, { where, take: 1 });
    if (!rows.length)
      throw codedError(
        'P2025',
        `Record to connect not found on ${target}`,
      );
    return rows[0][refField];
  }

  async function insertRow(
    ctx: Ctx,
    name: string,
    data: Row,
    conflict?: { fields: string[]; update: Row },
    skipDuplicates = false,
  ): Promise<Row | null> {
    const { scalars, nested } = prepareCreate(name, data);
    for (const { rel, value } of nested) {
      assertNestedKeys(name, rel[0], value);
      const [, target, , fk, ref] = rel;
      if (!fk || !ref) continue;
      const v = value as Row;
      if (v.connect) {
        scalars[fk[0]] = await resolveConnect(
          ctx,
          target,
          ref[0],
          v.connect as Row,
        );
      } else if (v.create) {
        const created = await insertRow(ctx, target, v.create as Row);
        scalars[fk[0]] = created![ref[0]];
      } else if (v.connectOrCreate) {
        const coc = v.connectOrCreate as Row;
        const existing = await selectRows(ctx, target, {
          where: coc.where as Row,
          take: 1,
        });
        const row =
          existing[0] ?? (await insertRow(ctx, target, coc.create as Row));
        scalars[fk[0]] = row![ref[0]];
      } else if (v.disconnect) {
        scalars[fk[0]] = null;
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
      const sets = updateSets(name, { ...conflict.update }, params, true);
      sql += sets.length
        ? ` ON CONFLICT (${targetCols}) DO UPDATE SET ${sets.join(', ')}`
        : ` ON CONFLICT (${targetCols}) DO NOTHING`;
    } else if (skipDuplicates) {
      sql += ' ON CONFLICT DO NOTHING';
    }
    sql +=
      ` RETURNING ${selectList(name, `"${table(name)}"`)}` +
      (conflict ? ', (xmax = 0) AS "__inserted"' : '');
    const rows = await run(ctx, sql, params);
    if (!rows.length) {
      if (skipDuplicates) return null;
      if (conflict) {
        const where: Row = {};
        for (const f of conflict.fields) where[f] = scalars[f];
        const existing = await selectRows(ctx, name, { where, take: 1 });
        if (!existing.length)
          throw codedError('P2025', `Upsert target row not found on ${name}`);
        return existing[0];
      }
      throw new Error(`INSERT on ${name} returned no row`);
    }
    const inserted = conflict ? rows[0]['__inserted'] === true : true;
    const row = mapRow(name, rows[0]);
    if (inserted) {
      // Nested creates on the inverse (list) side — insert path only.
      for (const { rel, value } of nested) {
        const [, target, , fk, , , invFk, invRef] = rel;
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
          await insertRow(ctx, target, {
            ...child,
            [invFk[0]]: row[invRef[0]],
          });
        }
        if (v.connect) {
          const connects = Array.isArray(v.connect) ? v.connect : [v.connect];
          for (const c of connects as Row[]) {
            await updateRows(
              ctx,
              target,
              { where: c, data: { [invFk[0]]: row[invRef[0]] } },
              false,
            );
          }
        }
        if (v.connectOrCreate) {
          const cocs = Array.isArray(v.connectOrCreate)
            ? v.connectOrCreate
            : [v.connectOrCreate];
          for (const coc of cocs as Row[]) {
            const existing = await selectRows(ctx, target, {
              where: coc.where as Row,
              take: 1,
            });
            if (existing.length) {
              await updateRows(
                ctx,
                target,
                {
                  where: coc.where as Row,
                  data: { [invFk[0]]: row[invRef[0]] },
                },
                false,
              );
            } else {
              await insertRow(ctx, target, {
                ...(coc.create as Row),
                [invFk[0]]: row[invRef[0]],
              });
            }
          }
        }
      }
    }
    return row;
  }

  function updateSets(
    name: string,
    data: Row,
    params: unknown[],
    forUpsert = false,
  ): string[] {
    const sets: string[] = [];
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const rel = relation(name, key);
      if (rel) {
        if (forUpsert)
          throw new Error(
            `Unsupported nested write in upsert update ${name}.${key}`,
          );
        continue; // handled by updateRows
      }
      const spec = field(name, key);
      const col = `"${spec[1]}"`;
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        !Decimal.isDecimal(value) &&
        !(spec[2] === 'json')
      ) {
        const v = value as Row;
        if ('set' in v) {
          sets.push(`${col} = ${bind(params, spec, v.set)}`);
          continue;
        }
        if (
          'increment' in v ||
          'decrement' in v ||
          'multiply' in v ||
          'divide' in v
        ) {
          const [op, operand] =
            'increment' in v
              ? ['+', v.increment]
              : 'decrement' in v
                ? ['-', v.decrement]
                : 'multiply' in v
                  ? ['*', v.multiply]
                  : ['/', v.divide];
          sets.push(`${col} = ${col} ${op} ${bind(params, spec, operand)}`);
          continue;
        }
        if ('push' in v) {
          sets.push(
            `${col} = ${col} || ${bind(params, spec, Array.isArray(v.push) ? v.push : [v.push])}`,
          );
          continue;
        }
        throw new Error(
          `Unsupported update operator ${name}.${key}: ${Object.keys(v).join(',')}`,
        );
      }
      sets.push(`${col} = ${bind(params, spec, value)}`);
    }
    if (
      fields(name).some((f) => f[0] === 'updatedAt') &&
      data.updatedAt === undefined &&
      (!forUpsert || sets.length)
    ) {
      sets.push(
        `"${field(name, 'updatedAt')[1]}" = ${bind(params, field(name, 'updatedAt'), new Date())}`,
      );
    }
    return sets;
  }

  async function updateRows(
    ctx: Ctx,
    name: string,
    args: Row,
    requireOne: boolean,
  ): Promise<Row[]> {
    const data = (args.data ?? {}) as Row;
    const scalarData: Row = { ...data };
    for (const [key, value] of Object.entries(data)) {
      const rel = relation(name, key);
      if (!rel) continue;
      assertNestedKeys(name, key, value);
      delete scalarData[key];
      const [, , , fk, ref] = rel;
      if (fk && ref) {
        const v = value as Row;
        if (v.connect)
          scalarData[fk[0]] = await resolveConnect(
            ctx,
            rel[1],
            ref[0],
            v.connect as Row,
          );
        else if (v.disconnect) scalarData[fk[0]] = null;
        else if (v.create) {
          const created = await insertRow(ctx, rel[1], v.create as Row);
          scalarData[fk[0]] = created![ref[0]];
        } else if (v.connectOrCreate) {
          const coc = v.connectOrCreate as Row;
          const existing = await selectRows(ctx, rel[1], {
            where: coc.where as Row,
            take: 1,
          });
          const row =
            existing[0] ??
            (await insertRow(ctx, rel[1], coc.create as Row));
          scalarData[fk[0]] = row![ref[0]];
        }
      }
    }
    const params: unknown[] = [];
    const sets = updateSets(name, scalarData, params);
    let rows: Row[];
    if (!sets.length) {
      rows = await selectRows(ctx, name, { where: args.where });
    } else {
      const where: string[] = [];
      where.push(
        ...whereSql(ctx, name, `"${table(name)}"`, args.where as Row, params),
      );
      const sql =
        `UPDATE "${table(name)}" SET ${sets.join(', ')}` +
        (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
        ` RETURNING ${selectList(name, `"${table(name)}"`)}`;
      const raw = await run(ctx, sql, params);
      rows = raw.map((r) => mapRow(name, r));
    }
    if (requireOne && !rows.length)
      throw codedError('P2025', 'Record to update not found');
    // Inverse-side nested writes.
    for (const [key, value] of Object.entries(data)) {
      const rel = relation(name, key);
      if (!rel || rel[3] || !rel[6] || !rel[7] || !rows.length) continue;
      const [, target, , , , , invFk, invRef] = rel;
      const v = value as Row;
      for (const row of rows) {
        if (v.create) {
          const creates = Array.isArray(v.create) ? v.create : [v.create];
          for (const child of creates as Row[])
            await insertRow(ctx, target, {
              ...child,
              [invFk[0]]: row[invRef[0]],
            });
        }
        if (v.createMany?.data)
          for (const child of v.createMany.data as Row[])
            await insertRow(ctx, target, {
              ...child,
              [invFk[0]]: row[invRef[0]],
            });
        if (v.connect) {
          const connects = Array.isArray(v.connect) ? v.connect : [v.connect];
          for (const c of connects as Row[])
            await updateRows(
              ctx,
              target,
              { where: c, data: { [invFk[0]]: row[invRef[0]] } },
              false,
            );
        }
        if (v.disconnect) {
          const discs = Array.isArray(v.disconnect)
            ? v.disconnect
            : [v.disconnect];
          for (const c of discs as Row[])
            await updateRows(
              ctx,
              target,
              { where: c, data: { [invFk[0]]: null } },
              false,
            );
        }
        if (v.set) {
          const setsList = Array.isArray(v.set) ? v.set : [v.set];
          await updateRows(
            ctx,
            target,
            {
              where: { [invFk[0]]: row[invRef[0]] },
              data: { [invFk[0]]: null },
            },
            false,
          );
          for (const c of setsList as Row[])
            await updateRows(
              ctx,
              target,
              { where: c, data: { [invFk[0]]: row[invRef[0]] } },
              false,
            );
        }
        if (v.deleteMany)
          await deleteRows(ctx, target, {
            where: {
              ...(v.deleteMany as Row),
              [invFk[0]]: row[invRef[0]],
            },
          });
        if (v.updateMany) {
          const ums = Array.isArray(v.updateMany)
            ? v.updateMany
            : [v.updateMany];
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

  async function deleteRows(
    ctx: Ctx,
    name: string,
    args: Row,
  ): Promise<Row[]> {
    const params: unknown[] = [];
    const where: string[] = [];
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
  ): { selects: string[]; shape: (row: Row) => Row } {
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
        const expr =
          f[2] === 'date'
            ? `to_char(${fn}(a."${f[1]}"), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
            : f[2] === 'datetz'
              ? `to_char(${fn}(a."${f[1]}") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
              : `${fn}(a."${f[1]}")::text`;
        selects.push(`${expr} AS "${kind}_${fname}"`);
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
          else if (['int', 'float'].includes(field(name, fname)[2]))
            out[kind][fname] = Number(raw);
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
        await loadRelations(ctx, name, [row!], shape);
        if (shape.scalars) {
          const keep = new Set([
            ...shape.scalars,
            ...shape.relations.map((r) => r.rel[0]),
          ]);
          for (const k of Object.keys(row!)) if (!keep.has(k)) delete row![k];
        }
        return row;
      }
      case 'createMany': {
        const data = (args.data as Row[]) ?? [];
        let count = 0;
        for (const row of data) {
          const inserted = await insertRow(
            ctx,
            name,
            row,
            undefined,
            args.skipDuplicates === true,
          );
          if (inserted) count++;
        }
        return { count };
      }
      case 'createManyAndReturn': {
        const data = (args.data as Row[]) ?? [];
        const out: Row[] = [];
        for (const row of data)
          out.push((await insertRow(ctx, name, row))!);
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
        const entries = Object.entries(where).filter(
          ([, v]) => v !== undefined,
        );
        let conflictFields: string[];
        let flatWhere: Row;
        if (
          entries.length === 1 &&
          entries[0][1] &&
          typeof entries[0][1] === 'object' &&
          !(entries[0][1] instanceof Date) &&
          !fields(name).some((f) => f[0] === entries[0][0])
        ) {
          // Composite unique key object: { tenantId_slug: { tenantId, slug } }
          flatWhere = entries[0][1] as Row;
          conflictFields = Object.keys(flatWhere);
        } else {
          flatWhere = where;
          conflictFields = entries.map(([k]) => k);
        }
        if (!conflictFields.length)
          throw new Error(`upsert on ${name} requires a unique where`);
        for (const f of conflictFields) field(name, f);
        const create = { ...(args.create as Row) };
        for (const f of conflictFields)
          if (create[f] === undefined && flatWhere[f] !== undefined)
            create[f] = flatWhere[f];
        // ON CONFLICT needs the where to match a real unique constraint.
        // Several seed upserts key on a PARTIAL unique (e.g. Warehouse
        // where { slug } against @@unique([tenantId, slug])) — Prisma
        // implemented upsert as select-then-write, so preserve that:
        // select by the where, update the found row, else insert.
        const isUnique = model(name)[3].some(
          (u) =>
            u.length === conflictFields.length &&
            u.every((f) => conflictFields.includes(f)),
        );
        let row: Row | null;
        if (isUnique) {
          row = await insertRow(ctx, name, create, {
            fields: conflictFields,
            update: (args.update ?? {}) as Row,
          });
        } else {
          const existing = await selectRows(ctx, name, {
            where: flatWhere,
            take: 1,
          });
          if (!existing.length) {
            row = await insertRow(ctx, name, create);
          } else if (
            Object.keys((args.update ?? {}) as Row).filter(
              (k) => (args.update as Row)[k] !== undefined,
            ).length
          ) {
            const pkWhere =
              existing[0].id !== undefined
                ? { id: existing[0].id }
                : flatWhere;
            const updated = await updateRows(
              ctx,
              name,
              { where: pkWhere, data: args.update as Row },
              true,
            );
            row = updated[0];
          } else {
            row = existing[0];
          }
        }
        const shape = shapeOf(name, args);
        await loadRelations(ctx, name, [row!], shape);
        if (shape.scalars) {
          const keep = new Set([
            ...shape.scalars,
            ...shape.relations.map((r) => r.rel[0]),
          ]);
          for (const k of Object.keys(row!)) if (!keep.has(k)) delete row![k];
        }
        return row;
      }
      case 'delete': {
        const rows = await deleteRows(ctx, name, args);
        if (!rows.length)
          throw codedError('P2025', 'Record to delete not found');
        return rows[0];
      }
      case 'deleteMany': {
        const rows = await deleteRows(ctx, name, args);
        return { count: rows.length };
      }
      case 'count': {
        const params: unknown[] = [];
        const where = whereSql(ctx, name, 'a', args.where as Row, params);
        if (args.select) {
          const out: Row = {};
          for (const [fname, on] of Object.entries(args.select as Row)) {
            if (!on) continue;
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
        const where = whereSql(ctx, name, 'a', args.where as Row, params);
        const { selects, shape } = aggregateSelect(name, args);
        if (!selects.length)
          throw new Error(`aggregate on ${name} requires _count/_sum/_avg/_min/_max`);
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
        const where = whereSql(ctx, name, 'a', args.where as Row, params);
        const { selects, shape } = aggregateSelect(name, args);
        const bySelects = by.map((b) => {
          const f = field(name, b);
          return f[2] === 'decimal' || f[2] === 'dateOnly' || f[2] === 'enum'
            ? `a."${f[1]}"::text AS "${b}"`
            : f[2] === 'date'
              ? `to_char(a."${f[1]}", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${b}"`
              : f[2] === 'datetz'
                ? `to_char(a."${f[1]}" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "${b}"`
                : `a."${f[1]}" AS "${b}"`;
        });
        const groupCols = by
          .map((b) => `a."${field(name, b)[1]}"`)
          .join(', ');
        let sql =
          `SELECT ${[...bySelects, ...selects].join(', ')} FROM "${table(name)}" a` +
          (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
          ` GROUP BY ${groupCols}`;
        if (args.having)
          throw new Error(`Unsupported groupBy having on ${name}`);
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
        throw new Error(`Unsupported pg-delegate method ${name}.${method}`);
    }
  }

  function makeClient(ctx: Ctx): PgDelegateClient {
    const rawQuery = async (
      text: string,
      params: unknown[],
    ): Promise<Row[]> => run(ctx, text, params);
    const client: Row = {
      $queryRaw: (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<Row[]> => {
        let text = strings[0];
        values.forEach((_, i) => {
          text += `$${i + 1}${strings[i + 1]}`;
        });
        return rawQuery(text, values);
      },
      $queryRawUnsafe: (sql: string, ...params: unknown[]) =>
        rawQuery(sql, params),
      $executeRaw: async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<number> => {
        let text = strings[0];
        values.forEach((_, i) => {
          text += `$${i + 1}${strings[i + 1]}`;
        });
        const rows = await rawQuery(
          /^\s*(DELETE|UPDATE|INSERT)\b/i.test(text) &&
            !/\bRETURNING\b/i.test(text)
            ? `${text.replace(/;\s*$/, '')} RETURNING 1`
            : text,
          values,
        );
        return rows.length;
      },
      $executeRawUnsafe: async (
        sql: string,
        ...params: unknown[]
      ): Promise<number> => {
        const rows = await rawQuery(
          /^\s*(DELETE|UPDATE|INSERT)\b/i.test(sql) &&
            !/\bRETURNING\b/i.test(sql)
            ? `${sql.replace(/;\s*$/, '')} RETURNING 1`
            : sql,
          params,
        );
        return rows.length;
      },
      $connect: async () => undefined,
      $disconnect: async () => undefined,
      $transaction: async (arg: unknown) => {
        if (Array.isArray(arg)) return Promise.all(arg as Promise<unknown>[]);
        const fn = arg as (tx: PgDelegateClient) => Promise<unknown>;
        // Already inside a transaction context: run inline (no savepoint;
        // scripts do not nest $transaction).
        if ((ctx as Row).__inTx) return fn(makeClient(ctx));
        const poolClient = await pool.connect();
        try {
          await poolClient.query('BEGIN');
          const txCtx: Ctx = {
            query: async (text, params) =>
              (await poolClient.query(text, params as any[])).rows,
            aliasSeq: { n: 0 },
          };
          (txCtx as Row).__inTx = true;
          const result = await fn(makeClient(txCtx));
          await poolClient.query('COMMIT');
          return result;
        } catch (err) {
          await poolClient.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          poolClient.release();
        }
      },
    };
    return new Proxy(client, {
      get(target, prop) {
        if (typeof prop !== 'string') return (target as Row)[prop as any];
        if (prop in target) return target[prop];
        if (prop === 'then') return undefined;
        const modelName = delegateToModel.get(prop);
        if (!modelName) {
          throw new Error(
            `Unknown pg-delegate "${prop}" — model not in pg-delegate-metadata.ts (regenerate including it)`,
          );
        }
        return new Proxy(
          {},
          {
            get(_t, method) {
              if (typeof method !== 'string') return undefined;
              return (args: Row = {}) =>
                delegateCall(ctx, modelName, method, args ?? {});
            },
          },
        );
      },
    }) as PgDelegateClient;
  }

  return makeClient({
    query: async (text, params) =>
      (await pool.query(text, params as any[])).rows,
    aliasSeq: { n: 0 },
  });
}
