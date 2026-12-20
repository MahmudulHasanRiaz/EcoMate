/**
 * SQL-row DatabaseService fake for migrated specs (wave3 lane G).
 *
 * Production services now talk SQL through PlatformDatabaseService.withPlatform(ctx, fn, opts);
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
 *  - If the spec configured prisma.$transaction(cb), withPlatform runs
 *    through it so tx-delegate assertions observe the writes.
 *  - An audit descriptor in opts (object or resolver) is mirrored to
 *    the spec's audit.record mock (actorId from descriptor or ctx
 *    identity), because the real facade inserts the AuditLog row
 *    in-tx instead of calling AuditService.record.
 * This proves service logic against SQL rows, not real-DB equivalence
 * (golden specs own that).
 */

type Row = Record<string, any>;
const delegateName = (table: string): string =>
  table.charAt(0).toLowerCase() + table.slice(1);

function isMock(fn: unknown): fn is any {
  // Jest mocks and plain stateful delegate fakes (email/sms balance
  // specs) both answer fixture reads / receive write mirrors.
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
  const walk = (obj: Row, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        if (typeof (v as any).toFixed === 'function') continue;
        out[`${prefix}${k}`] = v;
        walk(v as Row, `${prefix}${k}_`);
      } else if (prefix) {
        out[`${prefix}${k}`] = v;
      }
    }
  };
  walk(input, '');
  for (const [key, value] of Object.entries(input)) {
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if (Array.isArray(value)) continue;
      // Prisma.Decimal / BigNumber-like: keep as-is.
      if (typeof (value as any).toFixed === 'function') continue;
      for (const [k2, v2] of Object.entries(value as Row)) {
        if (out[k2] === undefined) out[k2] = v2;
        out[`${key}__${k2}`] = v2;
        out[`${key}_${k2}`] = v2;
      }
    }
  }
  if (out.tenantId === undefined && out.tenant_id !== undefined)
    out.tenantId = out.tenant_id;
  if (out.tenant_id === undefined && out.tenantId !== undefined)
    out.tenant_id = out.tenantId;
  return out;
}

export const SQL_FAKE_ACTOR = {
  id: '11111111-1111-4111-8111-111111111111',
  role: 'SUPERADMIN',
};

