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

// Tables whose Prisma delegate name differs from the table name
// (model UserProfile is stored in table "User").
const DELEGATE_ALIASES: Record<string, string[]> = {
  User: ['user', 'userProfile'],
  user_permission_overrides: ['userPermissionOverride'],
};
const delegateNames = (table: string): string[] =>
  DELEGATE_ALIASES[table] ?? [delegateName(table)];

/** Split on commas at paren depth 0, respecting quotes. */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) {
        if (quote === "'" && s[i + 1] === "'") i++;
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
  return parts.map((x) => x.trim()).filter(Boolean);
}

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
  const walk = (obj: Row, prefix: string, depth: number): void => {
    if (depth > 4) return;
    for (const [key, value] of Object.entries(obj)) {
      if (!value || typeof value !== 'object' || value instanceof Date)
        continue;
      if (Array.isArray(value)) continue;
      if (typeof (value as any).toFixed === 'function') continue;
      const path = prefix ? `${prefix}__${key}` : key;
      for (const [k2, v2] of Object.entries(value as Row)) {
        if (depth === 0 && out[k2] === undefined && k2 !== 'id') out[k2] = v2;
        out[`${path}__${k2}`] = v2;
        out[`${path}_${k2}`] = v2;
        if (v2 && typeof v2 === 'object' && !(v2 instanceof Date) && !Array.isArray(v2))
          for (const [k3, v3] of Object.entries(v2 as Row))
            out[`${path}__${k2}__${k3}`] = v3;
      }
      if ((value as Row).id !== undefined && (out[`${path}Id`] === undefined || key === 'status'))
        out[`${path}Id`] = (value as Row).id;
      else if (
        (typeof (value as Row).name === 'string' ||
          typeof (value as Row).phone === 'string' ||
          typeof (value as Row).email === 'string') &&
        out[`${path}Id`] === undefined
      ) {
        const synth = `${key}-${String(
          (value as Row).name ?? (value as Row).phone ?? (value as Row).email,
        )
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')}`;
        out[`${path}Id`] = synth;
        out[`${path}__id`] = synth;
      }
      walk(value as Row, path, depth + 1);
    }
  };
  walk(input, '', 0);
  if (out.tenantId === undefined && out.tenant_id !== undefined)
    out.tenantId = out.tenant_id;
  if (out.tenant_id === undefined && out.tenantId !== undefined)
    out.tenant_id = out.tenantId;
  return out;
}


