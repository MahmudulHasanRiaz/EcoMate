import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { OrderSmsDrizzleRepository } from '../../src/order-sms/order-sms-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation, packet15-E (DEC-22): order-sms.reads
 * closure (packet14, 5 sites: settingRows x2 callers, statusNames,
 * listLogs findMany+count) on embedded PG. New path = repository on
 * withTenant (tenant_id=$1 + FORCE RLS, read-only). Old-shape =
 * hand-built Prisma-shape expectation. Tenant B holds trap rows (same
 * channel/type, same status name/sortOrder, same dedupeKey/orderId/
 * recipient). FKs omitted so cross-tenant references can exist.
 * Traps: config/providerResponse SQL-NULL vs JSON-null vs object,
 * remainingBalanceAfter/segments = 0 (falsy), case-sensitive recipient
 * contains with literal % _ \ , createdAt tie -> id DESC, Bangla text.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const W = (d: string) => `${d} 10:00:00`;
const D = (d: string) => new Date(`${d}T10:00:00.000Z`);
const T = 'TEXT';
const TS = 'TIMESTAMP(3)';

const TABLES: Record<string, [string, string][]> = {
  NotificationSetting: [
    ['channel', T], ['type', T], ['enabled', 'BOOLEAN'],
    ['config', 'JSONB'], ['createdAt', TS], ['updatedAt', TS],
  ],
  OrderStatus: [
    ['name', T], ['color', T], ['nextStatuses', 'JSONB'],
    ['isInitial', 'BOOLEAN'], ['isFinal', 'BOOLEAN'],
    ['sortOrder', 'INTEGER'], ['createdAt', TS],
  ],
  OrderSmsLog: [
    ['orderId', T], ['displayId', T], ['eventType', T],
    ['fromStatus', T], ['toStatus', T], ['transitionId', T],
    ['recipient', T], ['message', T], ['status', T],
    ['segments', 'INTEGER'], ['costUnits', 'INTEGER'],
    ['attempts', 'INTEGER'], ['providerMessageId', T],
    ['providerResponse', 'JSONB'], ['remainingBalanceAfter', 'INTEGER'],
    ['error', T], ['dedupeKey', T], ['createdAt', TS],
    ['updatedAt', TS], ['sentAt', TS], ['failedAt', TS],
  ],
};

