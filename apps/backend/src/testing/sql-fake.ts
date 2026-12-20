/**
 * SQL-row DatabaseService fake for migrated specs (wave3 lane G engine,
 * shared home + withSystemLookup: final-wave lane A).
 *
 * Production services now talk SQL through DatabaseService.withTenant;
 * the specs' fixtures/assertions were written against Prisma delegate
 * mocks. This fake bridges the two honestly at the SQL boundary:
 *  - SELECTs are answered from the delegate fixture rows the spec
 *    configured (findMany/findFirst/count/aggregate/groupBy), flattened
 *    to SQL-row shape (nested relations flattened, presence booleans
 *    derived). Reading a fixture is NOT counted as a Prisma call,
 *    because production no longer calls Prisma.
 *  - INSERT/UPDATE/DELETE/UPSERT maintain an in-memory row store and
 *    are mirrored onto the corresponding delegate mock with
 *    Prisma-shaped args ({data}, {where,data}) so write assertions in
 *    the specs keep asserting the real write payload. A configured
 *    write rejection (e.g. P2002/P2025) propagates.
 *  - If the spec configured prisma.$transaction(cb), withTenant runs
 *    through it so tx-delegate assertions observe the writes.
 * This proves service logic against SQL rows, not real-DB equivalence
 * (golden specs own that).
 */
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';

type Row = Record<string, any>;
export const SQL_FAKE_TENANT = '11111111-1111-4111-8111-111111111111';

export function enterTestTenant(tenantId: string = SQL_FAKE_TENANT): void {
  tenantStorage.enterWith({ tenantId, slug: 'test' } as never);
}

/**
 * Run every test/hook in this spec inside a tenant context (the SQL
 * path requires one; Prisma-era specs relied on the fallback tenant).
 * Specs that wrap calls in runWithTenant with their own tenant still
 * override this default inside those calls.
 */
export function installTenantContext(tenantId: string = SQL_FAKE_TENANT): void {
  const g = globalThis as any;
  if (g.__sqlFakeTenantInstalled) return;
  g.__sqlFakeTenantInstalled = true;
  const wrapFn = (fn: any) =>
    typeof fn === 'function'
      ? (...args: any[]) =>
          tenantStorage.getStore()
            ? fn(...args)
            : runWithTenant({ tenantId, slug: 'test' } as never, () => fn(...args))
      : fn;
  for (const name of ['it', 'test']) {
    const orig = g[name];
    if (typeof orig !== 'function') continue;
    const wrapped = (title: any, fn: any, timeout?: any) =>
      orig(title, wrapFn(fn), timeout);
    for (const key of ['only', 'skip', 'todo', 'concurrent']) {
      if (typeof orig[key] === 'function')
        wrapped[key] = (title: any, fn: any, timeout?: any) =>
          orig[key](title, wrapFn(fn), timeout);
    }
    if (typeof orig.each === 'function')
      wrapped.each = (...a: any[]) => {
        const fn = orig.each(...a);
        return (title: any, cb: any, timeout?: any) =>
          fn(title, wrapFn(cb), timeout);
      };
    for (const key of ['only', 'skip', 'concurrent']) {
      const sub = orig[key];
      if (sub && typeof sub.each === 'function' && wrapped[key])
        wrapped[key].each = (...a: any[]) => {
          const fn = sub.each(...a);
          return (title: any, cb: any, timeout?: any) =>
            fn(title, wrapFn(cb), timeout);
        };
    }
    g[name] = wrapped;
  }
  for (const name of ['beforeEach', 'afterEach', 'beforeAll', 'afterAll']) {
    const orig = g[name];
    if (typeof orig === 'function')
      g[name] = (fn: any, timeout?: any) => orig(wrapFn(fn), timeout);
  }
}

const delegateName = (table: string): string =>
  table.includes('_')
    ? table.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())
    : table.charAt(0).toLowerCase() + table.slice(1);
const camelCol = (col: string): string =>
  col === 'tenant_id'
    ? 'tenantId'
    : col.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

function isMock(fn: unknown): fn is any {
  // Jest mocks AND hand-rolled in-memory delegate fakes (plain async
  // functions maintaining their own arrays) both count as fixtures.
  return typeof fn === 'function';
}

/** Call a delegate fixture without recording it as a Prisma call. */
async function readFixture(fn: any, args: unknown): Promise<any> {
  if (!fn.mock) return fn(args);
  const before = fn.mock.calls.length;
  try {
    return await fn(args);
  } finally {
    while (fn.mock.calls.length > before) {
      fn.mock.calls.pop();
      fn.mock.results?.pop();
      fn.mock.instances?.pop();
      fn.mock.contexts?.pop();
      fn.mock.invocationCallOrder?.pop();
    }
  }
}

function flattenRow(input: Row): Row {
  const out: Row = { ...input };
  for (const [key, value] of Object.entries(input)) {
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if (Array.isArray(value)) continue;
      // Prisma.Decimal / BigNumber-like: keep as-is.
      if (typeof (value as any).toFixed === 'function') continue;
      for (const [k2, v2] of Object.entries(value as Row)) {
        if (out[k2] === undefined) out[k2] = v2;
        out[`${key}__${k2}`] = v2;
        out[`${key}_${k2}`] = v2;
        if (v2 && typeof v2 === 'object' && !(v2 instanceof Date) && !Array.isArray(v2))
          for (const [k3, v3] of Object.entries(v2 as Row))
            out[`${key}__${k2}__${k3}`] = v3;
      }
      // Nested relation fixture { status: { id } } implies the FK.
      if ((value as Row).id !== undefined && out[`${key}Id`] === undefined)
        out[`${key}Id`] = (value as Row).id;
    }
  }
  if (out.tenantId === undefined && out.tenant_id !== undefined)
    out.tenantId = out.tenant_id;
  if (out.tenant_id === undefined && out.tenantId !== undefined)
    out.tenant_id = out.tenantId;
  return out;
}