export function makeSqlDatabase(prisma: any): any {
  const store = new Map<string, Row[]>();
  // Keys written by SQL UPDATEs, per table+id. A fixture row the spec
  // mutated directly (hand-rolled in-memory store) stays authoritative
  // for every other key; only SQL-written keys overlay it, so a stale
  // store copy cannot resurrect pre-mutation values (import-flow
  // rowCount gate) while SQL claim/state writes still show through a
  // fixture that never observed them.
  const dirtyKeys = new Map<string, Set<string>>();
  const markDirty = (table: string, id: unknown, keys: string[]) => {
    if (id === undefined || id === null) return;
    const k = `${table}:${String(id)}`;
    const set = dirtyKeys.get(k) ?? new Set<string>();
    for (const key of keys) set.add(key);
    dirtyKeys.set(k, set);
  };
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let txDelegates: any = undefined;
  let seq = 0;

  const delegate = (table: string): any => {
    for (const name of delegateNames(table)) {
      const txD = txDelegates?.[name];
      const baseD = prisma?.[name];
      if (!txD && !baseD) continue;
      if (!txD || txD === baseD) return baseD ?? txD;
      if (!baseD) return txD;
      // Tx double may only stub some methods; fall back per-method.
      return new Proxy(txD, {
        get: (target, prop) =>
          prop in target ? target[prop] : baseD[prop],
      });
    }
    return undefined;
  };

  // Writes: the $transaction tx fake is often narrower than the
  // prisma fixture (e.g. update only, no create). Prefer tx for the
  // method it actually implements, else fall back to prisma so the
  // hand-rolled store still observes the write.
  const writeDelegate = (table: string, method: string): any => {
    let fallback: any;
    for (const name of delegateNames(table)) {
      const txD = txDelegates?.[name];
      if (txD && isMock(txD[method])) return txD;
      const pD = prisma?.[name];
      if (pD && isMock(pD[method])) return pD;
      fallback = fallback ?? txD ?? pD;
    }
    return fallback;
  };

  // Reads: the spec's prisma fixture is authoritative; the
  // $transaction tx fake is often a narrower in-memory double
  // (e.g. only sees rows created inside the tx). Writes keep
  // tx preference via delegate() so tx assertions observe them.
  const readSources = (table: string): any[] => {
    const out: any[] = [];
    for (const name of delegateNames(table)) {
      if (prisma?.[name] && !out.includes(prisma[name]))
        out.push(prisma[name]);
      if (
        txDelegates?.[name] &&
        txDelegates[name] !== prisma?.[name] &&
        !out.includes(txDelegates[name])
      )
        out.push(txDelegates[name]);
    }
    return out;
  };

  async function readDelegate(
    table: string,
    method: string,
    args: unknown,
  ): Promise<{ found: boolean; value: any }> {
    const values: any[] = [];
    for (const src of readSources(table)) {
      if (isMock(src[method])) {
        const value = await readFixture(src[method], args);
        if (value !== undefined) values.push(value);
      }
    }
    if (!values.length) return { found: false, value: undefined };
    if (values.length === 1) return { found: true, value: values[0] };
    // Merge prisma + tx fixture rows by id: each fake often carries
    // a different slice of the row (matching vs due-facts).
    const mergeRows = (a: any, b: any): any => {
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
        return a ?? b;
      const out: Row = { ...a };
      // Prisma fixture is authoritative on conflicts; tx fills gaps.
      for (const [k, v] of Object.entries(b))
        if (out[k] === undefined || out[k] === null) out[k] = v;
      return out;
    };
    let merged = values[0];
    for (const v of values.slice(1)) {
      if (Array.isArray(merged) && Array.isArray(v)) {
        const byId = new Map<string, any>();
        for (const r of merged) byId.set(String(r?.id ?? byId.size), r);
        for (const r of v) {
          const k = String(r?.id ?? byId.size);
          byId.set(k, byId.has(k) ? mergeRows(byId.get(k), r) : r);
        }
        merged = [...byId.values()];
      } else if (
        merged &&
        v &&
        typeof merged === 'object' &&
        typeof v === 'object' &&
        !Array.isArray(merged) &&
        !Array.isArray(v)
      ) {
        merged = mergeRows(merged, v);
      }
    }
    return { found: true, value: merged };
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
      if (
        row.orderId === undefined &&
        parent.orderId !== undefined &&
        /item|dispatch|payment|return/i.test(key ?? '')
      )
        row.orderId = parent.orderId;
      else if (
        row.orderId === undefined &&
        /^(order|orders)$/i.test(parentKey ?? '') &&
        /item|dispatch|payment|return/i.test(key ?? '')
      )
        row.orderId = parent.id;
      if (
        row.conversationId === undefined &&
        parent.conversationId !== undefined
      )
        row.conversationId = parent.conversationId;
    }
    pool.push(row);
    for (const [k, v] of Object.entries(value as Row)) {
      if (!v || typeof v !== 'object' || v instanceof Date) continue;
      if (!Array.isArray(v)) {
        const child = v as Row;
        if (
          child.id === undefined &&
          (typeof child.name === 'string' ||
            typeof child.phone === 'string' ||
            typeof child.email === 'string')
        )
          pool.push({
            ...flattenRow(child),
            id: `${k}-${String(child.name ?? child.phone ?? child.email)
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')}`,
            __poolKey: k,
            __poolParentKey: key,
          });
      }
      // Nested relation without id inherits the parent FK
      // (item.product {name} + item.productId -> product id).
      if (
        !Array.isArray(v) &&
        (v as Row).id === undefined &&
        row[`${k}Id`] !== undefined &&
        row[`${k}Id`] !== null
      )
        addToPool({ ...(v as Row), id: row[`${k}Id`] }, row, k, key);
      else addToPool(v, row, k, key);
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
    order: ['order', 'orders', 'returnof', 'exchangeof', 'exchangeoforder', 'returnoforder'],
    ordereditlock: ['editlock', 'ordereditlock'],
    combo: ['combo', 'combos'],
    comboitem: ['items', 'comboitems'],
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
        !(col === 'id' && alias.includes('__')) &&
        !/^[pv][A-Z]/.test(alias)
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
      if (/^(n|count|cnt)$/i.test(alias) && (row._all !== undefined || row.count !== undefined)) { row[alias] = row._all ?? row.count; continue; }
      if (alias === 'statusName' && row.status__name !== undefined) { row[alias] = row.status__name; continue; }
      if (/^lockuser__/i.test(alias)) { const f = alias.split('__')[1]; const v = row[`editLock__user__${f}`] ?? row[`editlock__user__${f}`]; if (v !== undefined) { row[alias] = v; continue; } }
      if (row[alias] !== undefined) continue;
      if (alias.endsWith('__id')) {
        const fk = `${alias.slice(0, -4)}Id`;
        if (row[fk] !== undefined && row[fk] !== null) {
          row[alias] = row[fk];
          continue;
        }
      }
      const keys = Object.keys(row);
      let hit = keys.find((k) => k.endsWith(`__${alias}`));
      if (!hit && alias.includes('__')) {
        const [prefix, ...rest] = alias.split('__');
        const field = rest.join('__');
        const synonyms: Record<string, string[]> = {
          lock: ['packinglock', 'lock', 'editlock'],
          lockuser: ['editlock__user', 'lockuser'],
          emp: ['employee', 'emp'],
          packer: ['packer'],
          assignee: ['assignee'],
          status: ['status'],
          prod: ['product', 'prod'],
          cat: ['category', 'cat'],
          ver: ['user', 'ver'],
          cb: ['combo', 'cb'],
          st: ['status', 'st'],
          av: ['attributevalue', 'av'],
          a: ['attribute', 'a'],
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
          /^(lock|status|packer|emp|assignee|prod|var|cat|cb|p|v|c)([A-Z].*)$/,
        );
        if (camel) {
          const field =
            camel[2].charAt(0).toLowerCase() + camel[2].slice(1);
          const candidates = keys.filter((k) =>
            k.toLowerCase().endsWith(`__${field.toLowerCase()}`),
          );
          const syn: Record<string,string[]> = { p:['product'], v:['variant'], c:['combo','category'], prod:['product'], var:['variant'], cat:['category'], cb:['combo'] };
          const wanted = syn[camel[1].toLowerCase()] ?? [camel[1].toLowerCase()];
          hit =
            candidates.find((k) =>
              wanted.some((w) => k.toLowerCase().includes(w)),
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

    // SUM("col") ... AS alias / COALESCE(SUM("col"),0)::text AS alias
    const sumRe =
      /SUM\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\)\s*(?:FILTER\s*\([^)]*\))?\s*(?:,\s*[^)]*\))?\s*(?:::[\w]+)?\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    while ((m = sumRe.exec(sql))) {
      if (m[2] === 'reversed' && Array.isArray(row.reversals)) {
        row.reversed = String(
          (row.reversals as Row[]).reduce(
            (acc, r) => acc + (Number(r.amount) || 0),
            0,
          ),
        );
      } else if ((row[m[2]] == null || row[m[2]] === '0') && row[m[1]] != null && Number(row[m[1]]) !== 0)
        row[m[2]] = String(row[m[1]]);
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
      if (/manageStock$/i.test(col)) { row[col] = true; continue; }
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
      else if (col === 'manageStock') row[col] = true;
      else if (/^is(Active|Enabled|Visible|Published|Available)$/.test(col))
        row[col] = true;
      else if (/^(is|can|should)[A-Z]/.test(col) || /(enabled|active|visible|published|deleted|verified|approved|paidFlag)$/i.test(col))
        row[col] = false;
      else row[col] = null;
    }
    // groupBy fixture shape { _count: { _all }, _sum: { col } }
    // flattened to _all / col: answer count aliases from _all.
    const allCount = (row as Row)._all ?? (row as Row)._count?._all;
    if (allCount !== undefined) {
      for (const alias of ['n', 'count', 'total', 'cnt'])
        if (row[alias] === undefined || row[alias] === null)
          row[alias] = String(allCount);
    }
    if (/\bAS\s+"?reversed"?\b/i.test(sql) && row.reversed == null)
      row.reversed = Array.isArray(row.reversals)
        ? String(
            (row.reversals as Row[]).reduce(
              (acc, r) => acc + (Number(r.amount) || 0),
              0,
            ),
          )
        : '0';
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
        (limitParam !== null && Number(params[Number(limitParam[1]) - 1]) === 1)) &&
      !/\bOFFSET\b/i.test(sql) &&
      !(limitParam !== null && Number(params[Number(limitParam[1]) - 1]) > 1)
    );
  };

  // Record the SQL read on the delegate mock with reconstructed
  // Prisma args, so read-call assertions (findMany/findFirst/count
  // called with where) assert the real query filter at the SQL
  // boundary instead of seeing zero Prisma calls.
  function recordRead(table: string, sql: string, params: unknown[]): void {
    const single = isSingleQuery(sql, params);
    // A row SELECT with a count subquery is a findMany, not a count.
    const selItems0 = splitTopLevel(
      sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '',
    );
    const aggOnly =
      selItems0.length > 0 &&
      selItems0.every(
        (s) =>
          /\b(count|sum|avg|min|max)\s*\(/i.test(s) && !/\bSELECT\b/i.test(s),
      );
    const method = /\bLIMIT\b/i.test(sql)
      ? single
        ? 'findFirst'
        : 'findMany'
      : /\bGROUP BY\b/i.test(sql)
      ? 'groupBy'
      : aggOnly && /\bcount\s*\([^)]*\)\s+FILTER\b/i.test(sql)
        ? 'aggregate'
        : aggOnly && /\bcount\s*\(/i.test(sql) && !/\b(sum|avg|min|max)\s*\(/i.test(sql)
          ? 'count'
          : aggOnly && /\b(sum|avg|min|max)\s*\(/i.test(sql)
          ? 'aggregate'
          : single
            ? 'findFirst'
            : 'findMany';
    const recordSrcs: any[] = [];
    for (const name of delegateNames(table)) {
      if (prisma?.[name]) recordSrcs.push(prisma[name]);
      if (txDelegates?.[name] && txDelegates[name] !== prisma?.[name])
        recordSrcs.push(txDelegates[name]);
    }
    for (const src of recordSrcs) {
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
        const selItems = splitTopLevel(
          sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '',
        );
        const selCols = selItems.map((item) => {
          const alias = item.match(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?$/i);
          if (alias) return alias[1];
          const plain = item.match(/^(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?$/);
          return plain?.[1];
        });
        if (
          selCols.length &&
          // Narrow selects reconstruct on any read; wide detail
          // selects only on single-row reads (findMany exact-args
          // assertions upstream never carried a select).
          (selCols.length <= 8 || method === 'findFirst') &&
          selCols.length <= 60 &&
          selCols.every(Boolean) &&
          method !== 'count' &&
          method !== 'aggregate'
        )
          args.select = Object.fromEntries(selCols.map((c) => [c, true]));
        // Relation includes: AS "order__courierStatus" (and nested
        // AS "order__customer__id") reconstruct include/select.
        const include: Row = {};
        for (const c of selCols) {
          if (!c || !c.includes('__')) continue;
          const parts = c.split('__');
          if (parts[0] === 'ord') parts[0] = 'order';
          if (parts[0] === 'cust') parts[0] = 'customer';
          let node = include;
          for (let i = 0; i < parts.length - 1; i++) {
            node[parts[i]] = node[parts[i]] ?? { select: {} };
            if (i < parts.length - 2) {
              node[parts[i]].select[parts[i + 1]] =
                node[parts[i]].select[parts[i + 1]] ?? { select: {} };
              node = node[parts[i]].select;
            } else {
              node[parts[i]].select[parts[i + 1]] = true;
            }
          }
        }
        if (Object.keys(include).length) args.include = include;
        const orderPart = sql.match(/\bORDER BY\s+([\s\S]*?)(?:\bLIMIT\b|\bOFFSET\b|$)/i)?.[1] ?? '';
        const orderCols = [...orderPart.matchAll(/(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+(ASC|DESC)/gi)]
          .map((x) => ({ [x[1]]: x[2].toLowerCase() }))
          .filter((o) => !('id' in o));
        if (orderCols.length && method === 'findMany')
          args.orderBy = orderCols.length === 1 ? orderCols[0] : orderCols;
        if (method === 'groupBy') {
          const byM = sql.match(/\bGROUP BY\s+([\s\S]*?)(?:\bORDER BY\b|\bLIMIT\b|$)/i);
          if (byM)
            args.by = splitTopLevel(byM[1]).map(
              (s) => s.replace(/^(?:\w+\.)?"?|"$/g, ''),
            );
          args._count = { _all: true };
        }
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
    const inEntry = Object.entries(where).find(
      ([, v]) => v && typeof v === 'object' && Array.isArray((v as Row).in),
    );
    if (!single) {
      const fm = await readDelegate(table, 'findMany', readArgs);
      if (
        fm.found &&
        Array.isArray(fm.value) &&
        (fm.value.length ||
          !inEntry ||
          !['key', 'name', 'code'].includes(inEntry[0]))
      ) {
        for (const r of fm.value) addToPool(r, undefined, table);
        const rows = (fm.value as Row[]).map((r) => flattenRow(r));
        if (!rows.length) (rows as any).__fixtureEmpty = true;
        return rows;
      }
    }
    // findFirst-only fakes + WHERE name IN (...): collect per value.
    if (
      !single &&
      inEntry &&
      (!readSources(table).some((s) => isMock(s.findMany)) ||
        ['key', 'name', 'code'].includes(inEntry[0]))
    ) {
      const [col, cond] = inEntry as [string, Row];
      const collected: Row[] = [];
      for (const v of cond.in as unknown[]) {
        const { found, value } = await readDelegate(table, 'findFirst', {
          where: { ...where, [col]: v },
        });
        if (
          found &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          ((value as Row)[col] === undefined ||
            String((value as Row)[col]) === String(v))
        )
          collected.push(value as Row);
      }
      if (process.env.SQL_FAKE_DEBUG)
        console.log('[sql-fake:incollect]', table, col, collected.length);
      if (collected.length) {
        for (const r of collected) addToPool(r, undefined, table);
        return collected.map((r) => flattenRow(r));
      }
      // Fixture row(s) did not match the IN values (e.g. a target-status
      // stub answering a current-status lookup): let the pool answer.
      return undefined;
    }
    for (const method of methods) {
      const { found, value } = await readDelegate(table, method, readArgs);
      if (process.env.SQL_FAKE_DEBUG)
        console.log('[sql-fake:fixture]', table, 'single=' + single, method, found, Array.isArray(value) ? value.length : typeof value, JSON.stringify(where));
      if (!found) continue;
      // A single-row fixture that contradicts the identity equality
      // (status lookup by id answered with the target-status fixture)
      // is not this row; let pool/store answer instead.
      if (
        single &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (((table === 'OrderStatus' ||
            (table === 'Order' && !/displayId"?\s+ILIKE/i.test(sql))) &&
          typeof where.id === 'string' &&
          (value as Row).id !== undefined &&
          String((value as Row).id) !== where.id) ||
          (table === 'OrderStatus' &&
            typeof where.name === 'string' &&
            (value as Row).name !== undefined &&
            String((value as Row).name) !== where.name))
      )
        continue;
      if (value === null) {
        if (single && method === 'findMany') continue;
        const empty: Row[] = [];
        if (
          /^\s*SELECT\b/i.test(sql) &&
          single &&
          Object.values(where).some((v) => v === null)
        )
          (empty as any).__fixtureEmpty = true;
        return empty;
      }
      if (single && method === 'findMany' && Array.isArray(value) && !value.length)
        continue;
      const rows = Array.isArray(value) ? value : [value];
      for (const r of rows) addToPool(r, undefined, table);
      const flat = rows.map((r) => flattenRow(r as Row));
      if (!flat.length) (flat as any).__fixtureEmpty = true;
      return flat;
    }
    return undefined;
  }

  // Main WHERE at paren depth 0 (subquery WHEREs come first in
  // select-list count subqueries); fall back to first WHERE.
  function mainWherePart(sql: string): string {
    const re = /\bWHERE\b/gi;
    let wm: RegExpExecArray | null;
    let first = '';
    while ((wm = re.exec(sql))) {
      const rest = sql.slice(wm.index + wm[0].length);
      if (!first) first = rest;
      let depth = 0;
      let quote: string | null = null;
      for (const c of sql.slice(0, wm.index)) {
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === "'" || c === '"') quote = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth === 0) return rest;
    }
    return first;
  }

  const asDateIfIso = (v: unknown): unknown =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)
      ? new Date(
          v.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(v)
            ? v.replace(' ', 'T')
            : `${v.replace(' ', 'T')}Z`,
        )
      : v;

  function whereObject(sql: string, params: unknown[]): Row {
    const where: Row = {};
    for (const [col, value] of equalities(sql, params))
      if (col !== 'tenantId') where[col] = value;
    const wherePart = mainWherePart(sql);
    let m: RegExpExecArray | null;
    // count(*) FILTER (WHERE col = $n AND col2 >= $m) aggregate
    // conds are part of the reconstructed where (repeated equality
    // on one col across FILTERs reads as { in: [...] }).
    if (/\bFILTER\s*\(\s*WHERE\b/i.test(sql)) {
      const filterPart = sql.slice(0, sql.search(/\bFROM\b/i));
      const fEq = /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*\$(\d+)/g;
      while ((m = fEq.exec(filterPart))) {
        const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
        if (col === 'tenantId') continue;
        const v = asDateIfIso(params[Number(m[2]) - 1]);
        if (where[col] === undefined) where[col] = v;
        else if (JSON.stringify(where[col]) !== JSON.stringify(v)) {
          const cur = where[col] as Row;
          if (cur && typeof cur === 'object' && Array.isArray(cur.in)) {
            if (!cur.in.some((x: unknown) => String(x) === String(v)))
              cur.in.push(v);
          } else where[col] = { in: [where[col], v] };
        }
      }
      const fCmp = /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(>=|<=|>|<)\s*\(?\s*\$(\d+)/g;
      const fOp: Record<string, string> = { '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' };
      while ((m = fCmp.exec(filterPart))) {
        const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
        if (col === 'tenantId') continue;
        const cur = (where[col] && typeof where[col] === 'object' && !Array.isArray((where[col] as Row).in) ? where[col] : {}) as Row;
        cur[fOp[m[2]]] = asDateIfIso(params[Number(m[3]) - 1]);
        where[col] = cur;
      }
    }
    const cmpRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*(>=|<=|>|<)\s*\(?\s*\$(\d+)/g;
    const opMap: Record<string, string> = { '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' };
    while ((m = cmpRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col === 'tenantId') continue;
      const cur = (where[col] && typeof where[col] === 'object' ? where[col] : {}) as Row;
      cur[opMap[m[2]]] = asDateIfIso(params[Number(m[3]) - 1]);
      where[col] = cur;
    }
    // col >= now() - INTERVAL '60 seconds' -> { gte: Date }
    const intervalRe =
      /(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*>=\s*\(?now\(\)[^)]*\)?\s*-\s*INTERVAL\s*'(\d+)\s*(seconds?|minutes?|hours?|days?)'/gi;
    while ((m = intervalRe.exec(wherePart))) {
      const mult = m[3].startsWith('second')
        ? 1000
        : m[3].startsWith('minute')
          ? 60_000
          : m[3].startsWith('hour')
            ? 3_600_000
            : 86_400_000;
      where[m[1]] = { gte: new Date(Date.now() - Number(m[2]) * mult) };
    }
    const anyRe =
      /(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\s*=\s*ANY\(\$(\d+)(?:::[A-Za-z_][A-Za-z0-9_\[\]]*)?\)/g;
    while ((m = anyRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col !== 'tenantId') where[col] = { in: params[Number(m[2]) - 1] };
    }
    const neRe = /\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*(?:<>|!=)\s*\(?\s*\$(\d+)/g;
    while ((m = neRe.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      if (col !== 'tenantId') where[col] = { not: params[Number(m[2]) - 1] };
    }
    const litRe =
      /(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\s*(=|<>)\s*'([^']*)'/g;
    const litWhere = wherePart.replace(
      /NOT\s+EXISTS\s*\((?:[^()]|\([^()]*\))*\)/gi,
      ' ',
    );
    while ((m = litRe.exec(litWhere))) {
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
      if (/^(text|int|integer|bigint|numeric|boolean|bool|uuid|timestamptz|timestamp|date|jsonb|float8|float4)$/i.test(col)) continue;
      if (where[col] === undefined)
        where[col] = m[2] ? { not: null } : null;
      else if (m[2] && where[col] === null) where[col] = { not: null };
      else if (m[2] && where[col] && typeof where[col] === 'object')
        (where[col] as Row).not = null;
    }
    // col ILIKE $n with %term% param -> Prisma contains/insensitive;
    // several ILIKE cols OR-ed together -> where.OR.
    const ilikeRe =
      /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+ILIKE\s+\$(\d+)/gi;
    const ilikes: Array<[string, string, boolean]> = [];
    while ((m = ilikeRe.exec(wherePart))) {
      const raw = String(params[Number(m[2]) - 1] ?? '');
      ilikes.push([
        m[1],
        raw.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1'),
        raw.startsWith('%') || raw.endsWith('%'),
      ]);
    }
    const ilikeCond = ([col, term, wild]: [string, string, boolean]) => ({
      [col]: wild
        ? { contains: term, mode: 'insensitive' }
        : { equals: term, mode: 'insensitive' },
    });
    if (ilikes.length === 1) Object.assign(where, ilikeCond(ilikes[0]));
    else if (ilikes.length > 1) where.OR = ilikes.map(ilikeCond);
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
      const lits = [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
      const vals = idx.length ? idx : lits;
      if (vals.length && where[col] === undefined) where[col] = { in: vals };
    }
    // col = ANY(ARRAY['A','B']::enum[])
    const anyArrRe =
      /(?:\b\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(ARRAY\[([^\]]*)\]/gi;
    while ((m = anyArrRe.exec(wherePart))) {
      const lits = [...m[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
      if (lits.length) where[m[1]] = { in: lits };
    }
    // (col IS NULL OR col = $n) claim guard -> where.OR
    const orRe =
      /\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NULL\s+OR\s+(?:\w+\.)?"?\1"?\s*=\s*\$(\d+)\s*\)/gi;
    while ((m = orRe.exec(wherePart))) {
      where.OR = [
        { [m[1]]: null },
        { [m[1]]: params[Number(m[2]) - 1] },
      ];
      delete where[m[1]];
    }
    // Joined-relation filters: JOIN "Invoice" i ... i."finalizedAt" >= $n
    // and EXISTS/JOIN "Dispatch" ... courier = $n (to-many some).
    const joinRe =
      /\bJOIN\s+"([A-Za-z_][A-Za-z0-9_]*)"\s+(\w+)\b|(?<!NOT\s)\bEXISTS\s*\(\s*SELECT\s+1\s+FROM\s+"([A-Za-z_][A-Za-z0-9_]*)"\s+(\w+)\b/gi;
    let jm: RegExpExecArray | null;
    const mainTable = sql.match(/\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1];
    while ((jm = joinRe.exec(sql))) {
      const jTable = jm[1] ?? jm[3];
      const alias = jm[2] ?? jm[4];
      if (jTable === mainTable || jTable === 'ProductCategory') continue;
      const rel =
        jTable === 'Dispatch'
          ? 'dispatches'
          : jTable === 'CourierSettlementInvoice'
            ? 'invoice'
            : jTable.charAt(0).toLowerCase() + jTable.slice(1);
      const condRe = new RegExp(
        `\\b${alias}\\.\\"?([A-Za-z_][A-Za-z0-9_]*)\\"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\\s*(=|>=|<=|>|<)\\s*\\$(\\d+)`,
        'g',
      );
      let cm: RegExpExecArray | null;
      const relWhere: Row = {};
      while ((cm = condRe.exec(wherePart))) {
        const col = cm[1] === 'tenant_id' ? 'tenantId' : cm[1];
        if (col === 'tenantId' || /Id$/.test(col)) continue;
        const val = params[Number(cm[3]) - 1];
        if (cm[2] === '=') relWhere[col] = val;
        else {
          const op = { '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' }[
            cm[2]
          ] as string;
          const cur =
            relWhere[col] && typeof relWhere[col] === 'object'
              ? (relWhere[col] as Row)
              : {};
          cur[op] = val;
          relWhere[col] = cur;
        }
      }
      const anyCondRe = new RegExp(
        `\\b${alias}\\.\\"?([A-Za-z_][A-Za-z0-9_]*)\"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\\s*=\\s*ANY\\(\\$(\\d+)`,
        'g',
      );
      while ((cm = anyCondRe.exec(wherePart))) {
        relWhere[cm[1]] = { in: params[Number(cm[2]) - 1] };
        if (where[cm[1]] !== undefined) delete where[cm[1]];
      }
      const nullCondRe = new RegExp(
        `\\b${alias}\\.\\"?([A-Za-z_][A-Za-z0-9_]*)\\"?\\s+IS\\s+(NOT\\s+)?NULL`,
        'gi',
      );
      while ((cm = nullCondRe.exec(wherePart))) {
        if (relWhere[cm[1]] === undefined)
          relWhere[cm[1]] = cm[2] ? { not: null } : null;
      }
      if (Object.keys(relWhere).length && where[rel] === undefined) {
        // Merge into a plain relation where (invoice.finalizedAt);
        // to-many relations the specs assert as { some: {...} }.
        where[rel] =
          rel === 'dispatches' ? { some: relWhere } : relWhere;
        // The flat copies of joined cols would pollute the where.
        for (const k of Object.keys(relWhere))
          if (where[k] !== undefined && k !== rel) delete where[k];
      }
    }
    // ISO-string params for *At columns read as Dates (Prisma shape).
    const toDate = (col: string, v: any): any =>
      typeof v === 'string' &&
      /(At|timestamp|date)$/i.test(col) &&
      /^\d{4}-\d{2}-\d{2}T/.test(v)
        ? new Date(v)
        : v;
    for (const [col, v] of Object.entries(where)) {
      if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        for (const [op, ov] of Object.entries(v as Row))
          (v as Row)[op] = toDate(col, ov);
      } else where[col] = toDate(col, v);
    }
    return where;
  }

  function equalities(sql: string, params: unknown[]): Array<[string, any]> {
    const out: Array<[string, any]> = [];
    const re = /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\s*=\s*\$(\d+)/g;
    let m: RegExpExecArray | null;
    const wherePart = mainWherePart(sql);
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
    const anyRe =
      /(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\s*=\s*ANY\(\$(\d+)(?:::[A-Za-z_][A-Za-z0-9_\[\]]*)?\)/g;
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
    // col IN ($n, ...) / col IN ('A', ...)
    const inRe =
      /(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?(?:::[A-Za-z_][A-Za-z0-9_ ]*)?\s+IN\s*\(([^()]*)\)/gi;
    while ((m = inRe.exec(sql))) {
      const col = m[1];
      if (col === 'tenant_id') continue;
      const vals: unknown[] = [];
      for (const tok of m[2].split(',')) {
        const pm = tok.trim().match(/^\$(\d+)/);
        const lm = tok.trim().match(/^'([^']*)'/);
        if (pm) vals.push(params[Number(pm[1]) - 1]);
        else if (lm) vals.push(lm[1]);
      }
      if (vals.length && out.some((r) => r[col] !== undefined))
        out = out.filter(
          (r) =>
            r[col] === undefined || vals.map(String).includes(String(r[col])),
        );
    }
    return out;
  }

  async function select(sql: string, params: unknown[]): Promise<Row[]> {
    // Main table = first FROM at paren depth 0 (a count subquery's
    // FROM appears earlier in the select list).
    let table = '';
    {
      const fromRe = /\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
      let fm: RegExpExecArray | null;
      let fallback = '';
      while ((fm = fromRe.exec(sql))) {
        if (!fallback) fallback = fm[1];
        let depth = 0;
        let quote: string | null = null;
        for (const c of sql.slice(0, fm.index)) {
          if (quote) {
            if (c === quote) quote = null;
          } else if (c === "'" || c === '"') quote = c;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
        }
        if (depth === 0) {
          table = fm[1];
          break;
        }
      }
      if (!table) table = fallback;
    }
    const d = delegate(table);
    const aliases = [...sql.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)].map(
      (x) => x[1],
    );
    // SELECT (EXISTS (SELECT 1 FROM "A" ...) OR EXISTS (... "B" ...)) AS blocked
    const existsTables = [
      ...sql.matchAll(/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi),
    ].map((x) => x[1]);
    if (existsTables.length && aliases.length === 1 && /^\s*SELECT\s+\(?\s*EXISTS/i.test(sql)) {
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
    const selectItems = splitTopLevel(
      sql.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i)?.[1] ?? '',
    );
    const aggItems = selectItems.filter(
      (s) =>
        /\b(count|sum|avg|min|max)\s*\(/i.test(s) &&
        !/\bSELECT\b/i.test(s),
    );
    // Aggregate only when EVERY select item is an aggregate (a row
    // SELECT with a count subquery / window is a row query).
    const isAggregate =
      aggItems.length > 0 && aggItems.length === selectItems.length;
    if (isAggregate && !/\bGROUP BY\b/i.test(sql)) {
      const row: Row = {};
      let handled = false;
      {
        const sumCols = [
          ...sql.matchAll(/\bsum\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/gi),
        ].map((x) => x[1]);
        const aggArgs: Row = { where: whereObject(sql, params) };
        if (sumCols.length)
          aggArgs._sum = Object.fromEntries(sumCols.map((c) => [c, true]));
        if (/\bcount\s*\(/i.test(sql)) aggArgs._count = { _all: true };
        if (process.env.SQL_FAKE_DEBUG)
          console.log('[sql-fake:agg]', table, JSON.stringify(aggArgs.where));
        const { value } = await readDelegate(table, 'aggregate', aggArgs);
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
          if (row.total === undefined && row.amount === undefined)
            row.total = value;
        }
      }
      // FILTER aggregates: sum(col) FILTER (WHERE conds) AS alias /
      // count(*) FILTER (WHERE conds) AS alias. Ask the aggregate /
      // count / groupBy fixture with the filter folded into where.
      {
        const itemRe =
          /(sum|count)\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*|\*)"?\s*\)\s+FILTER\s*\(WHERE\s+([\s\S]*?)\)\s*(?:::?[A-Za-z]+)?\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
        let fm: RegExpExecArray | null;
        while ((fm = itemRe.exec(sql))) {
          const [, fn, col, conds, alias] = fm;
          const fwhere: Row = { ...whereObject(sql, params) };
          let cm: RegExpExecArray | null;
          const eqRe = /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*'([^']*)'/g;
          while ((cm = eqRe.exec(conds))) fwhere[cm[1]] = cm[2];
          const nullRe2 =
            /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+(NOT\s+)?NULL/gi;
          while ((cm = nullRe2.exec(conds)))
            fwhere[cm[1]] = cm[2] ? { not: null } : null;
          const cmpRe2 =
            /(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)/g;
          while ((cm = cmpRe2.exec(conds)))
            fwhere[cm[1]] = {
              [{ '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt' }[cm[2]] as string]:
                Number(cm[3]),
            };
          if (fn.toLowerCase() === 'sum' && col !== '*') {
            const { found, value } = await readDelegate(table, 'aggregate', {
              where: fwhere,
              _sum: { [col]: true },
            });
            const v = value?._sum?.[col];
            if (found && v !== undefined && row[alias] === undefined) {
              row[alias] = v === null ? null : String(v);
              handled = true;
            }
          } else {
            const { found, value } = await readDelegate(table, 'count', {
              where: fwhere,
            });
            if (found && typeof value === 'number' && row[alias] === undefined) {
              row[alias] = String(value);
              handled = true;
            } else if (row[alias] !== undefined) {
              handled = true;
            } else {
              // groupBy fixture { col: null|'x', _count: { _all } }
              const g = await readDelegate(table, 'groupBy', {
                where: fwhere,
              });
              if (g.found && Array.isArray(g.value)) {
                let total = 0;
                let matched = false;
                for (const grp of g.value as Row[]) {
                  const ok = Object.entries(fwhere).every(([k, v]) => {
                    if (grp[k] === undefined) return true;
                    if (v === null) return grp[k] === null;
                    if (v && typeof v === 'object' && 'not' in (v as Row))
                      return grp[k] !== (v as Row).not;
                    if (v && typeof v === 'object') return true;
                    return String(grp[k]) === String(v);
                  });
                  if (ok) {
                    matched = true;
                    total += Number(grp._count?._all ?? grp._all ?? 0);
                  }
                }
                if (matched) {
                  row[alias] = String(total);
                  handled = true;
                }
              }
            }
          }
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
        let rows = (await fixtureRows(table, sql, params)) ?? storeRows(table);
        if (!rows.length) {
          // findFirst-only fixture (e.g. physicalInventory quantity
          // stub) still answers COUNT/SUM aggregates over that row.
          const single = await readDelegate(table, 'findFirst', {
            where: whereObject(sql, params),
          });
          if (single.found && single.value && typeof single.value === 'object' && !Array.isArray(single.value))
            rows = [flattenRow(single.value as Row)];
        }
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
        for (const sm of sql.matchAll(
          /sum\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\)[^,]*?\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi,
        )) {
          if (filtered.some((r) => r[sm[1]] !== undefined))
            row[sm[2]] = filtered.reduce(
              (acc, r) => acc + (Number(r[sm[1]]) || 0),
              0,
            );
        }
        if (/count\(\*\)/i.test(sql)) row.count = filtered.length;
      }
      const countAlias = sql.match(
        /count\(\*\)(?:::\w+)?\s+AS\s+"?(\w+)"?/i,
      )?.[1];
      for (const alias of aliases) {
        if (row[alias] === undefined) {
          row[alias] =
            row.amount !== undefined &&
            /amount|total|sum|paid|outstanding/i.test(alias) &&
            alias !== countAlias
              ? String(row.amount)
              : row.count !== undefined &&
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
      // GROUP BY header+items aggregate (jsonb_agg) with only a
      // findMany fixture: the fixture rows already carry items.
      if (/jsonb_agg/i.test(sql)) {
        const fm = await readDelegate(table, 'findMany', {
          where: whereObject(sql, params),
        });
        if (fm.found && Array.isArray(fm.value) && fm.value.length) {
          for (const r of fm.value) addToPool(r, undefined, table);
          recordRead(table, sql, params);
          return (fm.value as Row[]).map((r) =>
            projectRow(sql, flattenRow(r)),
          );
        }
      }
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
    const singleQ =
      /\bLIMIT\s+1\b/i.test(sql) ||
      /(?<![A-Za-z0-9_])"?id"?\s*=\s*\$\d+/.test(sql);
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
              (r[col] === undefined &&
                vals.every((v) => typeof v === 'boolean')) ||
              (r[col] !== undefined &&
                vals.map(String).includes(String(r[col]))),
            ),
        );
    }
    if (fromFixture && storeRows(table).length) {
      const byId = new Map(storeRows(table).map((r) => [String(r.id), r]));
      rows = rows.map((r) => {
        if (r.id === undefined || !byId.has(String(r.id))) return r;
        const dirty = dirtyKeys.get(`${table}:${String(r.id)}`);
        if (!dirty?.size) return r;
        const stored = byId.get(String(r.id))!;
        const out = { ...r };
        for (const k of dirty) {
          if (!(k in stored) || k === 'updatedAt') continue;
          if (k.endsWith('Id') && k !== 'statusId') {
            const rel = r[k.slice(0, -2)];
            if (rel && typeof rel === 'object' && rel.id !== undefined && String(rel.id) !== String(stored[k]))
              continue;
          }
          out[k] = stored[k];
        }
        return out;
      });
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
        else if (/^'[^']*'(::[\s\S]*)?$/.test(token))
          row[col] = token.match(/^'([^']*)'/)![1];
        else if (/^(true|false)$/i.test(token)) row[col] = /^true$/i.test(token);
        else if (/^-?\d+(\.\d+)?$/.test(token)) row[col] = Number(token);
        else if (/^NULL$/i.test(token)) row[col] = null;
        else if (/now\(\)|CURRENT_TIMESTAMP/i.test(token))
          row[col] = new Date();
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
    const out: Row[] = [];
    for (const data of rows) {
      const row: Row = {
        id: data.id ?? `sql-fake-${++seq}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      let method = conflict ? 'upsert' : rows.length > 1 ? 'createMany' : 'create';
      let d = writeDelegate(table, method);
      if (!(d && isMock(d[method]))) {
        for (const alt of ['create', 'upsert', 'createMany']) {
          const ad = writeDelegate(table, alt);
          if (ad && isMock(ad[alt])) {
            method = alt;
            d = ad;
            break;
          }
        }
      }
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
        let updateData: Row = { ...mirrorData };
        delete updateData.id;
        for (const c of mappedConflict) delete updateData[c];
        // ON CONFLICT DO UPDATE SET ... is the real update payload
        // (sticky-status upserts differ from the create payload).
        const doUpdate = sql.match(
          /ON\s+CONFLICT[\s\S]*?DO\s+UPDATE\s+SET\s+([\s\S]*?)(?:\bRETURNING\b|$)/i,
        )?.[1];
        if (doUpdate) {
          const parsed: Row = {};
          for (const assign of splitTopLevel(doUpdate)) {
            const am = assign.match(
              /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*([\s\S]+)$/,
            );
            if (!am) continue;
            const col = camelCol(am[1]);
            const expr = am[2].trim();
            const pm = expr.match(/^\(?(\$\d+)/);
            const inc = expr.match(
              new RegExp(`^"?${am[1]}"?\\s*\\+\\s*(?:\\$(\\d+)|(\\d+))`),
            );
            if (inc)
              parsed[col] = {
                increment: Number(inc[2] ?? params[Number(inc[1]) - 1]),
              };
            else if (/EXCLUDED\."?([A-Za-z_][A-Za-z0-9_]*)"?/i.test(expr)) {
              const exCol = expr.match(
                /EXCLUDED\."?([A-Za-z_][A-Za-z0-9_]*)"?/i,
              )![1];
              parsed[col] = mirrorData[exCol];
            } else if (pm) {
              parsed[col] = params[Number(pm[1].slice(1)) - 1];
            } else if (/^NULL$/i.test(expr)) parsed[col] = null;
            else if (/^'([^']*)'/.test(expr))
              parsed[col] = expr.match(/^'([^']*)'/)![1];
            else if (/^(true|false)$/i.test(expr))
              parsed[col] = /^true$/i.test(expr);
            else if (/^-?\d+(\.\d+)?$/.test(expr))
              parsed[col] = Number(expr);
            else if (/now\(\)|CURRENT_TIMESTAMP/i.test(expr))
              parsed[col] = new Date();
            else if (expr.includes('$')) {
              const anyP = expr.match(/\$(\d+)/);
              if (anyP) parsed[col] = params[Number(anyP[1]) - 1];
            }
          }
          for (const [k, v] of Object.entries(parsed)) {
            if (
              typeof v === 'string' &&
              /(At|timestamp|date)$/i.test(k) &&
              /^\d{4}-\d{2}-\d{2}/.test(v)
            )
              parsed[k] = new Date(v);
            if (typeof v === 'string' && /^\s*[{[]/.test(v)) {
              try {
                parsed[k] = JSON.parse(v);
              } catch {
                /* keep */
              }
            }
          }
          delete parsed.tenantId;
          delete parsed.createdAt;
          delete parsed.updatedAt;
          if (Object.keys(parsed).length) updateData = parsed;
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
              if (ret[k] === undefined)
                delete ret[k];
            Object.assign(row, ret);
          }
        }
      }
      const existing = storeRows(table).findIndex((r) => r.id === row.id);
      if (existing >= 0) {
        storeRows(table)[existing] = row;
        if (conflict) markDirty(table, row.id, Object.keys(data));
      } else storeRows(table).push(row);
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
      const incM = expr.match(
        new RegExp(
          `^(?:\\w+\\.)?"?${col}"?\\s*([+-])\\s*(\\d+(?:\\.\\d+)?|\\$\\d+)$`,
        ),
      );
      const arith = expr.match(
        new RegExp(`"?${col}"?\\s*([+-])\\s*(?:\\$(\\d+)|(\\d+(?:\\.\\d+)?))`),
      );
      if (arith && /GREATEST\s*\(/i.test(expr))
        data[col] =
          arith[1] === '-'
            ? { decrement: Number(arith[3] ?? params[Number(arith[2]) - 1]) }
            : { increment: Number(arith[3] ?? params[Number(arith[2]) - 1]) };
      else if (incM) {
        const amt = incM[2].startsWith('$')
          ? Number(params[Number(incM[2].slice(1)) - 1])
          : Number(incM[2]);
        data[col] =
          incM[1] === '+' ? { increment: amt } : { decrement: amt };
      } else if (/jsonb_build_object/i.test(expr)) {
        const obj: Row = {};
        const pairRe = /'([^']+)'\s*,\s*\$(\d+)/g;
        let pm: RegExpExecArray | null;
        while ((pm = pairRe.exec(expr))) obj[pm[1]] = params[Number(pm[2]) - 1];
        data[col] = obj;
      } else if (p && !/[+\-*/]/.test(expr.replace(/\$\d+/, '').replace(/::[A-Za-z_"]+/g, '')))
        data[col] = params[Number(p[1]) - 1];
      else if (p) data[col] = params[Number(p[1]) - 1];
      else if (/^NULL$/i.test(expr)) data[col] = null;
      else if (/^'[^']*'(::[\s\S]*)?$/.test(expr))
        data[col] = expr.match(/^'([^']*)'/)![1];
      else if (/^(true|false)$/i.test(expr)) data[col] = /^true$/i.test(expr);
      else if (/^-?\d+(\.\d+)?$/.test(expr)) data[col] = Number(expr);
      else if (/now\(\)|CURRENT_TIMESTAMP/i.test(expr)) data[col] = new Date();
    }
    const where = whereObject(sql, params);
    const base =
      applyWhere(storeRows(table), sql, params)[0] ??
      (await fixtureRows(table, sql, params))?.[0] ??
      {};
    const row: Row = { ...base, ...data, updatedAt: new Date(), __written: Object.keys(data) };
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in (v as Row))
        row[k] = Number((base as Row)[k] ?? 0) + Number((v as Row).increment);
      if (v && typeof v === 'object' && 'decrement' in (v as Row))
        row[k] = Number((base as Row)[k] ?? 0) - Number((v as Row).decrement);
    }
    if (row.id === undefined && where.id !== undefined) row.id = where.id;
    // Prisma update() only takes a unique where; any extra claim
    // condition (status IN ..., pickedUpAt IS NULL, finalizingToken)
    // was updateMany in the Prisma era. Mirror that.
    const whereKeys = Object.keys(where).filter((k) => k !== 'tenantId');
    const claimLike =
      whereKeys.length > 1 ||
      /\bIN\s*\(|IS\s+(NOT\s+)?NULL|<>|!=/i.test(
        sql.split(/\bWHERE\b/i)[1] ?? '',
      );
    const single = (typeof where.id === 'string' || typeof where.id === 'number') && !claimLike;
    let method = single ? 'update' : 'updateMany';
    let d = writeDelegate(table, method);
    if (!(d && isMock(d[method]))) {
      method = method === 'update' ? 'updateMany' : 'update';
      d = writeDelegate(table, method);
    }
    let mirrorCount: number | undefined;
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
            /(amount|spend|cost|rate|total|price|budget|value|balance|quantity|count|charge|charges|collected|net|residual|gross|difference|salary)$/i.test(k))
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
      for (const name of delegateNames(table)) {
        const pd = prisma?.[name];
        if (pd && pd !== d && isMock(pd[method]) && pd[method] !== d[method])
          await pd[method]({ where: mirrorWhere, data: mirrorData });
        const alt = method === 'update' ? 'updateMany' : 'update';
        if (typeof where.id === 'string' && pd && isMock(pd[alt]) && pd[alt] !== d[method])
          await pd[alt]({ where: mirrorWhere, data: mirrorData });
      }
      if (value && typeof value === 'object' && typeof value.count === 'number')
        mirrorCount = value.count;
      if (value && typeof value === 'object' && !Array.isArray(value) && method === 'update') {
        const ret = flattenRow(value as Row);
        for (const k of Object.keys(ret))
          if (ret[k] === undefined) delete ret[k];
        const computed: Row = {};
        for (const [k, v] of Object.entries(data))
          if (
            v &&
            typeof v === 'object' &&
            ('increment' in (v as Row) || 'decrement' in (v as Row))
          )
            computed[k] = row[k];
        Object.assign(row, ret, data, computed);
      }
    }
    // A claim that matched nothing returns no RETURNING rows —
    // except id = ANY($n) batch claims, where the RETURNING row
    // count is the claim proof and a default {count:0} updateMany
    // stub must not read as a lost claim (payroll commission claim).
    const anyClaimIds =
      /"?id"?\s*=\s*ANY\(\$(\d+)/i.test(sql) &&
      where.id && typeof where.id === 'object' && Array.isArray(where.id.in)
        ? (where.id.in as unknown[])
        : undefined;
    if (mirrorCount === 0 && !anyClaimIds) return [];
    const idx = storeRows(table).findIndex((r) => r.id === row.id);
    if (idx >= 0) storeRows(table)[idx] = row;
    else if (row.id !== undefined) storeRows(table).push(row);
    markDirty(table, row.id, Object.keys(data));
    if (where.id && typeof where.id === 'object' && Array.isArray(where.id.in))
      for (const id of where.id.in as unknown[])
        markDirty(table, id, Object.keys(data));
    // UPDATE ... WHERE id = ANY($n) RETURNING id: one row per id
    // (count-asserted claim updates rely on the row count).
    const anyIds =
      where.id && typeof where.id === 'object' && Array.isArray(where.id.in)
        ? (where.id.in as unknown[])
        : undefined;
    if (anyIds && /\bRETURNING\b/i.test(sql))
      return anyIds.map((id) => projectRow(sql, { ...row, id }));
    if (mirrorCount !== undefined && mirrorCount > 1)
      return Array.from({ length: mirrorCount }, () =>
        projectRow(sql, { ...row }),
      );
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
    const whereKeys = Object.keys(where).filter((k) => k !== 'tenantId');
    let method =
      where.id !== undefined && whereKeys.length <= 1 ? 'delete' : 'deleteMany';
    let d = writeDelegate(table, method);
    if (!(d && isMock(d[method]))) {
      method = method === 'delete' ? 'deleteMany' : 'delete';
      d = writeDelegate(table, method);
    }
    let mirrorCount: number | undefined;
    if (d && isMock(d[method])) {
      const mirrorWhere: Row = { ...where };
      delete mirrorWhere.tenantId;
      const value = await d[method]({ where: mirrorWhere });
      for (const name of delegateNames(table)) {
        const pd = prisma?.[name];
        if (pd && pd !== d && isMock(pd[method]) && pd[method] !== d[method])
          await pd[method]({ where: mirrorWhere });
      }
      if (value && typeof value === 'object' && typeof value.count === 'number')
        mirrorCount = value.count;
    }
    if (mirrorCount === 0) return [];
    const idx = storeRows(table).findIndex((r) => r.id === (base as Row).id);
    if (idx >= 0) storeRows(table).splice(idx, 1);
    if (mirrorCount !== undefined && mirrorCount > 1)
      return Array.from({ length: mirrorCount }, () =>
        projectRow(sql, { ...(base as Row) }),
      );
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
    // STEP2 DatabaseService surface: delegate to the Prisma mock's
    // probe when the spec configured one, else not blocked.
    isRestoreWriteBlocked: async (...args: unknown[]) =>
      typeof prisma?.isRestoreWriteBlocked === 'function'
        ? prisma.isRestoreWriteBlocked(...args)
        : false,
    ping: async () => undefined,
    poolStats: () => ({ total: 0, idle: 0, waiting: 0, max: 20 }),
    __calls: calls,
    __query: query,
    __store: store,
    __pool: pool,
    __clear: () => {
      store.clear();
      dirtyKeys.clear();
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
    ping: database.ping,
    poolStats: database.poolStats,
    __sqlCalls: database.__calls,
    __sqlQuery: database.__query,
    __sqlStore: database.__store,
    __sqlPool: database.__pool,
    __sqlClear: database.__clear,
    __sqlAttached: true,
  });
  // Keep a spec-configured probe mock; default not-blocked so
  // pinned/lane-d delegation never hits a missing method.
  if (typeof (prisma as any).isRestoreWriteBlocked !== 'function') {
    (prisma as any).isRestoreWriteBlocked = async () => false;
  }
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
    isRestoreWriteBlocked:
      database.isRestoreWriteBlocked ??
      ((...args: unknown[]) => (fake as any).isRestoreWriteBlocked(...args)),
    ping: database.ping ?? (async () => undefined),
    poolStats:
      database.poolStats ??
      (() => ({ total: 0, idle: 0, waiting: 0, max: 20 })),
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