function schemaSql(): string {
  const tables = Object.entries(TABLES)
    .map(([name, cols]) => {
      const defs = cols.map(([c, ty]) => `"${c}" ${ty}`).join(', ');
      return (
        `CREATE TABLE "${name}" ("tenant_id" UUID NOT NULL DEFAULT ` +
        `(NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid, ` +
        `"id" TEXT NOT NULL, ${defs}, CONSTRAINT "${name}_pkey" PRIMARY KEY ("id"));`
      );
    })
    .join('\n');
  const names = Object.keys(TABLES).map((n) => `'${n}'`).join(',');
  return `
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
${tables}
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[${names}] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;
}

let golden: GoldenDb;
let db: DatabaseService;
let oldPool: Pool;
let repo: OrderSmsDrizzleRepository;

function serviceConfig(connectionString: string): DatabaseConfig {
  return {
    enabled: true, connectionString, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet15e',
  };
}

const JSON_COLS = new Set(['config', 'nextStatuses', 'providerResponse']);

async function seed(
  tenantId: string, table: string, rows: Record<string, unknown>[],
): Promise<void> {
  await db.withTenant(tenantId, async (tx) => {
    for (const row of rows) {
      const cols = Object.keys(row);
      await tx.query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) =>
          JSON_COLS.has(c) && row[c] !== null
            ? JSON.stringify(row[c]) // 'null' string => JSON-null, not SQL NULL
            : row[c]),
      );
    }
  });
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

const logRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, orderId: 'ord-a', displayId: 'ORD-A1', eventType: 'order_confirmed',
  fromStatus: null, toStatus: 'Confirmed', transitionId: 'tr-a1',
  recipient: '01711111111', message: 'আপনার অর্ডার নিশ্চিত হয়েছে',
  status: 'sent', segments: 2, costUnits: 2, attempts: 1,
  providerMessageId: 'pm-1', providerResponse: { code: 0, msg: 'ok' },
  remainingBalanceAfter: 0, error: null, dedupeKey: 'dk-1',
  createdAt: W('2026-12-02'), updatedAt: W('2026-12-02'),
  sentAt: W('2026-12-02'), failedAt: null, ...over,
});

const expectedLog = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_A, id: 'log-a1', orderId: 'ord-a', displayId: 'ORD-A1',
  eventType: 'order_confirmed', fromStatus: null, toStatus: 'Confirmed',
  transitionId: 'tr-a1', recipient: '01711111111',
  message: 'আপনার অর্ডার নিশ্চিত হয়েছে', status: 'sent', segments: 2,
  costUnits: 2, attempts: 1, providerMessageId: 'pm-1',
  providerResponse: { code: 0, msg: 'ok' }, remainingBalanceAfter: 0,
  error: null, dedupeKey: 'dk-1', createdAt: D('2026-12-02'),
  updatedAt: D('2026-12-02'), sentAt: D('2026-12-02'), failedAt: null,
  ...over,
});

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-packet15e] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql());
  } finally {
    await owner.end().catch(() => undefined);
  }
  db = new DatabaseService({ config: serviceConfig(golden.appUrl) });
  oldPool = new Pool({ connectionString: golden.appUrl, max: 2 });
  oldPool.on('error', () => undefined);
  repo = new OrderSmsDrizzleRepository(db);

  await seed(TENANT_A, 'NotificationSetting', [
    {
      id: 'set-a2', channel: 'sms', type: 'order_status', enabled: false,
      config: null, // SQL NULL (DbNull)
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    },
    {
      id: 'set-a1', channel: 'sms', type: 'order_confirmed', enabled: true,
      config: { template: 'হ্যালো {name}', statuses: ['Confirmed'] },
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-02'),
    },
    {
      id: 'set-a3', channel: 'email', type: 'order_confirmed', enabled: true,
      config: {}, createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
    },
  ]);
  // Tenant B trap: same channel/type, different config.
  await seed(TENANT_B, 'NotificationSetting', [{
    id: 'set-b1', channel: 'sms', type: 'order_confirmed', enabled: false,
    config: { template: 'B-SECRET' },
    createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
  }]);

  await seed(TENANT_A, 'OrderStatus', [
    {
      id: 'st-a2', name: 'Shipped', color: '#111111', nextStatuses: [],
      isInitial: false, isFinal: false, sortOrder: 2,
      createdAt: W('2026-12-01'),
    },
    {
      id: 'st-a1', name: 'Confirmed', color: '#222222', nextStatuses: [],
      isInitial: true, isFinal: false, sortOrder: 1,
      createdAt: W('2026-12-01'),
    },
    {
      // sortOrder tie with st-a2 -> id ASC tiebreaker.
      id: 'st-a3', name: 'কাস্টম স্ট্যাটাস', color: '#333333',
      nextStatuses: [], isInitial: false, isFinal: false, sortOrder: 2,
      createdAt: W('2026-12-01'),
    },
  ]);
  await seed(TENANT_B, 'OrderStatus', [{
    id: 'st-b1', name: 'B-Only-Status', color: '#000000', nextStatuses: [],
    isInitial: false, isFinal: false, sortOrder: 1,
    createdAt: W('2026-12-01'),
  }]);

  await seed(TENANT_A, 'OrderSmsLog', [
    logRow('log-a1'),
    logRow('log-a2', {
      // createdAt tie with log-a1 -> id DESC puts log-a2 first.
      eventType: 'order_status', fromStatus: 'Confirmed',
      toStatus: 'Shipped', transitionId: null, displayId: null,
      recipient: '0171ABC%_\\99', status: 'failed', segments: 0,
      costUnits: 0, attempts: 3, providerMessageId: null,
      providerResponse: null, remainingBalanceAfter: null,
      error: 'provider timeout', dedupeKey: 'dk-2',
      sentAt: null, failedAt: W('2026-12-03'),
    }),
    logRow('log-a3', {
      orderId: 'ord-a2', displayId: 'ORD-A2', status: 'queued',
      recipient: '01822222222', dedupeKey: 'dk-3',
      providerResponse: 'JSON_NULL_MARKER', // replaced below
      createdAt: W('2026-12-01'), updatedAt: W('2026-12-01'),
      sentAt: null,
    }),
  ]);
  // log-a3 providerResponse must be JSON-null ('null'::jsonb), not the
  // marker string: rewrite it directly under tenant context.
  await db.withTenant(TENANT_A, async (tx) => {
    await tx.query(
      `UPDATE "OrderSmsLog" SET "providerResponse" = 'null'::jsonb WHERE id = $1`,
      ['log-a3'],
    );
  });
  // Tenant B trap: same orderId/dedupeKey/recipient as A.
  await seed(TENANT_B, 'OrderSmsLog', [
    logRow('log-b1', { message: 'B-SECRET-MESSAGE' }),
  ]);
}, 120_000);

afterAll(async () => {
  await oldPool?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('packet15e order-sms golden', () => {
  it('settingRows zero-diff: type order, config object/SQL-null, channel filter, B trap invisible', async () => {
    const rows = await repo.settingRows(TENANT_A, 'sms');
    assertZeroDiff('settingRows', json([
      {
        tenantId: TENANT_A, id: 'set-a1', channel: 'sms',
        type: 'order_confirmed', enabled: true,
        config: { template: 'হ্যালো {name}', statuses: ['Confirmed'] },
        createdAt: D('2026-12-01'), updatedAt: D('2026-12-02'),
      },
      {
        tenantId: TENANT_A, id: 'set-a2', channel: 'sms',
        type: 'order_status', enabled: false, config: null,
        createdAt: D('2026-12-01'), updatedAt: D('2026-12-01'),
      },
    ]), json(rows));
    expect(JSON.stringify(rows)).not.toContain('B-SECRET');
    expect(await repo.settingRows(TENANT_C, 'sms')).toEqual([]);
  });

  it('statusNames zero-diff: sortOrder + id tiebreaker, Bangla, B trap invisible', async () => {
    const names = await repo.statusNames(TENANT_A);
    assertZeroDiff('statusNames', [
      { name: 'Confirmed' }, { name: 'Shipped' },
      { name: 'কাস্টম স্ট্যাটাস' },
    ], names);
    expect(await repo.statusNames(TENANT_C)).toEqual([]);
  });

  it('listLogs zero-diff: full shape, createdAt tie id DESC, total, pagination', async () => {
    const page1 = await repo.listLogs(TENANT_A, {}, 0, 2);
    expect(page1.total).toBe(3);
    assertZeroDiff('listLogs page1', json([
      expectedLog({
        id: 'log-a2', eventType: 'order_status', fromStatus: 'Confirmed',
        toStatus: 'Shipped', transitionId: null, displayId: null,
        recipient: '0171ABC%_\\99', status: 'failed', segments: 0,
        costUnits: 0, attempts: 3, providerMessageId: null,
        providerResponse: null, remainingBalanceAfter: null,
        error: 'provider timeout', dedupeKey: 'dk-2',
        sentAt: null, failedAt: D('2026-12-03'),
      }),
      expectedLog(),
    ]), json(page1.data));
    const page2 = await repo.listLogs(TENANT_A, {}, 2, 2);
    expect(page2.total).toBe(3);
    // JSON-null providerResponse reads back as null (Prisma read shape).
    assertZeroDiff('listLogs page2', json([
      expectedLog({
        id: 'log-a3', orderId: 'ord-a2', displayId: 'ORD-A2',
        status: 'queued', recipient: '01822222222', dedupeKey: 'dk-3',
        providerResponse: null, createdAt: D('2026-12-01'),
        updatedAt: D('2026-12-01'), sentAt: null,
      }),
    ]), json(page2.data));
    expect(JSON.stringify(page1)).not.toContain('B-SECRET');
  });

  it('listLogs filters: status/orderId/eventType combined + isolation', async () => {
    const byStatus = await repo.listLogs(TENANT_A, { status: 'failed' }, 0, 20);
    expect(byStatus.data.map((r) => r.id)).toEqual(['log-a2']);
    expect(byStatus.total).toBe(1);
    const combined = await repo.listLogs(
      TENANT_A,
      { status: 'sent', orderId: 'ord-a', eventType: 'order_confirmed' },
      0, 20,
    );
    expect(combined.data.map((r) => r.id)).toEqual(['log-a1']);
    const mismatch = await repo.listLogs(
      TENANT_A, { status: 'sent', eventType: 'order_status' }, 0, 20,
    );
    expect(mismatch).toEqual({ data: [], total: 0 });
    // B's log shares orderId ord-a: A sees only its own, C sees none.
    const byOrder = await repo.listLogs(TENANT_A, { orderId: 'ord-a' }, 0, 20);
    expect(byOrder.total).toBe(2);
    expect(await repo.listLogs(TENANT_C, {}, 0, 20))
      .toEqual({ data: [], total: 0 });
  });

  it('listLogs search: case-sensitive contains, literal % _ \\ escaped', async () => {
    const upper = await repo.listLogs(TENANT_A, { search: 'ABC' }, 0, 20);
    expect(upper.data.map((r) => r.id)).toEqual(['log-a2']);
    // Prisma contains without insensitive mode: lowercase must NOT match.
    const lower = await repo.listLogs(TENANT_A, { search: 'abc' }, 0, 20);
    expect(lower).toEqual({ data: [], total: 0 });
    // Literal %_ must not act as wildcards (would match every row).
    const literal = await repo.listLogs(TENANT_A, { search: '%_' }, 0, 20);
    expect(literal.data.map((r) => r.id)).toEqual(['log-a2']);
    const backslash = await repo.listLogs(TENANT_A, { search: '\\99' }, 0, 20);
    expect(backslash.data.map((r) => r.id)).toEqual(['log-a2']);
    const phone = await repo.listLogs(TENANT_A, { search: '0171111' }, 0, 20);
    expect(phone.data.map((r) => r.id)).toEqual(['log-a1']);
    const blank = await repo.listLogs(TENANT_A, { search: '   ' }, 0, 20);
    expect(blank.total).toBe(3);
  });

  it('RLS: no tenant GUC = 0 rows on raw pool, all three tables', async () => {
    const client = await oldPool.connect();
    try {
      for (const table of Object.keys(TABLES)) {
        const res = await client.query(
          `SELECT count(*)::int AS n FROM "${table}"`,
        );
        expect(res.rows[0].n).toBe(0);
      }
    } finally {
      client.release();
    }
  });
});