/** Split on commas that are not inside parentheses or quotes. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) {
        if (s[i + 1] === quote) i++;
        else quote = null;
      }
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

export function makeSqlDatabase(prisma: any): any {
  const store = new Map<string, Row[]>();
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let txDelegates: any = undefined;
  let seq = 0;

  const DELEGATE_ALIASES: Record<string, string[]> = {
    user: ['user', 'userProfile'],
    userPermissionOverrides: ['userPermissionOverride', 'userPermissionOverrides'],
  };
  const delegate = (table: string): any => {
    const name = delegateName(table);
    let resolvedName = name;
    for (const alias of DELEGATE_ALIASES[name] ?? [name]) {
      if (txDelegates?.[alias] ?? prisma?.[alias]) {
        resolvedName = alias;
        break;
      }
    }
    const txD = txDelegates?.[resolvedName];
    const baseD = prisma?.[resolvedName];
    if (!txD || txD === baseD) return baseD ?? txD;
    if (!baseD) return txD;
    // Tx double may only stub some methods (e.g. packingLock
    // deleteMany); fall back per-method to the prisma fixture.
    return new Proxy(txD, {
      get: (target, prop) =>
        prop in target ? target[prop] : baseD[prop],
    });
  };

  // Reads: the spec's prisma fixture is authoritative; the
  // $transaction tx fake is often a narrower in-memory double
  // (e.g. only sees rows created inside the tx). Writes keep
  // tx preference via delegate() so tx assertions observe them.
  const readSources = (table: string): any[] => {
    const name = delegateName(table);
    const names =
      name === 'user'
        ? ['user', 'userProfile']
        : name === 'userPermissionOverrides'
          ? ['userPermissionOverride', 'userPermissionOverrides']
          : [name];
    const out: any[] = [];
    for (const n of names) {
      if (prisma?.[n] && !out.includes(prisma[n])) out.push(prisma[n]);
      if (txDelegates?.[n] && !out.includes(txDelegates[n]))
        out.push(txDelegates[n]);
    }
    return out;
  };

  async function readDelegate(
    table: string,
    method: string,
    args: unknown,
  ): Promise<{ found: boolean; value: any }> {
    for (const src of readSources(table)) {
      if (isMock(src[method])) {
        const value = await readFixture(src[method], args);
        if (value !== undefined) return { found: true, value };
      }
    }
    return { found: false, value: undefined };
  }

  const storeRows = (table: string): Row[] => {
    if (!store.has(table)) store.set(table, []);
    return store.get(table)!;
  };

  // Every fixture row (and nested relation object) seen, for answering
  // child-table SELECTs whose rows only exist nested in a fixture
  // (e.g. OrderItem rows inside orderAttribution.order.items).
  const pool: Row[] = [];
  let poolSeen = new WeakMap<object, Set<string>>();
  // Rows are tagged with the relation key / table they came from so a
  // child-table SELECT only resurrects rows of its own table (order
  // items must never answer a Payment query).
  const addToPool = (
    value: unknown,
    parent?: Row,
    key?: string,
    parentKey?: string,
  ): void => {
    if (!value || typeof value !== 'object' || value instanceof Date) return;
    if (Array.isArray(value)) {
      for (const item of value) addToPool(item, parent, key, parentKey);
      return;
    }
    // Same fixture object re-read by several queries must enter
    // the pool once, or child rows duplicate (ordered qty x2).
    const seenKey = `${key ?? ''}|${parentKey ?? ''}`;
    let seen = poolSeen.get(value as object);
    if (!seen) {
      seen = new Set();
      poolSeen.set(value as object, seen);
    }
    if (seen.has(seenKey)) return;
    seen.add(seenKey);
    const row = flattenRow(value as Row);
    row.__poolKey = key;
    row.__poolParentKey = parentKey;
    if (parent?.id !== undefined) {
      if (parentKey && /^[A-Z]/.test(parentKey)) {
        const fk =
          parentKey.charAt(0).toLowerCase() + parentKey.slice(1) + 'Id';
        if (row[fk] === undefined) row[fk] = parent.id;
      }
      if (row.orderId === undefined && parent.orderId !== undefined)
        row.orderId = parent.orderId;
      else if (row.orderId === undefined && /order/i.test(parentKey ?? ''))
        row.orderId = parent.id;
      if (
        row.conversationId === undefined &&
        parent.conversationId !== undefined
      )
        row.conversationId = parent.conversationId;
    }
    pool.push(row);
    for (const [k, v] of Object.entries(value as Row)) {
      if (v && typeof v === 'object' && !(v instanceof Date))
        addToPool(v, row, k, key);
    }
  };

  const POOL_ALIASES: Record<string, string[]> = {
    payment: ['payments', 'payment'],
    payrollpayment: ['payments', 'payment', 'payrollpayments'],
    orderitem: ['items', 'orderitems', 'orderitem'],
    payslipitem: ['items', 'payslipitems', 'payslipitem'],
    returnitem: ['returnitems', 'returnitem'],
    dispatch: ['dispatches', 'dispatch', 'dispatchlogs'],
    return: ['returns', 'return', 'returnorders', 'returnof'],
    orderstatus: ['status', 'orderstatus', 'statuses'],
    product: ['product', 'products', 'prod'],
    productvariant: ['variant', 'variants', 'productvariant'],
    productvariantattributevalue: ['attributevalues', 'productvariantattributevalue'],
    customerprofile: ['customer', 'customerprofile', 'profile'],
    employee: ['employee', 'employees', 'assignee', 'assignedto'],
    user: ['user', 'userprofile', 'profile', 'performedbyuser'],
    warehouse: ['warehouse', 'sourcewarehouse'],
    order: ['order', 'orders', 'returnof'],
  };
  const poolKeyMatches = (row: Row, table: string): boolean => {
    const key = String(row.__poolKey ?? '').toLowerCase();
    if (!key) return false;
    const tbl = table.toLowerCase();
    if (key === tbl || key === `${tbl}s`) return true;
    const aliases = POOL_ALIASES[tbl] ?? [];
    if (!aliases.includes(key)) return false;
    if (key === 'payments') {
      const parent = String(row.__poolParentKey ?? '').toLowerCase();
      if (tbl === 'payrollpayment') return /payslip/.test(parent);
      if (tbl === 'payment') return !/payslip/.test(parent);
    }
    // `items` under a Return are ReturnItems, under an Order OrderItems.
    if (key === 'items') {
      const parent = String(row.__poolParentKey ?? '').toLowerCase();
      if (tbl === 'returnitem') return /return/.test(parent);
      if (tbl === 'payslipitem') return /payslip/.test(parent);
      if (tbl === 'orderitem') return !/return|payslip/.test(parent);
    }
    return true;
  };

  /** Fill SQL projection aliases / ::text casts from fixture fields. */
  const projectRow = (sql: string, input: Row): Row => {
    const row = { ...input };
    delete row.__poolKey;
    delete row.__poolParentKey;
    const aliasRe =
      /(?:\b\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(::text)?\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    let m: RegExpExecArray | null;
    while ((m = aliasRe.exec(sql))) {
      const [, col, cast, alias] = m;
      if (
        row[alias] === undefined &&
        row[col] !== undefined &&
        !(col === 'id' && alias.includes('__'))
      )
        row[alias] = row[col];
      if (cast && row[alias] !== undefined && row[alias] !== null) {
        const v = row[alias];
        if (v instanceof Date)
          row[alias] = /date/i.test(col) && !/At$/.test(col)
            ? v.toISOString().slice(0, 10)
            : v.toISOString();
        else if (typeof v === 'number' || typeof v === 'bigint')
          row[alias] = String(v);
        else if (typeof v === 'object' && typeof v.toString === 'function')
          row[alias] = v.toString();
      }
    }
    for (const alias of [...sql.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)].map((x) => x[1])) {
      if (row[alias] !== undefined) continue;
      const keys = Object.keys(row);
      let hit = keys.find((k) => k.endsWith(`__${alias}`));
      if (!hit && alias.includes('__')) {
        const [prefix, ...rest] = alias.split('__');
        const field = rest.join('__');
        const synonyms: Record<string, string[]> = {
          lock: ['packinglock', 'lock'],
          emp: ['employee', 'emp'],
          packer: ['packer'],
          assignee: ['assignee'],
          status: ['status'],
        };
        const wanted = synonyms[prefix.toLowerCase()] ?? [prefix.toLowerCase()];
        const candidates = keys.filter((k) =>
          k.toLowerCase().endsWith(`__${field.toLowerCase()}`),
        );
        hit =
          candidates.find((k) =>
            wanted.some((w) => k.toLowerCase().includes(w)),
          ) ?? (candidates.length === 1 ? candidates[0] : undefined);
      }
      if (!hit) {
        const camel = alias.match(
          /^(lock|status|packer|emp|assignee)([A-Z].*)$/,
        );
        if (camel) {
          const field =
            camel[2].charAt(0).toLowerCase() + camel[2].slice(1);
          const candidates = keys.filter((k) =>
            k.toLowerCase().endsWith(`__${field.toLowerCase()}`),
          );
          hit =
            candidates.find((k) =>
              k.toLowerCase().includes(camel[1].toLowerCase()),
            ) ?? (candidates.length === 1 ? candidates[0] : undefined);
        }
      }
      if (hit) row[alias] = row[hit];
    }
    const castAliasRe = /\)::text\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    while ((m = castAliasRe.exec(sql))) {
      const v = row[m[1]];
      if (typeof v === 'number' || typeof v === 'bigint') row[m[1]] = String(v);
      else if (v instanceof Date) row[m[1]] = v.toISOString().slice(0, 10);
    }
    const castColRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?::text\b(?!\s+AS)/gi;
    while ((m = castColRe.exec(sql))) {
      const v = row[m[1]];
      if (typeof v === 'number' || typeof v === 'bigint') row[m[1]] = String(v);
    }

    // DB rows are complete: a selected column the fixture never set
    // comes back as a typed default (money wire '0', dates, counts,
    // booleans, else null), never undefined.
    const selectList =
      sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ??
      sql.match(/\bRETURNING\b([\s\S]*)$/i)?.[1] ??
      '';
    const cols = new Set<string>();
    for (const cm of selectList.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g))
      cols.add(cm[1]);
    for (const cm of selectList.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi))
      cols.add(cm[1]);
    for (const col of cols) {
      if (row[col] !== undefined || /^has[A-Z]/.test(col)) continue;
      if (/(amount|total|price|cost|balance|due|paid|fee|rate|value|salary|wage|charge|discount|tax|subtotal|revenue|spend|budget|credit|debit|payable|receivable|commission|bonus|allowance|deduction|gross|net)/i.test(col))
        row[col] = '0';
      else if (/(At|Date|_at|_date)$/.test(col) || /date/i.test(col))
        // Only audit timestamps default to now; trashedAt/deletedAt/
        // deliveredAt etc. are nullable and must stay null.
        row[col] = /^(createdAt|updatedAt)$/.test(col)
          ? new RegExp(`"${col}"[^,]*::text`).test(sql)
            ? new Date().toISOString()
            : new Date()
          : null;
      else if (/(count|qty|quantity|stock|seq|sortOrder|version|days|minutes|hours|percent|ratio|score|rating|attempts|retries|number|level|priority|weight|age|year|month|day)$/i.test(col))
        row[col] = col === 'seq' ? 1 : 0;
      else if (/^is(Active|Enabled|Visible|Published|Available)$/.test(col))
        row[col] = true;
      else if (/^(is|can|should)[A-Z]/.test(col) || /(enabled|active|visible|published|deleted|verified|approved|paidFlag)$/i.test(col))
        row[col] = false;
      else row[col] = null;
    }
    // SUM("col") ... AS alias / COALESCE(SUM("col"),0)::text AS alias
    // COALESCE((SELECT SUM(r.amount) FROM "CommissionReversalV2" r
    // WHERE r."ledgerId" = c.id), 0)::text AS reversed: the nested
    // reversals fixture is the reversal rows.
    if (/\bAS\s+"?reversed"?\b/i.test(sql) && row.reversed == null)
      row.reversed = Array.isArray(row.reversals)
        ? String(
            (row.reversals as Row[]).reduce(
              (acc, r) => acc + (Number(r.amount) || 0),
              0,
            ),
          )
        : '0';
    const sumRe =
      /SUM\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\)\s*(?:,\s*[^)]*\))?\s*(?:::[\w]+)?\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    while ((m = sumRe.exec(sql))) {
      if (m[2] === 'reversed' && Array.isArray(row.reversals)) {
        row.reversed = String(
          (row.reversals as Row[]).reduce(
            (acc, r) => acc + (Number(r.amount) || 0),
            0,
          ),
        );
      } else if (row[m[2]] == null && row[m[1]] != null)
        row[m[2]] = String(row[m[1]]);
    }
    // JSON columns written as JSON.stringify params come back from
    // Postgres parsed; mirror that for store rows.
    for (const [k, v] of Object.entries(row))
      if (
        typeof v === 'string' &&
        /^\s*[{[]/.test(v) &&
        /(images|tags|detailRows|descriptionSections|seoMeta|customizations|attributes|options|items|variants|timeline|metadata|settings|config)$/i.test(
          k,
        )
      ) {
        try { row[k] = JSON.parse(v); } catch { /* keep string */ }
      }
    return row;
  };

  // Single-row read: LIMIT 1, id equality, or identity-column
  // equality (email / betterAuthUserId are unique) without LIMIT.
  const isSingleQuery = (sql: string, params: unknown[]): boolean => {
    const limitParam = sql.match(/\bLIMIT\s+\$(\d+)/i);
    return (
      (/\bLIMIT\s+1\b/i.test(sql) ||
        /(?<![A-Za-z0-9_])"?id"?\s*=\s*\$\d+/.test(sql) ||
        /"?(?:email|betterAuthUserId)"?\s*=\s*\$\d+/.test(sql) ||
        (limitParam && Number(params[Number(limitParam[1]) - 1]) === 1)) &&
      !/\bOFFSET\b/i.test(sql) &&
      !(limitParam && Number(params[Number(limitParam[1]) - 1]) > 1)
    );
  };

  // Record the SQL read on the delegate mock with reconstructed
  // Prisma args, so read-call assertions (findMany/findFirst/count
  // called with where) assert the real query filter at the SQL
  // boundary instead of seeing zero Prisma calls.
  function recordRead(table: string, sql: string, params: unknown[]): void {
    const name = delegateName(table);
    const single = isSingleQuery(sql, params);
    const method = /\bGROUP BY\b/i.test(sql)
      ? 'groupBy'
      : /\bcount\s*\([^)]*\)\s+FILTER\b/i.test(sql)
        ? 'aggregate'
        : /\bcount\s*\(/i.test(sql) && !/\b(sum|avg|min|max)\s*\(/i.test(sql)
          ? 'count'
        : /\b(sum|avg|min|max)\s*\(/i.test(sql)
          ? 'aggregate'
          : single
            ? 'findFirst'
            : 'findMany';
    for (const src of [prisma?.[name], txDelegates?.[name]]) {
      const fn = src?.[method];
      if (fn && fn.mock) {
        const args: Row = { where: whereObject(sql, params) };
        const limitP = sql.match(/\bLIMIT\s+\$(\d+)/i);
        const offsetP = sql.match(/\bOFFSET\s+\$(\d+)/i);
        const limitL = sql.match(/\bLIMIT\s+(\d+)\b/i);
        const offsetL = sql.match(/\bOFFSET\s+(\d+)\b/i);
        if (method === 'findMany') {
          if (limitP) args.take = params[Number(limitP[1]) - 1];
          else if (limitL) args.take = Number(limitL[1]);
          if (offsetP) args.skip = params[Number(offsetP[1]) - 1];
          else if (offsetL) args.skip = Number(offsetL[1]);
          else if (args.take !== undefined) args.skip = 0;
        }
        const orderPart = sql.match(/\bORDER BY\s+([\s\S]*?)(?:\bLIMIT\b|\bOFFSET\b|$)/i)?.[1] ?? '';
        const orderCols = [...orderPart.matchAll(/(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(ASC|DESC)/gi)]
          .map((x) => ({ [x[1]]: x[2].toLowerCase() }))
          .filter((o) => !('id' in o));
        if (orderCols.length && method === 'findMany')
          args.orderBy = orderCols.length === 1 ? orderCols[0] : orderCols;
        const selItems = (sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '')
          .split(/,(?![^()]*\))/)
          .map((s) => s.trim())
          .filter(Boolean);
        const selCols = selItems.map((item) => {
          const alias = item.match(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?$/i);
          if (alias) return alias[1];
          const plain = item.match(/^(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?$/);
          return plain?.[1];
        });
        if (
          selCols.length &&
          selCols.length <= 8 &&
          selCols.every(Boolean) &&
          method !== 'count' &&
          method !== 'aggregate'
        )
          args.select = Object.fromEntries(selCols.map((c) => [c, true]));
        fn.mock.calls.push([args]);
        fn.mock.results?.push({ type: 'return', value: undefined });
        return;
      }
    }
  }

  async function fixtureRows(
    table: string,
    sql: string,
    params: unknown[],
  ): Promise<Row[] | undefined> {
    if (!readSources(table).length) return undefined;
    const where = whereObject(sql, params);
    const orderPart =
      sql.match(/\bORDER BY\s+([\s\S]*?)(?:\bLIMIT\b|\bOFFSET\b|$)/i)?.[1] ??
      '';
    const orderCols = [
      ...orderPart.matchAll(
        /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(ASC|DESC)/gi,
      ),
    ]
      .map((x) => ({ [x[1]]: x[2].toLowerCase() }))
      .filter((o) => !('id' in o));
    const limitP = sql.match(/\bLIMIT\s+\$(\d+)/i);
    const offsetP = sql.match(/\bOFFSET\s+\$(\d+)/i);
    const readArgs: Row = { where };
    if (orderCols.length)
      readArgs.orderBy = orderCols.length === 1 ? orderCols[0] : orderCols;
    if (limitP) readArgs.take = params[Number(limitP[1]) - 1];
    if (offsetP) readArgs.skip = params[Number(offsetP[1]) - 1];
    const single = isSingleQuery(sql, params);
    const methods = single
      ? ['findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'findMany']
      : ['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow'];
    if (!single) {
      const fm = await readDelegate(table, 'findMany', readArgs);
      if (fm.found && Array.isArray(fm.value)) {
        for (const r of fm.value) addToPool(r, undefined, table);
        const rows = (fm.value as Row[]).map((r) => flattenRow(r));
        if (!rows.length) (rows as any).__fixtureEmpty = true;
        return rows;
      }
    }
    // findFirst-only fakes + WHERE name IN (...): collect per value.
    const inEntry = Object.entries(where).find(
      ([, v]) => v && typeof v === 'object' && Array.isArray((v as Row).in),
    );
    if (!single && inEntry) {
      const [col, cond] = inEntry as [string, Row];
      const collected: Row[] = [];
      for (const v of cond.in as unknown[]) {
        const { found, value } = await readDelegate(table, 'findFirst', {
          where: { ...where, [col]: v },
        });
        if (found && value && typeof value === 'object' && !Array.isArray(value))
          collected.push(value as Row);
      }
      if (process.env.SQL_FAKE_DEBUG)
        console.log('[sql-fake:incollect]', table, col, collected.length);
      if (collected.length) {
        for (const r of collected) addToPool(r, undefined, table);
        return collected.map((r) => flattenRow(r));
      }
    }
    for (const method of methods) {
      const { found, value } = await readDelegate(table, method, readArgs);
      if (process.env.SQL_FAKE_DEBUG)
        console.log('[sql-fake:fixture]', table, 'single=' + single, method, found, Array.isArray(value) ? value.length : typeof value, JSON.stringify(where));
      if (!found) continue;
      if (value === null) {
        if (single && method === 'findMany') continue;
        return [];
      }
      if (single && method === 'findMany' && Array.isArray(value) && !value.length)
        continue;
      const rows = Array.isArray(value) ? value : [value];
      for (const r of rows) addToPool(r, undefined, table);
      return rows.map((r) => flattenRow(r as Row));
    }
    return undefined;
  }

  const asDateIfIso = (v: unknown): unknown =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)
      ? new Date(v.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v}Z`)
      : v;

  function whereObject(sql: string, params: unknown[]): Row {
    const where: Row = {};
    for (const [col, value] of equalities(sql, params)) {
      if (col === 'tenantId') continue;
      const v = asDateIfIso(value);
      if (where[col] === undefined) where[col] = v;
      else if (JSON.stringify(where[col]) !== JSON.stringify(v)) {
        const cur = where[col] as Row;
        if (cur && typeof cur === 'object' && Array.isArray(cur.in))
          cur.in.push(v);
        else where[col] = { in: [where[col], v] };
      }
    }
    const wherePart = sql.slice(Math.max(0, sql.search(/\bWHERE\b/i)));
    let m: RegExpExecArray | null;
    const cmpRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*(>=|<=|>|<)\s*\(?\$(\d+)/g;
    const opMap: Record<string, string> = { '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' };
    while ((m = cmpRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col === 'tenantId') continue;
      const cur = (where[col] && typeof where[col] === 'object' ? where[col] : {}) as Row;
      cur[opMap[m[2]]] = asDateIfIso(params[Number(m[3]) - 1]);
      where[col] = cur;
    }
    const anyRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*=\s*ANY\(\$(\d+)(?:::[A-Za-z_][A-Za-z0-9_\[\]]*)?\)/g;
    while ((m = anyRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col !== 'tenantId') where[col] = { in: params[Number(m[2]) - 1] };
    }
    const neRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*(?:<>|!=)\s*\$(\d+)/g;
    while ((m = neRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col !== 'tenantId') where[col] = { not: params[Number(m[2]) - 1] };
    }
    const litRe =
      /\"?([A-Za-z_][A-Za-z0-9_]*)\"?(?:::\w+)?\s*(=|<>)\s*'([^']*)'/g;
    while ((m = litRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col === 'tenantId' || where[col] !== undefined) continue;
      where[col] = m[2] === '<>' ? { not: m[3] } : m[3];
    }
    const boolRe =
      /\"?([A-Za-z_][A-Za-z0-9_]*)\"?(?:::bool(?:ean)?)?\s*=\s*(true|false)\b/gi;
    while ((m = boolRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col !== 'tenantId' && where[col] === undefined)
        where[col] = m[2].toLowerCase() === 'true';
    }
    const nullRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s+IS\s+(NOT\s+)?NULL/gi;
    while ((m = nullRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col === 'tenantId') continue;
      if (where[col] === undefined)
        where[col] = m[2] ? { not: null } : null;
      else if (m[2] && where[col] && typeof where[col] === 'object')
        (where[col] as Row).not = null;
    }
    // col ILIKE $n with %term% param -> Prisma contains/insensitive;
    // several ILIKE cols OR-ed together -> where.OR.
    const ilikeRe =
      /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+ILIKE\s+\$(\d+)/gi;
    const ilikes: Array<[string, string]> = [];
    while ((m = ilikeRe.exec(wherePart))) {
      const raw = String(params[Number(m[2]) - 1] ?? '');
      ilikes.push([m[1], raw.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1')]);
    }
    if (ilikes.length === 1)
      where[ilikes[0][0]] = { contains: ilikes[0][1], mode: 'insensitive' };
    else if (ilikes.length > 1)
      where.OR = ilikes.map(([col, term]) => ({
        [col]: { contains: term, mode: 'insensitive' },
      }));
    const strposRe =
      /strpos\(lower\((?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\),\s*lower\(\$(\d+)\)\)\s*>\s*0/gi;
    const strposCols: Array<[string, string]> = [];
    while ((m = strposRe.exec(wherePart)))
      strposCols.push([m[1], String(params[Number(m[2]) - 1] ?? '')]);
    if (strposCols.length)
      where.OR = strposCols.map(([col, term]) => ({
        [col]: { contains: term, mode: 'insensitive' },
      }));
    const inRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s+IN\s*\(([^)]*)\)/gi;
    while ((m = inRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col === 'tenantId') continue;
      const idx = [...m[2].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
      if (idx.length) where[col] = { in: idx };
    }
    return where;
  }

  function equalities(sql: string, params: unknown[]): Array<[string, any]> {
    const out: Array<[string, any]> = [];
    const re = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*\$(\d+)/g;
    let m: RegExpExecArray | null;
    const wherePart = sql.slice(Math.max(0, sql.search(/\bWHERE\b/i)));
    while ((m = re.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      out.push([col, params[Number(m[2]) - 1]]);
    }
    return out;
  }

  function applyWhere(rows: Row[], sql: string, params: unknown[]): Row[] {
    let out = rows;
    for (const [col, value] of equalities(sql, params)) {
      if (col === 'tenantId' || value === undefined || value === null)
        continue;
      if (typeof value === 'object' && !(value instanceof Date)) continue;
      if (!out.some((r) => r[col] !== undefined)) continue;
      out = out.filter(
        (r) => r[col] === undefined || String(r[col]) === String(value),
      );
    }
    // col = ANY($n)
    const anyRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(\$(\d+)(?:::[A-Za-z_][A-Za-z0-9_\[\]]*)?\)/g;
    let m: RegExpExecArray | null;
    while ((m = anyRe.exec(sql))) {
      const values = params[Number(m[2]) - 1];
      if (Array.isArray(values) && out.some((r) => r[m![1]] !== undefined)) {
        out = out.filter(
          (r) =>
            r[m![1]] === undefined ||
            values.map(String).includes(String(r[m![1]])),
        );
      }
    }
    return out;
  }

  async function select(sql: string, params: unknown[]): Promise<Row[]> {
    // Main FROM is at paren depth 0; a scalar subquery in the
    // select list (COALESCE((SELECT SUM... FROM child),0)) must
    // not be mistaken for the queried table.
    let table = '';
    {
      let depth = 0;
      let quote: string | null = null;
      for (let i = 0; i < sql.length; i++) {
        const c = sql[i];
        if (quote) {
          if (c === quote) quote = null;
          continue;
        }
        if (c === "'" || c === '"') {
          // Quoted identifiers still need scanning for FROM after
          // them; only single-quoted literals are opaque here.
          if (c === "'") quote = c;
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') depth--;
        else if (
          depth === 0 &&
          (c === 'F' || c === 'f') &&
          /^FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i.test(sql.slice(i)) &&
          (i === 0 || /\s/.test(sql[i - 1]))
        ) {
          table = sql.slice(i).match(/^FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)![1];
          break;
        }
      }
    }
    const d = delegate(table);
    const aliases = [...sql.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)].map(
      (x) => x[1],
    );
    // SELECT (EXISTS (SELECT 1 FROM "A" ...) OR EXISTS (... "B" ...)) AS blocked
    const existsTables = [
      ...sql.matchAll(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi),
    ].map((x) => x[1]);
    if (existsTables.length && aliases.length === 1 && !table) {
      let blocked = false;
      for (const tbl of existsTables) {
        const { value } = await readDelegate(tbl, 'count', {
          where: whereObject(sql, params),
        });
        if (typeof value === 'number' && value > 0) blocked = true;
        if (storeRows(tbl).length) blocked = true;
      }
      return [{ [aliases[0]]: blocked }];
    }

    // Aggregate / count / groupBy shapes. A row SELECT that merely
    // contains a count subquery / window is NOT an aggregate query:
    // aggregate only when (nearly) every select item is an aggregate.
    const selectItems = (sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '')
      .split(/,(?![^()]*\))/)
      .map((s) => s.trim())
      .filter(Boolean);
    const aggItems = selectItems.filter((s) =>
      /\b(count|sum|avg|min|max)\s*\(/i.test(s),
    );
    const isAggregate =
      aggItems.length > 0 && aggItems.length >= selectItems.length - 1;
    if (isAggregate && !/\bGROUP BY\b/i.test(sql)) {
      const row: Row = {};
      let handled = false;
      {
        const { value } = await readDelegate(table, 'aggregate', {
          where: whereObject(sql, params),
        });
        if (value && typeof value === 'object') {
          handled = true;
          for (const [k, v] of Object.entries(value as Row)) {
            if (v && typeof v === 'object') Object.assign(row, v);
            else row[k] = v;
          }
        }
      }
      {
        const { value } = await readDelegate(table, 'count', {
          where: whereObject(sql, params),
        });
        if (typeof value === 'number') {
          handled = true;
          row.count = value;
          row.total = value;
        }
      }
      if (!handled) {
        const { value } = await readDelegate(table, 'groupBy', {
          where: whereObject(sql, params),
        });
        if (Array.isArray(value) && value.length) {
          handled = true;
          Object.assign(row, flattenRow(value[0] as Row));
        }
      }
      if (!handled) {
        const rows = (await fixtureRows(table, sql, params)) ?? storeRows(table);
        const filtered = applyWhere(rows, sql, params);
        row.count = filtered.length;
        row.total = filtered.length;
        // sum(col) over fixture rows when the column is present.
        const sumCol = sql.match(/\bsum\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1];
        if (sumCol && filtered.some((r) => r[sumCol] !== undefined)) {
          const total = filtered.reduce(
            (acc, r) => acc + (Number(r[sumCol]) || 0),
            0,
          );
          row[sumCol] = String(total);
          row.total = String(total);
        }
      }
      const countAlias = sql.match(
        /count\(\*\)(?:::\w+)?\s+AS\s+"?(\w+)"?/i,
      )?.[1];
      for (const alias of aliases) {
        if (row[alias] === undefined) {
          row[alias] =
            row.count !== undefined &&
            (alias === countAlias || /count|total/i.test(alias))
              ? row.count
              : null;
        }
      }
      recordRead(table, sql, params);
      return [projectRow(sql, row)];
    }
    if (/\bGROUP BY\b/i.test(sql)) {
      const { value } = await readDelegate(table, 'groupBy', {
        where: whereObject(sql, params),
      });
      if (Array.isArray(value)) { for (const r of value) addToPool(r, undefined, table); recordRead(table, sql, params); return value.map((r) => projectRow(sql, flattenRow(r as Row))); }
      // count(*) GROUP BY col with only a Prisma count fixture (or
      // findMany rows): synthesize the grouped counts the SQL would
      // return. Group keys come from fixture rows when present,
      // else from the col = ANY($n) parameter the query scoped to.
      const countAlias = sql.match(/count\(\*\)(?:::\w+)?\s+AS\s+"?(\w+)"?/i)?.[1];
      const groupCol = sql.match(/\bGROUP BY\s+(?:\w+\.)?"?(\w+)"?/i)?.[1];
      if (countAlias && groupCol) {
        const rows = (await fixtureRows(table, sql, params)) ?? [];
        const groups = new Map<string, Row>();
        for (const r of rows) {
          if (r[groupCol] === undefined) continue;
          const key = String(r[groupCol]);
          const g = groups.get(key) ?? { [groupCol]: r[groupCol], [countAlias]: 0 };
          g[countAlias] = Number(g[countAlias]) + 1;
          groups.set(key, g);
        }
        if (!groups.size) {
          const { value: counted } = await readDelegate(table, 'count', {
            where: whereObject(sql, params),
          });
          const anyParam = sql.match(
            new RegExp(`"?${groupCol}"?\\s*=\\s*ANY\\(\\$(\\d+)`, 'i'),
          );
          const keys = anyParam ? params[Number(anyParam[1]) - 1] : undefined;
          if (typeof counted === 'number' && counted > 0 && Array.isArray(keys))
            for (const k of keys)
              groups.set(String(k), { [groupCol]: k, [countAlias]: counted });
        }
        if (groups.size) {
          recordRead(table, sql, params);
          return [...groups.values()].map((r) => projectRow(sql, r));
        }
      }
    }

    const fixture = await fixtureRows(table, sql, params);
    const fromFixture = !!(fixture && fixture.length);
    let rows =
      fixture && fixture.length
        ? fixture
        : (fixture as any)?.__fixtureEmpty
          ? []
          : storeRows(table).length
            ? storeRows(table).map((r) => ({ ...r }))
            : (fixture ?? []);
    if (!rows.length && pool.length) {
      // Child/relation rows that only exist nested in a fixture
      // (order.status, order.items) answer by equality / IN / ANY.
      const conds: Array<[string, unknown[]]> = equalities(sql, params)
        .filter(([col, v]) => col !== 'tenantId' && v !== undefined && v !== null && typeof v !== 'object')
        .map(([col, v]) => [col, [v]] as [string, unknown[]]);
      let mm: RegExpExecArray | null;
      const inRe2 = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IN\s*\(([^)]*)\)/gi;
      while ((mm = inRe2.exec(sql))) {
        const vals = [...mm[2].matchAll(/\$(\d+)/g)].map((x) => params[Number(x[1]) - 1]);
        if (vals.length && mm[1] !== 'tenant_id') conds.push([mm[1], vals]);
      }
      const anyRe2 = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(\$(\d+)(?:::[A-Za-z_][A-Za-z0-9_\[\]]*)?\)/g;
      while ((mm = anyRe2.exec(sql))) {
        const vals = params[Number(mm[2]) - 1];
        if (Array.isArray(vals) && mm[1] !== 'tenant_id') conds.push([mm[1], vals]);
      }
      if (conds.length)
        rows = pool.filter(
          (r) =>
            // Top-level fixture rows of this same table must not
            // resurrect when the findMany fixture is explicitly
            // empty; only nested relation rows answer child queries.
            !(
              r.__poolParentKey === undefined &&
              String(r.__poolKey ?? '').toLowerCase() === table.toLowerCase()
            ) &&
            poolKeyMatches(r, table) &&
            conds.every(
            ([col, vals]) =>
              r[col] !== undefined &&
              vals.map(String).includes(String(r[col])),
            ),
        );
    }
    if (fromFixture && storeRows(table).length) {
      const byId = new Map(storeRows(table).map((r) => [String(r.id), r]));
      rows = rows.map((r) =>
        r.id !== undefined && byId.has(String(r.id))
          ? { ...r, ...byId.get(String(r.id)) }
          : r,
      );
    }
    rows = rows.map((r) => projectRow(sql, r));
    // Fixture rows are exactly what the Prisma mock would have
    // returned for this query; filtering them by the SQL WHERE
    // would invent semantics the mock never had. Store/pool rows
    // (written earlier in the test) do get filtered.
    if (!fromFixture) rows = applyWhere(rows, sql, params);
    // Presence booleans: AS "hasAccessToken" etc.
    for (const alias of aliases) {
      if (/^has[A-Z]/.test(alias)) {
        const field = alias.charAt(3).toLowerCase() + alias.slice(4);
        for (const row of rows) {
          if (row[alias] === undefined)
            row[alias] = row[field] !== undefined && row[field] !== null && row[field] !== '';
        }
      }
    }
    recordRead(table, sql, params);
    const limitM = sql.match(/\bLIMIT\s+(\d+)\b/i);
    const offsetM = sql.match(/\bOFFSET\s+(\d+)\b/i);
    if (offsetM) rows = rows.slice(Number(offsetM[1]));
    if (limitM) rows = rows.slice(0, Number(limitM[1]));
    return rows;
  }

  function parseInsert(sql: string, params: unknown[]) {
    const m = sql.match(
      /INSERT\s+INTO\s+"?([A-Za-z_][A-Za-z0-9_]*)"?(?:\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*)?\s*\(([^)]*)\)\s*VALUES\s*(.+?)(?:\bON\s+CONFLICT\b|\bRETURNING\b|$)/is,
    );
    if (!m) return undefined;
    const table = m[1];
    const cols = m[2].split(',').map((c) => c.trim().replace(/"/g, ''));
    const tuples: string[][] = [];
    {
      const valuesPart = m[3];
      let i = 0;
      while (i < valuesPart.length) {
        if (valuesPart[i] !== '(') { i++; continue; }
        let depth = 0; const start = i; let quote: string | null = null;
        while (i < valuesPart.length) {
          const c = valuesPart[i];
          if (quote) { if (c === quote) quote = null; }
          else if (c === "'" || c === '"') quote = c;
          else if (c === '(') depth++;
          else if (c === ')') { depth--; if (depth === 0) { i++; break; } }
          i++;
        }
        const inner = valuesPart.slice(start + 1, i - 1);
        const parts: string[] = []; let d2 = 0; let s2 = 0; let q2: string | null = null;
        for (let j = 0; j < inner.length; j++) {
          const c = inner[j];
          if (q2) { if (c === q2) q2 = null; }
          else if (c === "'" || c === '"') q2 = c;
          else if (c === '(') d2++;
          else if (c === ')') d2--;
          else if (c === ',' && d2 === 0) { parts.push(inner.slice(s2, j)); s2 = j + 1; }
        }
        parts.push(inner.slice(s2));
        tuples.push(parts.map((v) => v.trim()));
      }
    }
    const rows = tuples.map((tuple) => {
      const row: Row = {};
      cols.forEach((col, i) => {
        const token = tuple[i] ?? '';
        const p = token.match(/\$(\d+)/);
        if (p) row[col === 'tenant_id' ? 'tenantId' : col] = params[Number(p[1]) - 1];
        else if (/^'([^']*)'(::.*)?$/.test(token))
          row[col] = token.match(/^'([^']*)'/)![1];
        else if (/now\(\)|CURRENT_TIMESTAMP/i.test(token)) row[col] = new Date();
        else if (/^(true|false)$/i.test(token)) row[col] = /^true$/i.test(token);
        else if (/^-?\d+(\.\d+)?$/.test(token)) row[col] = Number(token);
        else if (/^NULL$/i.test(token)) row[col] = null;
      });
      return row;
    });
    const numericCols = new Set<string>();
    tuples.forEach((tuple) =>
      tuple.forEach((token, i) => {
        if (/::numeric/i.test(token)) numericCols.add(cols[i]);
      }),
    );
    const conflictCols =
      sql.match(/ON\s+CONFLICT\s*\(([^)]*)\)/i)?.[1]
        .split(',')
        .map((c) => c.trim().replace(/"/g, '')) ?? [];
    return {
      table,
      rows,
      conflict: /\bON\s+CONFLICT\b/i.test(sql),
      numericCols,
      conflictCols,
    };
  }

  async function insert(sql: string, params: unknown[]): Promise<Row[]> {
    const parsed = parseInsert(sql, params);
    if (!parsed) {
      // INSERT ... SELECT / unparseable shape: still answer RETURNING.
      return [projectRow(sql, { id: `sql-fake-${++seq}`, createdAt: new Date(), updatedAt: new Date() })];
    }
    const { table, rows, conflict, numericCols, conflictCols } = parsed;
    const d = delegate(table);
    const out: Row[] = [];
    for (const data of rows) {
      const row: Row = {
        id: data.id ?? `sql-fake-${++seq}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      const method = conflict ? 'upsert' : rows.length > 1 ? 'createMany' : 'create';
      if (d && isMock(d[method])) {
        const mirrorData: Row = Object.fromEntries(
          Object.entries(data).map(([k, v]) => [camelCol(k), v]),
        );
        // Prisma-era assertions never saw the proxy-injected tenantId
        // or DB-default timestamps in create data.
        delete mirrorData.tenantId;
        delete mirrorData.createdAt;
        delete mirrorData.updatedAt;
        for (const [k, v] of Object.entries(mirrorData))
          if (typeof v === 'string' && /^\s*[{[]/.test(v)) {
            try { mirrorData[k] = JSON.parse(v); } catch { /* keep string */ }
          }
        for (const col of numericCols)
          if (typeof mirrorData[col] === 'string')
            mirrorData[col] = Number(mirrorData[col]);
        for (const [k, v] of Object.entries(mirrorData))
          if (
            typeof v === 'string' &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)
          )
            mirrorData[k] = new Date(v.endsWith('Z') ? v : `${v}Z`);
        const mappedConflict = conflictCols.map((c) =>
          c === 'tenant_id' ? 'tenantId' : c,
        );
        const where: Row = {};
        if (mappedConflict.length > 1) {
          where[mappedConflict.join('_')] = Object.fromEntries(
            mappedConflict.map((c) => [c, data[c]]),
          );
        } else if (mappedConflict.length === 1) {
          where[mappedConflict[0]] = data[mappedConflict[0]];
        } else {
          where.id = row.id;
        }
        const updateData: Row = { ...mirrorData };
        delete updateData.id;
        for (const c of mappedConflict) delete updateData[c];
        const doUpdate = sql.match(/DO\s+UPDATE\s+SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|$)/i)?.[1];
        if (doUpdate) {
          for (const assign of splitTopLevel(doUpdate)) {
            const am = assign.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*([\s\S]+)$/);
            if (!am) continue;
            const col = camelCol(am[1]);
            const expr = am[2].trim();
            const inc = expr.match(
              new RegExp(`^"?${am[1]}"?\\s*\\+\\s*(?:\\$(\\d+)|(\\d+))`),
            );
            if (inc)
              updateData[col] = {
                increment: Number(
                  inc[2] ?? params[Number(inc[1]) - 1],
                ),
              };
            else if (/^EXCLUDED\./i.test(expr)) updateData[col] = mirrorData[col];
            else if (/now\(\)|CURRENT_TIMESTAMP/i.test(expr)) updateData[col] = new Date();
          }
        }
        const cleanRow = (r: Row): Row => {
          const c: Row = { ...r };
          delete c.tenantId;
          delete c.createdAt;
          delete c.updatedAt;
          for (const col of numericCols)
            if (typeof c[col] === 'string') c[col] = Number(c[col]);
          for (const [k, v] of Object.entries(c))
            if (
              typeof v === 'string' &&
              /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)
            )
              c[k] = new Date(v.endsWith('Z') ? v : `${v}Z`);
          return c;
        };
        const args =
          method === 'upsert'
            ? { where, create: mirrorData, update: updateData }
            : method === 'createMany'
              ? {
                  data: rows.map(cleanRow),
                  ...(/ON\s+CONFLICT[\s\S]*DO\s+NOTHING/i.test(sql)
                    ? { skipDuplicates: true }
                    : {}),
                }
              : { data: mirrorData };
        if (method !== 'createMany' || out.length === 0) {
          const value = await d[method](args);
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const ret = flattenRow(value as Row);
            for (const k of Object.keys(ret))
              if (ret[k] === undefined) delete ret[k];
            Object.assign(row, ret);
          }
        }
      }
      const existing = storeRows(table).findIndex((r) => r.id === row.id);
      if (existing >= 0) storeRows(table)[existing] = row;
      else storeRows(table).push(row);
      out.push(projectRow(sql, { ...row }));
    }
    return out;
  }

  async function update(sql: string, params: unknown[]): Promise<Row[]> {
    const m = sql.match(/UPDATE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    const table = m?.[1] ?? '';
    const setPart = sql.match(/\bSET\b(.+?)(?:\bWHERE\b|\bRETURNING\b|$)/is)?.[1] ?? '';
    const data: Row = {};
    for (const assign of splitTopLevel(setPart)) {
      const am = assign.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*(.+)$/s);
      if (!am) continue;
      const col = am[1] === 'tenant_id' ? 'tenantId' : am[1];
      const expr = am[2].trim();
      const p = expr.match(/\$(\d+)/);
      const arith = expr.match(
        new RegExp(`"?${col}"?\\s*([+-])\\s*(?:\\$(\\d+)|(\\d+(?:\\.\\d+)?))`),
      );
      if (arith && /(?:^|GREATEST\s*\()\s*"?[A-Za-z_]/i.test(expr))
        data[col] =
          arith[1] === '-'
            ? { decrement: Number(arith[3] ?? params[Number(arith[2]) - 1]) }
            : { increment: Number(arith[3] ?? params[Number(arith[2]) - 1]) };
      else if (/jsonb_build_object/i.test(expr)) {
        const obj: Row = {};
        const pairRe = /'([^']+)'\s*,\s*\$(\d+)/g;
        let pm: RegExpExecArray | null;
        while ((pm = pairRe.exec(expr))) obj[pm[1]] = params[Number(pm[2]) - 1];
        data[col] = obj;
      } else if (p && !/[+\-*/]/.test(expr.replace(/\$\d+/, '').replace(/::[A-Za-z_"]+/g, '')))
        data[col] = params[Number(p[1]) - 1];
      else if (p) data[col] = params[Number(p[1]) - 1];
      else if (/^NULL$/i.test(expr)) data[col] = null;
      else if (/^'.*'$/.test(expr)) data[col] = expr.slice(1, -1);
      else if (/^(true|false)$/i.test(expr)) data[col] = /^true$/i.test(expr);
      else if (/^-?\d+(\.\d+)?$/.test(expr)) data[col] = Number(expr);
      else if (/now\(\)|CURRENT_TIMESTAMP/i.test(expr)) data[col] = new Date();
    }
    const where = whereObject(sql, params);
    const base =
      applyWhere(storeRows(table), sql, params)[0] ??
      (await fixtureRows(table, sql, params))?.[0] ??
      {};
    const row: Row = { ...base, ...data, updatedAt: new Date() };
    if (row.id === undefined && where.id !== undefined) row.id = where.id;
    const d = delegate(table);
    const single = typeof where.id === 'string' || typeof where.id === 'number';
    // Mirror to updateMany when defined; specs that only mock the
    // singular update still assert the write (WHERE may key on a
    // unique non-id column, e.g. orderId).
    const method =
      d && isMock(d.updateMany) && !single
        ? 'updateMany'
        : d && isMock(d.update)
          ? 'update'
          : 'updateMany';
    if (d && isMock(d[method])) {
      const mirrorData: Row = { ...data };
      delete mirrorData.tenantId;
      delete mirrorData.createdAt;
      delete mirrorData.updatedAt;
      for (const [k, v] of Object.entries(mirrorData))
        if (typeof v === 'string' && /^\s*[{[]/.test(v)) {
          try { mirrorData[k] = JSON.parse(v); } catch { /* keep string */ }
        }
      for (const [k, v] of Object.entries(mirrorData))
        if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) &&
            /(amount|spend|cost|rate|total|price|budget|value|balance|quantity|count|salary)$/i.test(k))
          mirrorData[k] = Number(v);
      for (const [k, v] of Object.entries(mirrorData))
        if (
          typeof v === 'string' &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)
        )
          mirrorData[k] = new Date(v.endsWith('Z') ? v : `${v}Z`);
      const mirrorWhere: Row = { ...where };
      delete mirrorWhere.tenantId;
      const value = await d[method]({ where: mirrorWhere, data: mirrorData });
      if (value && typeof value === 'object' && !Array.isArray(value) && method === 'update') {
        const ret = flattenRow(value as Row);
        for (const k of Object.keys(ret))
          if (ret[k] === undefined) delete ret[k];
        Object.assign(row, data, ret);
      }
    }
    const idx = storeRows(table).findIndex((r) => r.id === row.id);
    if (idx >= 0) storeRows(table)[idx] = row;
    else if (row.id !== undefined) storeRows(table).push(row);
    // UPDATE ... WHERE id = ANY($n) RETURNING id: one row per id
    // (count-asserted claim updates rely on the row count).
    const anyIds =
      where.id && typeof where.id === 'object' && Array.isArray(where.id.in)
        ? (where.id.in as unknown[])
        : undefined;
    if (anyIds && /\bRETURNING\b/i.test(sql))
      return anyIds.map((id) => projectRow(sql, { ...row, id }));
    return [projectRow(sql, { ...row })];
  }

  async function remove(sql: string, params: unknown[]): Promise<Row[]> {
    const m = sql.match(/DELETE\s+FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    const table = m?.[1] ?? '';
    const where = whereObject(sql, params);
    const base =
      applyWhere(storeRows(table), sql, params)[0] ??
      (await fixtureRows(table, sql, params))?.[0] ??
      { ...where };
    const d = delegate(table);
    const method =
      d && isMock(d.deleteMany) && where.id === undefined
        ? 'deleteMany'
        : d && isMock(d.delete)
          ? 'delete'
          : 'deleteMany';
    if (d && isMock(d[method])) {
      const mirrorWhere: Row = { ...where };
      delete mirrorWhere.tenantId;
      await d[method]({ where: mirrorWhere });
    }
    const idx = storeRows(table).findIndex((r) => r.id === (base as Row).id);
    if (idx >= 0) storeRows(table).splice(idx, 1);
    return [projectRow(sql, { ...(base as Row) })];
  }

  async function query(sql: string, params: unknown[] = []): Promise<Row[]> {
    calls.push({ sql, params });
    if (process.env.SQL_FAKE_DEBUG)
      console.log('[sql-fake]', sql.replace(/\s+/g, ' ').slice(0, 3000), JSON.stringify(params));
    // Specs whose only fixture is a $queryRawUnsafe simulator (raw-SQL
    // batch jobs) keep that simulator as the tx.query handler.
    const raw = prisma?.$queryRawUnsafe;
    const delegateKeys = Object.keys(prisma ?? {}).filter(
      (k) => !k.startsWith('$') && !k.startsWith('__') &&
        !['withTenant', 'withPlatform', 'withLookup', 'readTenantPipelined'].includes(k),
    );
    if (isMock(raw) && (raw.getMockImplementation?.() || !raw.mock) && delegateKeys.length === 0) {
      const rows = await raw(sql, ...params);
      return Array.isArray(rows) ? rows : [];
    }
    const head = sql.trimStart().slice(0, 12).toUpperCase();
    const dbg = (rows: Row[]) => {
      if (process.env.SQL_FAKE_DEBUG)
        console.log('[sql-fake:rows]', rows.length, JSON.stringify(rows[0] ?? null)?.slice(0, 400));
      return rows;
    };
    if (head.startsWith('WITH')) {
      if (/\bINSERT\s+INTO\b/i.test(sql)) return dbg(await insert(sql, params));
      if (/\bUPDATE\s+\"?[A-Za-z_]/i.test(sql) && !/\bSELECT\b[\s\S]*\bUPDATE\b/i.test(sql.slice(0, sql.search(/\bUPDATE\b/i))))
        return dbg(await update(sql, params));
      if (/\bDELETE\s+FROM\b/i.test(sql)) return dbg(await remove(sql, params));
      return dbg(await select(sql, params));
    }
    if (head.startsWith('SELECT')) return dbg(await select(sql, params));
    if (head.startsWith('INSERT')) return dbg(await insert(sql, params));
    if (head.startsWith('UPDATE')) return dbg(await update(sql, params));
    if (head.startsWith('DELETE')) return dbg(await remove(sql, params));
    return [];
  }

  const tx = { query };
  async function withTenant(tenantId: string, fn: (t: any) => Promise<any>): Promise<any> {
    const run = async () => {
      const txMock = prisma?.$transaction;
      if (isMock(txMock) && (txMock.getMockImplementation?.() || !txMock.mock)) {
        let result: any;
        let ran = false;
        await txMock(async (txObj: any) => {
          ran = true;
          const prev = txDelegates;
          txDelegates = txObj;
          try {
            result = await fn(tx);
          } finally {
            txDelegates = prev;
          }
          return result;
        });
        if (ran) return result;
      }
      return fn(tx);
    };
    if (tenantId && tenantStorage.getStore()?.tenantId !== tenantId) {
      return tenantStorage.run({ tenantId, slug: 'test' } as never, run);
    }
    return run();
  }

  const database: any = {
    withTenant,
    withPlatform: async (fn: (t: any) => Promise<any>) => fn(tx),
    withLookup: async (_purpose: string, fn: (t: any) => Promise<any>) => fn(tx),
    withSystemLookup: async (
      _purpose: string,
      fn: (t: any) => Promise<any>,
    ) => fn(tx),
    readTenantPipelined: async (
      _tenantId: string,
      sql: string,
      params: unknown[] = [],
    ) => query(sql, params),
    __calls: calls,
    __store: store,
    __clear: () => {
      store.clear();
      calls.length = 0;
      pool.length = 0;
      poolSeen = new WeakMap();
      txDelegates = undefined;
    },
  };
  return database;
}

/** Attach withTenant et al. onto a Prisma mock; returns the same object. */
export function attachSqlFake<T extends object>(prisma: T): T {
  if (!prisma || typeof prisma !== 'object') return prisma;
  if ((prisma as any).__sqlAttached) {
    // Re-attaching the same shared mock in beforeEach means a
    // fresh test: reset the in-memory DB so rows written by an
    // earlier test cannot leak into this one.
    (prisma as any).__sqlClear?.();
    return prisma;
  }
  const database = makeSqlDatabase(prisma);
  Object.assign(prisma as any, {
    withTenant: database.withTenant,
    withPlatform: database.withPlatform,
    withLookup: database.withLookup,
    withSystemLookup: database.withSystemLookup,
    readTenantPipelined: database.readTenantPipelined,
    __sqlCalls: database.__calls,
    __sqlStore: database.__store,
    __sqlClear: database.__clear,
    __sqlAttached: true,
  });
  return prisma;
}

/**
 * Wrap a queue-based fake DatabaseService (packet specs): queued row
 * sets still answer in order (SQL-shape assertions keep working), but
 * INSERT/UPDATE/DELETE legs the queue never anticipated (they used to
 * be Prisma legs) fall through to the SQL fake over the Prisma mock,
 * which synthesizes the row and mirrors the write assertion.
 */
export function withSqlWriteFallback(database: any, prisma: any): any {
  if (!database?.withTenant) return attachSqlFake(prisma);
  const fake = attachSqlFake(prisma);
  return {
    ...database,
    withTenant: (tenantId: string, fn: (tx: any) => Promise<any>, opts?: unknown) =>
      database.withTenant(
        tenantId,
        async (tx: any) =>
          fn({
            query: async (sql: string, params: unknown[] = []) => {
              const rows = await tx.query(sql, params);
              if (
                Array.isArray(rows) &&
                rows.length === 0 &&
                /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)
              ) {
                return fake.withTenant(tenantId, (ftx: any) =>
                  ftx.query(sql, params),
                );
              }
              return rows;
            },
          }),
        opts,
      ),
  };
}