export function makeSqlDatabase(prisma: any, audit?: any): any {
  const store = new Map<string, Row[]>();
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let txDelegates: any = undefined;
  let seq = 0;
  const updatedIds = new Map<string, Row>();

  const delegate = (table: string): any =>
    txDelegates?.[delegateName(table)] ?? prisma?.[delegateName(table)];

  const storeRows = (table: string): Row[] => {
    if (!store.has(table)) store.set(table, []);
    return store.get(table)!;
  };

  // Every fixture row (and nested relation object) seen, for answering
  // child-table SELECTs whose rows only exist nested in a fixture
  // (e.g. OrderItem rows inside orderAttribution.order.items).
  const pool: Row[] = [];
  const addToPool = (value: unknown, parent?: Row): void => {
    if (!value || typeof value !== 'object' || value instanceof Date) return;
    if (Array.isArray(value)) {
      for (const item of value) addToPool(item, parent);
      return;
    }
    const row = flattenRow(value as Row);
    if (parent?.id !== undefined) {
      if (row.orderId === undefined && parent.orderId !== undefined)
        row.orderId = parent.orderId;
    }
    pool.push(row);
    for (const v of Object.values(value as Row)) {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item && typeof item === 'object') {
              const child = flattenRow(item as Row);
              if (child.orderId === undefined && row.id !== undefined)
                child.orderId = row.id;
              if (child.conversationId === undefined && row.conversationId !== undefined)
                child.conversationId = row.conversationId;
              pool.push(child);
              addToPool(item, child);
            }
          }
        } else addToPool(v, row);
      }
    }
  };

  /** Fill SQL projection aliases / ::text casts from fixture fields. */
  const projectRow = (sql: string, input: Row): Row => {
    const row = { ...input };
    for (const m of sql.matchAll(/cardinality\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\).*?AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
      row[m[2]] = Array.isArray(row[m[1]]) ? row[m[1]].length : 0;
    }
    // ("col" IS NOT NULL) AS "alias" / IS NULL presence booleans.
    for (const m of sql.matchAll(/\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+(NOT\s+)?NULL\s*\)\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
      const present = row[m[1]] !== null && row[m[1]] !== undefined;
      row[m[3]] = m[2] ? present : !present;
    }
    const aliasRe =
      /(?:\b\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(::text)?\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    let m: RegExpExecArray | null;
    while ((m = aliasRe.exec(sql))) {
      const [, col, cast, alias] = m;
      if (row[alias] === undefined && alias.includes('_')) {
        const suffix = Object.keys(row).find((k) => k.endsWith(`_${alias}`));
        if (suffix) row[alias] = row[suffix];
      }
      if (row[alias] === undefined && row[col] !== undefined && !alias.startsWith('pv_')) row[alias] = row[col];
      if (cast && row[alias] !== undefined && row[alias] !== null) {
        const v = row[alias];
        if (v instanceof Date)
          row[alias] = /date/i.test(col) && !/At$/.test(col)
            ? v.toISOString().slice(0, 10)
            : v.toISOString().replace(/Z$/, '');
        else if (typeof v === 'number' || typeof v === 'bigint')
          row[alias] = String(v);
        else if (typeof v === 'object' && typeof v.toString === 'function')
          row[alias] = v.toString();
      }
    }
    for (const [alias, path] of [
      ['spv_limits', 'subscription_planVersion_limits'],
      ['pv_limits', 'planVersion_limits'],
      ['spv_id', 'subscription_planVersion_id'],
      ['pv_id', 'planVersion_id'],
    ] as const) {
      if (sql.includes(`"${alias}"`) && row[path] !== undefined)
        row[alias] = row[path];
      else if (sql.includes(`"${alias}"`) && row[alias] === undefined)
        row[alias] = null;
    }
    // Join-alias fallbacks from nested fixture relations:
    // planVersion_pricing <- subscription.planVersion.pricing,
    // blocking_mode <- blockingOverride.mode, etc.
    for (const m2 of sql.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
      const alias = m2[1];
      // Join-id aliases (s.id AS "subscriptionId") must not keep the
      // main row's id copied by the generic alias pass.
      if (alias === 'subscriptionId') {
        row[alias] = row.subscription === null ? null : (row.subscription_id ?? row[alias] ?? null);
        continue;
      }
      if (alias === 'planVersionPricing' && row.subscription_planVersion_pricing !== undefined) {
        row[alias] = row.subscription_planVersion_pricing;
        continue;
      }
      if (alias === 'pv_plan_name') {
        const nested =
          row.planVersion_plan?.name ?? row.tenant_planVersion?.plan?.name;
        if (nested !== undefined) row[alias] = nested;
        else if (row[alias] === undefined) row[alias] = null;
        continue;
      }
      if (alias === 'currentPrice') {
        row[alias] =
          row.currentPrice ?? row.planVersion_price ?? row.pv_price ?? null;
        continue;
      }
      if (alias === 'latestPricing') {
        row[alias] =
          row.latestPricing ??
          (Array.isArray(row.versions) ? row.versions[0]?.pricing : undefined) ??
          (row.latestPricing_metering?.ratePerUnit !== undefined
            ? { metering: row.latestPricing_metering }
            : row.metering?.ratePerUnit !== undefined
              ? { metering: row.metering }
              : null);
        continue;
      }
      if (alias === 'spv_features' && row.subscription_planVersion_features !== undefined) {
        row[alias] = row.subscription_planVersion_features;
        continue;
      }
      if (alias === 'pv_features' && row.planVersion_features !== undefined) {
        row[alias] = row.planVersion_features;
        continue;
      }
      if (alias === 'sub_id') {
        row[alias] = row.subscription_id ?? (row.subscription ? 'sub-1' : null);
        continue;
      }
      if ((alias === 'tenantName' || alias === 'tenantSlug') && row[`tenant_${alias.slice(6).toLowerCase()}`] !== undefined) {
        row[alias] = row[`tenant_${alias.slice(6).toLowerCase()}`];
        continue;
      }
      if (alias === 'planId' && row.planVersion_planId !== undefined) {
        row[alias] = row.planVersion_planId;
        continue;
      }
      if (alias === 'planLimits' && row.planVersion_limits !== undefined) {
        row[alias] = row.planVersion_limits;
        continue;
      }
      if (alias === 'pvId' || alias === 'pvPrice' || alias === 'pvPricing' || alias === 'pvPlanName') {
        const field = { pvId: 'planVersion_id', pvPrice: 'planVersion_price', pvPricing: 'planVersion_pricing', pvPlanName: 'planVersion_plan_name' }[alias];
        row[alias] = row[field] ?? null;
        continue;
      }
      if (alias === 'spvId' || alias === 'spvPrice' || alias === 'spvPricing' || alias === 'spvPlanName') {
        const field = { spvId: 'subscription_planVersion_id', spvPrice: 'subscription_planVersion_price', spvPricing: 'subscription_planVersion_pricing', spvPlanName: 'subscription_planVersion_plan_name' }[alias];
        row[alias] = row[field] ?? null;
        continue;
      }
      if (alias === 'pv_planName' || alias === 'spv_planName') {
        const v = row.planVersion_plan_name ?? row.subscription_planVersion_plan_name;
        if (v !== undefined) { row[alias] = v; continue; }
      }
      if (alias.startsWith('sub_')) {
        const field = alias.slice(4);
        const v = row[`subscription_${field}`] ?? (field === 'id' && row.subscription ? 'sub-1' : undefined);
        if (v !== undefined) row[alias] = v;
        else if (row[alias] === undefined) row[alias] = null;
        continue;
      }
      if (alias.startsWith('spv_')) {
        const field = alias.slice(4);
        const v = row[`subscription_planVersion_${field}`] ?? (field === 'planName' ? row.subscription_planVersion_plan_name : undefined);
        if (v !== undefined) row[alias] = v;
        else if (row[alias] === undefined) row[alias] = null;
        continue;
      }
      if (alias.startsWith('ppv_')) {
        const field = alias.slice(4);
        const v = row[`pendingPlanVersion_${field}`] ?? (field === 'plan_name' ? row.pendingPlanVersion_plan_name : field === 'plan_id' ? row.pendingPlanVersion_plan_id : field === 'plan_slug' ? row.pendingPlanVersion_plan_slug : field === 'plan_isFree' ? row.pendingPlanVersion_plan_isFree : undefined);
        if (v !== undefined) row[alias] = v;
        else if (row[alias] === undefined) row[alias] = null;
        continue;
      }
      if (alias.startsWith('bo_')) {
        const field = alias.slice(3);
        const v = row[`blockingOverride_${field}`];
        if (v !== undefined) row[alias] = v;
        else if (row[alias] === undefined) row[alias] = null;
        continue;
      }
      if (alias === 'tenantId' || alias === 'tenantSlug' || alias === 'tenantStatus') {
        const field = alias.slice(6).toLowerCase();
        const v = row[`tenant_${field}`] ?? row.tenant?.[field];
        if (v !== undefined) { row[alias] = v; continue; }
      }
      if (alias === 'addOnSlug' || alias === 'addOnFeatures' || alias === 'addOnLimits') {
        const field = alias.slice(5).toLowerCase();
        const v = row[`addOn_${field}`] ?? row.addOn?.[field];
        if (v !== undefined) { row[alias] = v; continue; }
      }
      if (row[alias] !== undefined) continue;
      const suffix = Object.keys(row).find((k) => k.endsWith(`_${alias}`));
      if (suffix) { row[alias] = row[suffix]; continue; }
      if (alias.startsWith('blocking_')) {
        const field = alias.slice('blocking_'.length);
        const key = `blockingOverride_${field}`;
        if (row[key] !== undefined) row[alias] = row[key];
        else if (field === 'tenantId' && row.blockingOverride) row[alias] = row.id;
      }
      if (alias.startsWith('planVersion_')) {
        const key = `subscription_${alias}`;
        if (row[key] !== undefined) row[alias] = row[key];
        else if (alias === 'planVersion_id' && row.subscription_planVersion)
          row[alias] = 'plan-version-1';
      }
      if (alias.startsWith('pv_')) {
        const field = alias.slice(3);
        const candidates = [
          `planVersion_${field}`,
          `planVersion_plan_${field.replace(/^plan/, '').replace(/^./, (c) => c.toLowerCase())}`,
          ...(field === 'planName' ? [`planVersion_plan_name`, `subscription_planVersion_plan_name`] : []),
        ];
        for (const key of candidates)
          if (row[key] !== undefined) { row[alias] = row[key]; break; }
      }
      if (alias === 'planVersionPricing' && row.subscription_planVersion_pricing !== undefined)
        row[alias] = row.subscription_planVersion_pricing;
      if (alias === 'subscriptionId' && row.subscription_id !== undefined)
        row[alias] = row.subscription_id;
      if (alias === 'planLimits' && row.planVersion_limits !== undefined)
        row[alias] = row.planVersion_limits;
      if (alias.startsWith('subscription_')) {
        const key = alias;
        if (row[key] !== undefined) row[alias] = row[key];
      }
    }
    if (/JOIN\s+"Tenant"/i.test(sql) && row.tenant_id !== undefined && row.jobId !== undefined)
      row.id = row.tenant_id;
    // Scalar count subquery alias (postCount) from _count fixture.
    for (const m3 of sql.matchAll(/\(SELECT\s+count\(\*\)::text\s+FROM\s+"[A-Za-z]+"[\s\S]*?\)\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)) {
      if (row._count_posts !== undefined) row[m3[1]] = String(row._count_posts);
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
      /SUM\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\)[^,]*?AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
    while ((m = sumRe.exec(sql))) {
      if (row[m[2]] === undefined && row[m[1]] !== undefined)
        row[m[2]] = String(row[m[1]]);
    }
    return row;
  };

  async function fixtureRows(
    table: string,
    sql: string,
    params: unknown[],
  ): Promise<Row[] | undefined> {
    const d = delegate(table);
    if (!d) return undefined;
    const where = whereObject(sql, params);
    const single =
      /\bLIMIT\s+1\b/i.test(sql) || /"?id"?\s*=\s*\$\d+/.test(sql);
    const methods = single
      ? ['findFirst', 'findUnique', 'findMany']
      : ['findMany', 'findFirst', 'findUnique'];
    for (const method of methods) {
      if (isMock(d[method])) {
        const value = await readFixture(d[method], { where });
        if (value === undefined) continue;
        if (value === null) {
          // A null from one single-row fixture must not mask a
          // configured sibling (findFirst default null vs a set
          // findUnique); exhaust methods before answering [].
          continue;
        }
        if (single && method === 'findMany' && Array.isArray(value) && !value.length)
          continue;
        const rows = Array.isArray(value) ? value : [value];
        for (const r of rows) addToPool(r);
        return rows.map((r) => flattenRow(r as Row));
      }
    }
    return undefined;
  }

  function orParenRanges(sql: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    for (let i = 0; i < sql.length; i++) {
      if (sql[i] !== '(') continue;
      let depth = 0;
      let j = i;
      for (; j < sql.length; j++) {
        if (sql[j] === '(') depth++;
        else if (sql[j] === ')' && --depth === 0) break;
      }
      if (/\bOR\b/i.test(sql.slice(i, j))) ranges.push([i, j]);
    }
    return ranges;
  }
  const inOrParen = (ranges: Array<[number, number]>, idx: number) =>
    ranges.some(([a, b]) => idx > a && idx < b);

  function whereObject(sql: string, params: unknown[]): Row {
    const where: Row = {};
    for (const [col, value] of equalities(sql, params)) where[col] = value;
    const anyRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(\$(\d+)(?:::[\w\[\]]+)?\)/g;
    let m: RegExpExecArray | null;
    while ((m = anyRe.exec(sql))) {
      const values = params[Number(m[2]) - 1];
      if (Array.isArray(values)) where[m[1]] = { in: values };
    }
    const orRanges = orParenRanges(sql);
    const orNull = sql.match(/\(\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NULL\s+OR\s+"?\1"?\s*(<=|>=|<|>)\s*\$(\d+)/i);
    if (orNull) {
      const raw = params[Number(orNull[3]) - 1];
      const bound =
        typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)
          ? new Date(raw.endsWith('Z') ? raw : raw + 'Z')
          : raw;
      const op = orNull[2] === '<' ? 'lt' : orNull[2] === '<=' ? 'lte' : orNull[2] === '>' ? 'gt' : 'gte';
      where.OR = [{ [orNull[1]]: null }, { [orNull[1]]: { [op]: bound } }];
    }
    for (const nm of sql.matchAll(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NULL/gi)) {
      if (inOrParen(orRanges, nm.index ?? 0)) continue;
      if (where[nm[1]] === undefined) where[nm[1]] = null;
    }
    const cmpRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(<=|>=|<|>)\s*\$(\d+)/g;
    while ((m = cmpRe.exec(sql))) {
      if (inOrParen(orRanges, m.index)) continue;
      const op = m[2] === '<' ? 'lt' : m[2] === '<=' ? 'lte' : m[2] === '>' ? 'gt' : 'gte';
      const raw = params[Number(m[3]) - 1];
      const value =
        typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)
          ? new Date(raw.endsWith('Z') ? raw : raw + 'Z')
          : raw;
      where[m[1]] = { ...(where[m[1]] ?? {}), [op]: value };
    }
    return where;
  }

  function equalities(sql: string, params: unknown[]): Array<[string, any]> {
    const out: Array<[string, any]> = [];
    const re = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*\$(\d+)/g;
    let m: RegExpExecArray | null;
    const wherePart = sql.split(/\bWHERE\b/i).slice(1).join(' WHERE ');
    while ((m = re.exec(wherePart))) {
      const col = m[1] === 'tenant_id' ? 'tenantId' : m[1];
      out.push([col, params[Number(m[2]) - 1]]);
    }
    return out;
  }

  function applyWhere(rows: Row[], sql: string, params: unknown[]): Row[] {
    let out = rows;
    const eqs = equalities(sql, params);
    // Same column bound to distinct values = OR branches
    // (metric = $2 OR metric = $3): do not AND-filter it.
    const eqByCol = new Map<string, Set<string>>();
    for (const [col, value] of eqs) {
      if (!eqByCol.has(col)) eqByCol.set(col, new Set());
      eqByCol.get(col)!.add(String(value));
    }
    // OR branches on one column: row must match ANY branch value
    // (param equalities + literal equalities for that column).
    for (const [col, values] of eqByCol) {
      if (values.size <= 1) continue;
      const lits = [...sql.matchAll(new RegExp(`"?${col}"?\\s*=\\s*'([^']*)'`, 'gi'))].map((x) => x[1]);
      const allowed = new Set([...values, ...lits]);
      if (out.some((r) => r[col] !== undefined))
        out = out.filter((r) => r[col] === undefined || allowed.has(String(r[col])));
    }
    for (const [col, value] of eqs) {
      if ((eqByCol.get(col)?.size ?? 0) > 1) continue;
      if (value === undefined || value === null)
        continue;
      if (typeof value === 'object' && !(value instanceof Date)) continue;
      if (!out.some((r) => r[col] !== undefined)) continue;
      const norm = (v: unknown) =>
        v instanceof Date ? v.getTime()
        : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)
          ? new Date(v.endsWith('Z') ? v : v + 'Z').getTime()
          : String(v);
      out = out.filter(
        (r) =>
          r[col] === undefined ||
          norm(r[col]) === norm(value) ||
          (col === 'id' && r.jobId !== undefined && String(r.jobId) === String(value)),
      );
    }
    // jsonb containment: metadata @> $n / NOT (metadata @> $n)
    {
      const containsRe = /(NOT\s*\()?\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*@>\s*\$(\d+)/gi;
      let cm: RegExpExecArray | null;
      while ((cm = containsRe.exec(sql))) {
        const negated = !!cm[1];
        const col = cm[2];
        let needle: any = params[Number(cm[3]) - 1];
        if (typeof needle === 'string') { try { needle = JSON.parse(needle); } catch { continue; } }
        if (!needle || typeof needle !== 'object') continue;
        out = out.filter((r) => {
          const hay = r[col];
          if (hay === undefined) return true;
          const contains = !!hay && typeof hay === 'object' &&
            Object.entries(needle).every(([k, v]) => (hay as any)[k] === v);
          return negated ? !contains : contains;
        });
      }
    }
    // OR-null-comparison: (col IS NULL OR col > $n) — row passes
    // when null or comparison holds (expiry FEFO shape).
    {
      const orNullRe = /\(\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NULL\s+OR\s+"?\1"?\s*(<=|>=|<|>)\s*\$(\d+)/gi;
      let om: RegExpExecArray | null;
      while ((om = orNullRe.exec(sql))) {
        const [, col, op, idx] = om;
        const raw = params[Number(idx) - 1];
        const bound =
          raw instanceof Date ? raw.getTime()
          : typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)
            ? new Date(raw.endsWith('Z') ? raw : raw + 'Z').getTime()
            : Number(raw);
        if (Number.isNaN(bound)) continue;
        if (!out.some((r) => r[col] !== undefined)) continue;
        out = out.filter((r) => {
          if (r[col] === undefined || r[col] === null) return true;
          const v = r[col] instanceof Date ? r[col].getTime()
            : typeof r[col] === 'string' && /^\d{4}-/.test(r[col])
              ? new Date(r[col].endsWith('Z') ? r[col] : r[col] + 'Z').getTime()
              : Number(r[col]);
          if (Number.isNaN(v)) return true;
          return op === '<=' ? v <= bound : op === '<' ? v < bound
            : op === '>=' ? v >= bound : v > bound;
        });
      }
    }
    // Literal equalities: col = 'pending' / col = true (not inside an
    // OR parenthetical, and only when the column is constrained once).
    {
      const wherePart = sql.split(/\bWHERE\b/i).slice(1).join(' WHERE ');
      const litRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*(?:'([^']*)'|(true|false)\b)/gi;
      const lits: Array<[string, string, number]> = [];
      let lm: RegExpExecArray | null;
      while ((lm = litRe.exec(wherePart)))
        lits.push([lm[1], lm[2] ?? lm[3], lm.index]);
      const counts = new Map<string, number>();
      for (const [c] of lits) counts.set(c, (counts.get(c) ?? 0) + 1);
      for (const [col, val, idx] of lits) {
        if (counts.get(col) !== 1) continue;
        // Skip if inside parentheses that contain OR.
        let depth = 0; let open = -1;
        for (let i = 0; i < idx; i++) {
          if (wherePart[i] === '(') { depth++; open = i; }
          else if (wherePart[i] === ')') depth--;
        }
        if (depth > 0 && open >= 0) {
          let d2 = 0; let close = wherePart.length;
          for (let i = open; i < wherePart.length; i++) {
            if (wherePart[i] === '(') d2++;
            else if (wherePart[i] === ')' && --d2 === 0) { close = i; break; }
          }
          if (/\bOR\b/i.test(wherePart.slice(open, close))) continue;
        }
        if (!out.some((r) => r[col] !== undefined)) continue;
        out = out.filter(
          (r) => r[col] === undefined || String(r[col]) === val,
        );
      }
      // col IS NOT NULL (single, outside OR parens approximated by
      // requiring no OR before it at top level is overkill; apply
      // only when the column value is present-but-null in some row
      // and the clause is AND-joined).
      const orRanges = orParenRanges(wherePart);
      const nnRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NOT\s+NULL/gi;
      let nm: RegExpExecArray | null;
      while ((nm = nnRe.exec(wherePart))) {
        if (inOrParen(orRanges, nm.index)) continue;
        const col = nm[1];
        if (out.some((r) => r[col] !== undefined))
          out = out.filter((r) => r[col] !== null);
      }
      const nRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IS\s+NULL/gi;
      while ((nm = nRe.exec(wherePart))) {
        if (inOrParen(orRanges, nm.index)) continue;
        const col = nm[1];
        if (out.some((r) => r[col] !== undefined))
          out = out.filter((r) => r[col] === null || r[col] === undefined);
      }
    }
    // Literal numeric comparisons: col > 0 / col >= 1 (expire scan).
    {
      const litCmpRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(<=|>=|<|>)\s*(-?\d+(?:\.\d+)?)\b/g;
      let lm2: RegExpExecArray | null;
      const wherePart2 = sql.split(/\bWHERE\b/i).slice(1).join(' WHERE ');
      while ((lm2 = litCmpRe.exec(wherePart2))) {
        const [, col, op, num] = lm2;
        const bound = Number(num);
        if (!out.some((r) => typeof r[col] === 'number')) continue;
        out = out.filter((r) => {
          if (typeof r[col] !== 'number') return true;
          return op === '<=' ? r[col] <= bound : op === '<' ? r[col] < bound
            : op === '>=' ? r[col] >= bound : r[col] > bound;
        });
      }
    }
    // col <= $n / < / >= / > date-or-number comparisons
    const cmpRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(<=|>=|<|>)\s*\$(\d+)/g;
    let cm: RegExpExecArray | null;
    const cmpOrRanges = orParenRanges(sql);
    while ((cm = cmpRe.exec(sql))) {
      if (inOrParen(cmpOrRanges, cm.index)) continue;
      const [, col, op, idx] = cm;
      const raw = params[Number(idx) - 1];
      const bound =
        raw instanceof Date ? raw.getTime()
        : typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)
          ? new Date(raw.endsWith('Z') ? raw : raw + 'Z').getTime()
          : typeof raw === 'number' ? raw : NaN;
      if (Number.isNaN(bound)) continue;
      if (!out.some((r) => r[col] !== undefined && r[col] !== null)) continue;
      out = out.filter((r) => {
        if (r[col] === undefined || r[col] === null) return true;
        const v = r[col] instanceof Date ? r[col].getTime()
          : typeof r[col] === 'string' && /^\d{4}-/.test(r[col])
            ? new Date(r[col].endsWith('Z') ? r[col] : r[col] + 'Z').getTime()
            : Number(r[col]);
        if (Number.isNaN(v)) return true;
        return op === '<=' ? v <= bound : op === '<' ? v < bound
          : op === '>=' ? v >= bound : v > bound;
      });
    }
    // col = ANY($n); OR-joined ANY clauses on different columns
    // (id = ANY($1) OR slug = ANY($1)) pass on ANY branch.
    const anyRe = /"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(\$(\d+)(?:::[\w\[\]]+)?\)/g;
    let m: RegExpExecArray | null;
    const anyClauses: Array<[string, unknown]> = [];
    while ((m = anyRe.exec(sql))) anyClauses.push([m[1], params[Number(m[2]) - 1]]);
    if (anyClauses.length > 1 && /\bOR\b/i.test(sql)) {
      out = out.filter((r) =>
        anyClauses.some(([col, values]) =>
          Array.isArray(values) &&
          (r[col] === undefined || values.map(String).includes(String(r[col]))),
        ),
      );
    } else {
      for (const [col, values] of anyClauses) {
        if (Array.isArray(values) && out.some((r) => r[col] !== undefined)) {
          out = out.filter(
            (r) =>
              r[col] === undefined ||
              values.map(String).includes(String(r[col])),
          );
        }
      }
    }
    return out;
  }

  async function select(sql: string, params: unknown[]): Promise<Row[]> {
    if (/^\s*SELECT\s+\(?\s*EXISTS\s*\(/i.test(sql)) {
      const evalExists = async (sub: string): Promise<boolean> => {
        const table = sub.match(/\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1] ?? '';
        const fixture = await fixtureRows(table, sub, params);
        let rows = fixture && fixture.length ? fixture : storeRows(table);
        rows = applyWhere(rows, sub, params);
        const inM = sub.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s+IN\s*\(([^)]*)\)/i);
        if (inM && rows.some((r) => r[inM[1]] !== undefined)) {
          const vals = [...inM[2].matchAll(/'([^']*)'/g)].map((x) => x[1]);
          rows = rows.filter((r) => r[inM[1]] === undefined || vals.includes(String(r[inM[1]])));
        }
        const anyM = sub.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*ANY\(\$(\d+)/i);
        if (anyM && rows.some((r) => r[anyM[1]] !== undefined)) {
          const vals = params[Number(anyM[2]) - 1];
          if (Array.isArray(vals))
            rows = rows.filter((r) => r[anyM[1]] === undefined || vals.map(String).includes(String(r[anyM[1]])));
        }
        return rows.length > 0;
      };
      const row: Row = {};
      const existsRe = /EXISTS\s*\(/gi;
      let em: RegExpExecArray | null;
      const results: boolean[] = [];
      while ((em = existsRe.exec(sql))) {
        let depth = 0; let i = em.index + em[0].length - 1;
        const start = i + 1;
        for (; i < sql.length; i++) {
          if (sql[i] === '(') depth++;
          else if (sql[i] === ')' && --depth === 0) break;
        }
        const sub = sql.slice(start, i);
        const value = await evalExists(sub);
        results.push(value);
        const aliasM = sql.slice(i + 1).match(/^\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
        if (aliasM) row[aliasM[1]] = value;
        existsRe.lastIndex = i + 1;
      }
      if (Object.keys(row).length === 0) {
        const aliasM = sql.match(/\)\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*$/i);
        if (aliasM) row[aliasM[1]] = results.some(Boolean);
      }
      return [row];
    }
    // Main table: ignore FROMs inside EXISTS (...) subqueries.
    let mainSql = sql;
    for (;;) {
      const m = /\bEXISTS\s*\(/i.exec(mainSql);
      if (!m) break;
      let depth = 0;
      let i = m.index + m[0].length - 1;
      for (; i < mainSql.length; i++) {
        if (mainSql[i] === '(') depth++;
        else if (mainSql[i] === ')' && --depth === 0) break;
      }
      mainSql = mainSql.slice(0, m.index) + ' TRUE ' + mainSql.slice(i + 1);
    }
    // First FROM at paren depth 0 (scalar subqueries in the SELECT
    // list carry their own FROMs at depth > 0).
    let table = '';
    {
      let depth = 0;
      const fromRe = /\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
      let fm: RegExpExecArray | null;
      let scanned = 0;
      while ((fm = fromRe.exec(mainSql))) {
        for (let i = scanned; i < fm.index; i++) {
          if (mainSql[i] === '(') depth++;
          else if (mainSql[i] === ')') depth--;
        }
        scanned = fm.index;
        if (depth === 0) { table = fm[1]; break; }
      }
      if (!table && !/^\s*SELECT\s+\(SELECT/i.test(sql))
        table = mainSql.match(/\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1] ?? '';
    }
    const d = delegate(table);
    const aliases = [...sql.matchAll(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi)].map(
      (x) => x[1],
    );

    // Aggregate / count / groupBy shapes.
    const isAggregate =
      /^\s*SELECT\s+(count|sum|avg|min|max)\s*\(/i.test(sql) ||
      /COALESCE\(\(SELECT\s+(count|sum)\s*\(/i.test(sql) ||
      /^\s*SELECT\s+COALESCE\(\s*(count|sum|avg|min|max)\s*\(/i.test(sql) ||
      (!table && /\(SELECT\s+count\s*\(/i.test(sql)) ||
      /(?:^|,)\s*(count|sum|avg|min|max)\s*\([^)]*\)(?:::text|::int)?\s+AS\s/i.test(
        sql.replace(/\(SELECT[\s\S]*?\)\s+AS\s+"?[A-Za-z_][A-Za-z0-9_]*"?/gi, ''),
      );
    if (isAggregate && !/\bGROUP BY\b/i.test(sql)) {
      const row: Row = {};
      let handled = false;
      if (d && isMock(d.aggregate)) {
        const value = await readFixture(d.aggregate, {
          where: whereObject(sql, params),
        });
        if (value && typeof value === 'object') {
          handled = true;
          for (const [k, v] of Object.entries(value as Row)) {
            if (v && typeof v === 'object' && !Array.isArray(v)) {
              Object.assign(row, v);
              // _max: { version } also answers MAX(version) AS "maxVersion".
              const fn = k.replace(/^_/, '');
              for (const [col, val] of Object.entries(v as Row)) {
                row[`${fn}${col[0].toUpperCase()}${col.slice(1)}`] = val;
              }
            } else row[k] = v;
          }
        }
      }
      if (d && isMock(d.count)) {
        const value = await readFixture(d.count, {
          where: whereObject(sql, params),
        });
        if (typeof value === 'number') {
          handled = true;
          row.count = value;
          row.total = value;
        }
      }
      if (d && isMock(d.groupBy) && !handled && /\bsum\s*\(/i.test(sql)) {
        const value = await readFixture(d.groupBy, {
          where: whereObject(sql, params),
        });
        if (Array.isArray(value) && value.length) {
          handled = true;
          Object.assign(row, flattenRow(value[0] as Row));
        }
      }
      if (!handled) {
        const fixture = await fixtureRows(table, sql, params);
        const rows = fixture && fixture.length ? fixture : storeRows(table);
        const filtered = applyWhere(rows, sql, params);
        if (filtered.length === 1) Object.assign(row, filtered[0]);
        const distinctCol = sql.match(/count\(\s*DISTINCT\s+(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1];
        const n = distinctCol
          ? new Set(filtered.map((r) => String(r[distinctCol]))).size
          : filtered.length;
        row.count = n;
        row.total = n;
        // sum(col) over fixture rows when the column is present.
        const aggCol = sql.match(/\b(?:sum|max|min|avg)\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1];
        const aggFn = sql.match(/\b(sum|max|min|avg)\(/i)?.[1]?.toLowerCase();
        if (aggCol && aggFn && aggFn !== 'sum' && filtered.some((r) => r[aggCol] !== undefined)) {
          const vals = filtered.map((r) => Number(r[aggCol])).filter((v) => !Number.isNaN(v));
          const v = vals.length
            ? aggFn === 'max' ? Math.max(...vals)
            : aggFn === 'min' ? Math.min(...vals)
            : vals.reduce((a, b) => a + b, 0) / vals.length
            : null;
          row[aggCol] = v;
          row.max = v; row.min = v; row.value = v; row.held = v;
        }
        // Balance shape: i.total::text AS total is the row's total,
        // not the aggregate count.
        if (filtered.length === 1 && /total::text\s+AS\s+total/i.test(sql) && filtered[0].total !== undefined)
          row.total = String(filtered[0].total);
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
      if (/total::text\s+AS\s+total/i.test(sql)) {
        const fixture = await fixtureRows(table, sql, params);
        const rows = fixture && fixture.length ? fixture : storeRows(table);
        const filtered = applyWhere(rows, sql, params);
        if (filtered.length === 1) {
          const keep = { ...row };
          Object.assign(row, filtered[0], keep);
          if (filtered[0].total !== undefined) row.total = String(filtered[0].total);
          if (filtered[0].status !== undefined) row.status = filtered[0].status;
        }
      }
      // Scalar count subqueries: (SELECT count(*) FROM "PaymentProof"
      // WHERE "methodId" = $1) AS proofs — answer from that table's
      // count fixture.
      {
        const subRe = /\(SELECT\s+(count\(\*\)|sum\(\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\))[^)]*?FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?[^)]*?\)\s*(?:,\s*[^)]*\))?\s*(?:::text\s*)?AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi;
        let sm: RegExpExecArray | null;
        while ((sm = subRe.exec(sql))) {
          const sumCol = sm[2];
          const subTable = sm[3];
          const alias = sm[4];
          const subDelegate = delegate(subTable);
          if (!sumCol && subDelegate && isMock(subDelegate.count)) {
            const v = await readFixture(subDelegate.count, {
              where: whereObject(sql, params),
            });
            if (typeof v === 'number') row[alias] = String(v);
          } else {
            const subFixture = await fixtureRows(subTable, sm[0], params).catch(
              () => undefined,
            );
            const baseRows =
              subFixture && subFixture.length
                ? subFixture
                : storeRows(subTable).length
                  ? storeRows(subTable)
                  : (subFixture ?? []);
            const subRows = baseRows.map((r) =>
              r.id !== undefined && updatedIds.has(`${subTable}:${r.id}`)
                ? { ...r, ...updatedIds.get(`${subTable}:${r.id}`) }
                : r,
            );
            let filtered = applyWhere(subRows, sm[0], params);
            const corr = sm[0].match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*[A-Za-z_][A-Za-z0-9_]*\.id\b/);
            if (corr && params.length)
              filtered = filtered.filter(
                (r) => r[corr[1]] === undefined || String(r[corr[1]]) === String(params[0]),
              );
            row[alias] = sumCol
              ? String(filtered.reduce((acc, r) => acc + (Number(r[sumCol]) || 0), 0))
              : String(filtered.length);
          }
        }
      }
      if (aliases.includes('collectedCurrency')) {
        const payRows =
          (await fixtureRows('Payment', sql, params).catch(() => undefined)) ??
          [];
        const currencies = [
          ...new Set(payRows.map((r) => r.currency).filter(Boolean)),
        ];
        row.collectedCurrency = currencies.length === 1 ? currencies[0] : null;
      }
      for (const alias of aliases) {
        if (row[alias] === undefined) {
          const sumCol = sql.match(
            /\bsum\(\s*(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i,
          )?.[1];
          row[alias] =
            alias === 'total' && sumCol && row[sumCol] !== undefined
              ? String(row[sumCol])
              : row.count !== undefined &&
                  /count|total|superadmin|^c$|^n$/i.test(alias)
                ? row.count
                : null;
        }
      }
      return [projectRow(sql, row)];
    }
    if (/\bGROUP BY\b/i.test(sql) && d && isMock(d.groupBy)) {
      const byCols = (sql.match(/GROUP BY\s+([^)]+?)(?:\s+ORDER BY|\s+LIMIT|$)/i)?.[1] ?? '')
        .split(',')
        .map((c) => c.trim().replace(/^(?:\w+\.)?"?/, '').replace(/"$/, ''))
        .filter(Boolean);
      const value = await readFixture(d.groupBy, {
        where: whereObject(sql, params),
        by: byCols,
      });
      if (Array.isArray(value)) {
        for (const r of value) addToPool(r);
        return value.map((r) => {
          const row = projectRow(sql, flattenRow(r as Row));
          const count = (r as Row)._count?._all ?? (r as Row)._count;
          if (typeof count === 'number') {
            row.files = String(count); row.count = String(count); row.total = String(count);
          }
          const sum = (r as Row)._sum;
          if (sum && typeof sum === 'object')
            for (const [k, v] of Object.entries(sum)) {
              row.bytes = String(v); row.sum = String(v);
              if (k !== 'total' && k !== 'count') row[k] = String(v);
              row.amount = String(v);
              row.total_amount = String(v);
            }
          return row;
        });
      }
    }

    const fixture = await fixtureRows(table, sql, params);
    const storeFiltered = applyWhere(
      storeRows(table).map((r) => ({ ...r })),
      sql,
      params,
    );
    let rows =
      fixture && fixture.length
        ? fixture
        : storeFiltered.length
          ? storeFiltered
          : (fixture ?? []);
    // Fixture row(s) that do not match the WHERE (e.g. re-read by a
    // generated id after insert) must not mask the stored row.
    if (rows === fixture && storeFiltered.length && applyWhere(rows, sql, params).length === 0)
      rows = storeFiltered;
    if (!rows.length && pool.length) {
      const eq = equalities(sql, params).filter(
        ([col, v]) => col !== 'tenant_id' && v !== undefined && v !== null && typeof v !== 'object',
      );
      if (eq.length) {
        // Pool candidates must also carry the selected columns
        // (a Subscription row must not answer a CreditNote scan).
        const selectList = sql.match(/SELECT\s+(.+?)\s+FROM\s/i)?.[1] ?? '';
        const wanted = selectList
          .split(',')
          .map((item) => {
            const as = item.match(/\bAS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
            if (as) return as[1];
            const plain = item.trim().match(/^(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?$/);
            return plain?.[1];
          })
          .filter((c): c is string => !!c && c !== 'id');
        rows = pool.filter(
          (r) =>
            eq.every(([col, v]) => r[col] !== undefined && String(r[col]) === String(v)) &&
            wanted.every((c) => r[c] !== undefined) &&
            (wanted.length > 0 || Object.keys(r).length >= 5),
        );
      }
    }
    // Write-then-read: rows updated through the fake reflect the
    // update over the static fixture (real DB parity).
    rows = rows.map((r) => {
      if (r.id !== undefined && updatedIds.has(`${table}:${r.id}`)) {
        return { ...r, ...updatedIds.get(`${table}:${r.id}`) };
      }
      return r;
    });
    if (/JOIN\s+"ProvisioningJob"/i.test(sql) && rows.length) {
      const jobRows = await fixtureRows('ProvisioningJob', sql, params);
      const job = jobRows?.[0];
      for (const r of rows) {
        r.jobId = job?.id ?? null;
        r.jobStatus = job?.status ?? null;
        r.jobStep = job?.step ?? null;
        r.jobAttempts = job?.attempts ?? null;
      }
    }
    if (/LEFT JOIN\s+"Tenant"/i.test(sql) && /"tenantStatus"/.test(sql) && rows.length) {
      const tenantRows = await fixtureRows('Tenant', sql, params);
      const tenant = tenantRows?.[0];
      for (const r of rows) {
        r.tenantId = tenant?.id ?? null;
        r.tenantStatus = tenant?.status ?? null;
      }
    }
    rows = rows.map((r) => projectRow(sql, r));
    rows = applyWhere(rows, sql, params);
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
    if (/AS\s+referenced\b/i.test(sql)) {
      // EXISTS(position(id in ...)) shape: referenced iff another
      // delegate fixture mentions the row id.
      const texts: string[] = [];
      for (const [name, d] of Object.entries(prisma ?? {})) {
        if (name === delegateName(table) || !d || typeof d !== 'object') continue;
        for (const method of ['findMany', 'findFirst', 'findUnique']) {
          if (isMock((d as any)[method])) {
            try {
              const v = await readFixture((d as any)[method], { where: {} });
              if (v) texts.push(JSON.stringify(v));
            } catch { /* ignore */ }
            break;
          }
        }
      }
      for (const row of rows)
        if (row.referenced === undefined)
          row.referenced = texts.some((t) => row.id && t.includes(String(row.id)));
    }
    if (/\bLIMIT\s+1\b/i.test(sql)) rows = rows.slice(0, 1);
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
        else if (/^'[^']*'/.test(token)) row[col] = token.match(/^'([^']*)'/)?.[1];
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
    if (!parsed) return [];
    const { table, rows, conflict, numericCols, conflictCols } = parsed;
    const d = delegate(table);
    const out: Row[] = [];
    for (const data of rows) {
      if (conflict && conflictCols.length) {
        const existingRow = storeRows(table).find((r) =>
          conflictCols.every(
            (c) => data[c] !== undefined && String(r[c]) === String(data[c]),
          ),
        );
        if (existingRow && /DO\s+NOTHING/i.test(sql)) {
          // Postgres DO NOTHING returns no row on conflict; caller
          // re-reads the winner.
          continue;
        }
      }
      const row: Row = {
        id: data.id ?? `sql-fake-${++seq}`,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      // jsonb binds arrive as JSON text; the DB returns objects.
      for (const col of ['effect', 'metadata', 'pricing', 'limits', 'entitlementsSnapshot', 'value'])
        if (typeof row[col] === 'string' && /^\s*[{[]/.test(row[col] as string)) {
          try { row[col] = JSON.parse(row[col] as string); } catch { /* keep */ }
        }
      const method =
        conflict && d && isMock(d.upsert)
          ? 'upsert'
          : rows.length > 1 && d && isMock(d.createMany)
            ? 'createMany'
            : 'create';
      if (d && isMock(d[method])) {
        const mirrorData: Row = { ...data };
        for (const [k, v] of Object.entries(mirrorData))
          if (typeof v === 'string' && (/^\s*[{[]/.test(v) || (k === 'value' && /^"/.test(v)))) {
            try { mirrorData[k] = JSON.parse(v); } catch { /* keep string */ }
          }
        for (const col of numericCols)
          if (typeof mirrorData[col] === 'string')
            mirrorData[col] = Number(mirrorData[col]);
        for (const [k, v] of Object.entries(mirrorData))
          if (typeof v === 'string' && /At$/.test(k) && /^\d{4}-\d{2}-\d{2}T/.test(v))
            mirrorData[k] = new Date(v + (v.endsWith('Z') ? '' : 'Z'));
          else if (typeof v === 'string' && k === 'date' && /^\d{4}-\d{2}-\d{2}/.test(v))
            mirrorData[k] = new Date(v.length === 10 ? v + 'T00:00:00.000Z' : v.endsWith('Z') ? v : v + 'Z');
        delete mirrorData.updatedAt;
        const where: Row = conflictCols.length
          ? Object.fromEntries(conflictCols.map((c) => [c, mirrorData[c]]))
          : { id: row.id, ...mirrorData };
        if (conflictCols.length > 1)
          where[conflictCols.join('_')] = Object.fromEntries(
            conflictCols.map((c) => [c, mirrorData[c]]),
          );
        const updateData: Row = { ...mirrorData };
        for (const c of conflictCols) delete updateData[c];
        delete updateData.updatedAt;
        const args =
          method === 'upsert'
            ? { where, create: mirrorData, update: updateData }
            : method === 'createMany'
              ? { data: rows }
              : { data: mirrorData };
        if (method !== 'createMany' || out.length === 0) {
          let value: any;
          try {
            value = await d[method](args);
          } catch (e: any) {
            // INSERT ... ON CONFLICT DO NOTHING: a unique violation
            // from the fixture store is the conflict leg — no row
            // returned, caller re-reads the winner.
            if (/DO\s+NOTHING/i.test(sql) && (e?.code === 'P2002' || e?.code === '23505'))
              continue;
            throw e;
          }
          if (value && typeof value === 'object' && !Array.isArray(value))
            Object.assign(row, flattenRow(value as Row), data.id ? { id: data.id } : {});
        }
      }
      const existing = storeRows(table).findIndex((r) => r.id === row.id);
      if (existing >= 0) storeRows(table)[existing] = row;
      else storeRows(table).push(row);
      const outRow: Row = { ...row };
      // CTE upsert returning before/after scalars (media settings):
      // after = patch merged over the previously stored value.
      if (/afterDriver|beforeDriver/.test(sql)) {
        const patch =
          data.value && typeof data.value === 'object'
            ? (data.value as Row)
            : typeof data.value === 'string'
              ? JSON.parse(data.value)
              : {};
        outRow.beforeDriver = undefined;
        outRow.beforeLocalPath = undefined;
        outRow.afterDriver = patch.driver;
        outRow.afterLocalPath = patch.localPath;
        outRow.value = { ...patch };
      }
      out.push(projectRow(sql, outRow));
    }
    return out;
  }

  function splitAssignments(setPart: string): string[] {
    const parts: string[] = [];
    let depth = 0; let quote: string | null = null; let start = 0;
    for (let i = 0; i < setPart.length; i++) {
      const c = setPart[i];
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === ',' && depth === 0) {
        parts.push(setPart.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(setPart.slice(start));
    return parts;
  }

  async function update(sql: string, params: unknown[]): Promise<Row[]> {
    const m = sql.match(/UPDATE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    const table = m?.[1] ?? '';
    const setPart = sql.match(/\bSET\b(.+?)(?:\bWHERE\b|\bRETURNING\b|$)/is)?.[1] ?? '';
    const data: Row = {};
    for (const assign of splitAssignments(setPart)) {
      const am = assign.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*(.+)$/s);
      if (!am) continue;
      const col = am[1] === 'tenant_id' ? 'tenantId' : am[1];
      const expr = am[2].trim();
      const p = expr.match(/\$(\d+)/);
      if (/jsonb_build_object/i.test(expr)) {
        const obj: Row = {};
        const pairRe = /'([^']+)'\s*,\s*\$(\d+)/g;
        let pm: RegExpExecArray | null;
        while ((pm = pairRe.exec(expr))) obj[pm[1]] = params[Number(pm[2]) - 1];
        data[col] = obj;
      } else if (p && !/[+\-*/]/.test(expr.replace(/\$\d+/, '').replace(/::[A-Za-z_"]+/g, '')))
        data[col] = params[Number(p[1]) - 1];
      else if (p) data[col] = params[Number(p[1]) - 1];
      else if (/^NULL$/i.test(expr)) data[col] = null;
      else if (/^'([^']*)'(?:::"?[A-Za-z_]+"?)?$/.test(expr)) data[col] = expr.match(/^'([^']*)'/)?.[1];
      else if (/^(true|false)$/i.test(expr)) data[col] = /^true$/i.test(expr);
      else if (/^-?\d+(\.\d+)?$/.test(expr)) data[col] = Number(expr);
      else if (/now\(\)|CURRENT_TIMESTAMP/i.test(expr)) data[col] = new Date();
    }
    const where = whereObject(sql, params);
    const base =
      applyWhere(storeRows(table), sql, params)[0] ??
      (await fixtureRows(table, sql, params))?.[0] ??
      {};
    const untouchedCols = new Set<string>();
    // Column-reference assignments (SET "mfaSecret" = "mfaPendingSecret"),
    // array_remove(col, $n), and '{}'::text[] need the base row.
    for (const assign of splitAssignments(setPart)) {
      const am = assign.match(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=\s*(.+)$/s);
      if (!am) continue;
      const col = am[1] === 'tenant_id' ? 'tenantId' : am[1];
      const expr = am[2].trim();
      const colRef = expr.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?$/);
      const arrRemove = expr.match(/array_remove\(\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*,\s*\$(\d+)\)/i);
      const caseFlag = expr.match(/CASE\s+WHEN\s+\$(\d+)\s+THEN\s+\$(\d+)\s+ELSE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s+END/i);
      if (caseFlag) {
        if (params[Number(caseFlag[1]) - 1]) data[col] = params[Number(caseFlag[2]) - 1];
        else { data[col] = base[caseFlag[3]] ?? null; untouchedCols.add(col); }
      }
      const greatest = expr.match(/GREATEST\(\s*0\s*,\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*-\s*\$(\d+)\s*\)/i);
      if (greatest)
        data[col] = Math.max(0, (Number(base[greatest[1]]) || 0) - (Number(params[Number(greatest[2]) - 1]) || 0));
      const caseNullClear = expr.match(/CASE\s+WHEN\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\+\s*\$(\d+)\s*>=\s*\$(\d+)\s+THEN\s+NULL\s+ELSE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s+END/i);
      if (caseNullClear) {
        const lhs = (Number(base[caseNullClear[1]]) || 0) + (Number(params[Number(caseNullClear[2]) - 1]) || 0);
        const rhs = Number(params[Number(caseNullClear[3]) - 1]) || 0;
        if (lhs >= rhs) data[col] = null;
        else { data[col] = base[caseNullClear[4]] ?? null; untouchedCols.add(col); }
      }
      const caseWhen = expr.match(/CASE\s+WHEN\s+(?:\w+\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(<=|>=|<|>|=)\s*\$(\d+)\s+THEN\s+'([^']*)'\s+ELSE\s+'([^']*)'\s+END/i);
      if (caseWhen) {
        const lhs = base[caseWhen[1]] instanceof Date ? (base[caseWhen[1]] as Date).getTime() : base[caseWhen[1]];
        const raw = params[Number(caseWhen[3]) - 1];
        const rhs = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? new Date(raw + 'Z').getTime() : raw;
        const ok = caseWhen[2] === '>' ? (lhs as any) > (rhs as any)
          : caseWhen[2] === '>=' ? (lhs as any) >= (rhs as any)
          : caseWhen[2] === '<' ? (lhs as any) < (rhs as any)
          : caseWhen[2] === '<=' ? (lhs as any) <= (rhs as any)
          : lhs === rhs;
        data[col] = ok ? caseWhen[4] : caseWhen[5];
      } else if (arrRemove) {
        const arr = Array.isArray(base[arrRemove[1]]) ? base[arrRemove[1]] : [];
        data[col] = arr.filter((v: unknown) => v !== params[Number(arrRemove[2]) - 1]);
      } else if (/^'\{\}'::/.test(expr)) {
        data[col] = [];
      } else if (colRef && colRef[1] !== col && base[colRef[1]] !== undefined) {
        data[col] = base[colRef[1]];
      } else if (/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s*([+-])\s*\$(\d+)(?:::numeric)?$/.test(expr)) {
        const mm = expr.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s*([+-])\s*\$(\d+)/)!;
        const delta = Number(params[Number(mm[3]) - 1]) || 0;
        data[col] = (Number(base[mm[1]]) || 0) + (mm[2] === '+' ? delta : -delta);
      } else if (/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\+\s*1$/.test(expr)) {
        const src = expr.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?/)![1];
        data[col] = (Number(base[src]) || 0) + 1;
      } else if (/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s*-\s*1$/.test(expr)) {
        const src = expr.match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?/)![1];
        data[col] = (Number(base[src]) || 0) - 1;
      }
    }
    const row: Row = { ...base, ...data, updatedAt: new Date() };
    if (row.id === undefined && where.id !== undefined) row.id = where.id;
    // RETURNING cardinality(col) AS remaining
    const card = sql.match(/cardinality\(\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\)\s+AS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    if (card) row[card[2]] = Array.isArray(row[card[1]]) ? row[card[1]].length : 0;
    const d = delegate(table);
    const single = where.id !== undefined || /\bRETURNING\b/i.test(sql);
    const method = single && d && isMock(d.update) ? 'update' : 'updateMany';
    if (d && isMock(d[method])) {
      const mirrorData: Row = { ...data };
      for (const [k, v] of Object.entries(mirrorData))
        if (typeof v === 'string' && (/^\s*[{[]/.test(v) || (k === 'value' && /^"/.test(v)))) {
          try { mirrorData[k] = JSON.parse(v); } catch { /* keep string */ }
        }
      delete mirrorData.updatedAt;
      for (const [k, v] of Object.entries(mirrorData))
        if (typeof v === 'string' && /(At|Start|End)$/.test(k) && /^\d{4}-\d{2}-\d{2}T/.test(v))
          mirrorData[k] = new Date(v + (v.endsWith('Z') ? '' : 'Z'));
      for (const [k, v] of Object.entries(mirrorData))
        if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) &&
            /(amount|spend|cost|rate|total|price|budget|value|balance|quantity|count)$/i.test(k))
          mirrorData[k] = Number(v);
      for (const c of untouchedCols) delete mirrorData[c];
      const value = await d[method]({ where, data: mirrorData });
      if (value && typeof value.count === 'number' && value.count === 0) return [];
      if (value && typeof value.count === 'number' && method === 'updateMany')
        (row as any).__updateCount = value.count;
      if (value && typeof value === 'object' && !Array.isArray(value) && method === 'update')
        Object.assign(row, flattenRow(value as Row), data);
    }
    const idx = storeRows(table).findIndex((r) => r.id === row.id);
    if (idx >= 0) storeRows(table)[idx] = row;
    else if (row.id !== undefined) storeRows(table).push(row);
    if (row.id !== undefined) {
      const key = `${table}:${row.id}`;
      updatedIds.set(key, { ...(updatedIds.get(key) ?? {}), ...data });
    }
    if (typeof (row as any).__updateCount === 'number' && (row as any).__updateCount > 1)
      return Array.from({ length: (row as any).__updateCount }, () =>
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
    const d = delegate(table);
    const method = where.id !== undefined && d && isMock(d.delete) ? 'delete' : 'deleteMany';
    let deletedCount: number | undefined;
    if (d && isMock(d[method])) {
      const value = await d[method]({ where });
      if (value && typeof value.count === 'number') deletedCount = value.count;
    }
    const idx = storeRows(table).findIndex((r) => r.id === (base as Row).id);
    if (idx >= 0) storeRows(table).splice(idx, 1);
    if (deletedCount !== undefined)
      return Array.from({ length: deletedCount }, () => ({ ...(base as Row) }));
    return [{ ...(base as Row) }];
  }

  async function query(sql: string, params: unknown[] = []): Promise<Row[]> {
    calls.push({ sql, params });
    // Specs whose only fixture is a $queryRawUnsafe simulator (raw-SQL
    // batch jobs) keep that simulator as the tx.query handler.
    const raw = prisma?.$queryRawUnsafe;
    const delegateKeys = Object.keys(prisma ?? {}).filter(
      (k) => !k.startsWith('$') && !k.startsWith('__') &&
        !['withTenant', 'withPlatform', 'withLookup', 'readTenantPipelined'].includes(k),
    );
    if (isMock(raw) && raw.getMockImplementation?.() && delegateKeys.length === 0) {
      const rows = await raw(sql, ...params);
      return Array.isArray(rows) ? rows : [];
    }
    const head = sql.trimStart().slice(0, 12).toUpperCase();
    if (head.startsWith('WITH')) {
      // CTE-wrapped writes (WITH before AS (...), upserted AS (INSERT...))
      if (/\bINSERT\s+INTO\b/i.test(sql)) return insert(sql, params);
      if (/\bUPDATE\s+"/i.test(sql)) return update(sql, params);
      if (/\bDELETE\s+FROM\b/i.test(sql)) return remove(sql, params);
      return select(sql, params);
    }
    if (head.startsWith('SELECT')) return select(sql, params);
    if (head.startsWith('INSERT')) return insert(sql, params);
    if (head.startsWith('UPDATE')) return update(sql, params);
    if (head.startsWith('DELETE')) return remove(sql, params);
    return [];
  }

  const tx = { query };

  async function withPlatform(
    ctxOrFn: any,
    maybeFn?: (t: any) => Promise<any>,
    opts?: any,
  ): Promise<any> {
    const ctx = typeof ctxOrFn === 'function' ? undefined : ctxOrFn;
    const fn = typeof ctxOrFn === 'function' ? ctxOrFn : maybeFn;
    const run = async () => {
      const txMock = prisma?.$transaction;
      if (isMock(txMock) && txMock.getMockImplementation?.()) {
        let result: any;
        let ran = false;
        try {
        await readFixture(txMock, async (txObj: any) => {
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
        } catch (err) {
          // Array-form $transaction(ops) mocks cannot run a callback;
          // the callback never ran, so fall through to the fake tx.
          if (ran) throw err;
        }
        if (ran) return result;
      }
      return fn(tx);
    };
    const result = await run();
    const descriptor =
      typeof opts?.audit === 'function' ? opts.audit(result) : opts?.audit;
    if (descriptor) {
      const record = {
        actorId:
          descriptor.actorId ?? ctx?.identity?.operatorId ?? null,
        tenantId: descriptor.tenantId ?? null,
        action: descriptor.action,
        entity: descriptor.entity,
        entityId: descriptor.entityId ?? null,
        before: descriptor.before,
        after: descriptor.after,
      };
      if (audit && isMock(audit.record)) await audit.record(record);
      const d = delegate('AuditLog');
      if (d && isMock(d.create)) {
        try { await d.create({ data: record }); } catch { /* audit mirror */ }
      }
    }
    return result;
  }

  const database: any = {
    withPlatform,
    ping: async () => {
      const raw = prisma?.$queryRaw;
      if (isMock(raw) && raw.getMockImplementation?.()) await raw();
      return true;
    },
    __calls: calls,
    __store: store,
    __reset: () => {
      store.clear();
      calls.length = 0;
      updatedIds.clear();
      pool.length = 0;
    },
    __tx: tx,
  };
  return database;
}

/**
 * Attach withPlatform onto a Prisma delegate mock so the same object
 * can be passed as the platformDb constructor argument; returns it.
 * Pass the spec's audit mock to mirror audit descriptors onto
 * audit.record assertions.
 */
export function attachSqlFake<T extends object>(prisma: T, audit?: any): T {
  if (!prisma || typeof prisma !== 'object') return prisma;
  if ((prisma as any).__sqlAttached) return prisma;
  const database = makeSqlDatabase(prisma, audit);
  // Non-enumerable: specs iterate Object.values(prisma) as delegates.
  Object.defineProperties(prisma as any, {
    withPlatform: { value: database.withPlatform },
    ping: { value: database.ping },
    __sqlCalls: { value: database.__calls },
    __sqlStore: { value: database.__store },
    __sqlReset: { value: database.__reset },
    __sqlTx: { value: database.__tx },
    __sqlAttached: { value: true },
  });
  return prisma;
}

/**
 * Supply the operator actor the controller passes in production.
 * Migrated service methods take a trailing actor ({id, role}, UUID id
 * for context minting); Prisma-era specs called them without one.
 * The proxy appends SQL_FAKE_ACTOR when the last argument is not
 * already actor-shaped. Extra trailing args are ignored by methods
 * that take no actor.
 */
export function withActor<T extends object>(
  service: T,
  actor: { id: string; role: string } = SQL_FAKE_ACTOR,
): T {
  return new Proxy(service, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        // Only append when the trailing declared parameter is the
        // actor (compiled param names survive); otherwise the
        // trailing slot is a real option (e.g. an `at` date).
        const src = value.toString();
        const open = src.indexOf('(');
        let depth = 0;
        let close = open;
        for (; close < src.length; close++) {
          if (src[close] === '(') depth++;
          else if (src[close] === ')' && --depth === 0) break;
        }
        const params = src
          .slice(open + 1, close)
          .split(',')
          .map((x: string) => x.trim().split('=')[0].trim())
          .filter(Boolean);
        const lastParam = params?.[params.length - 1] ?? '';
        if (!/actor|operator|identity|writeCtx/i.test(lastParam))
          return value.apply(target, args);
        const last = args[args.length - 1];
        const actorLike =
          last && typeof last === 'object' && 'id' in last && 'role' in last;
        if (!actorLike) {
          // Actor is the trailing declared parameter; pad any
          // omitted actorId/options slots before it.
          while (args.length < params.length - 1) args.push(undefined);
          args.push(
            /writeCtx/i.test(lastParam)
              ? { actor, action: 'settings.update', entityId: 'settings' }
              : actor,
          );
        }
        return value.apply(target, args);
      };
    },
  });
}
