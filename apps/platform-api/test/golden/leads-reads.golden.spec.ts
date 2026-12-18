// Pin the process timezone before any Date/pg parsing: TIMESTAMP(3)
// columns are naive UTC wall time in Prisma's shape, and node-pg parses
// them as local time. Without this the zero-diff below would depend on
// the machine the harness runs on.
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  mintPublicCaptureContext,
  type DatabaseConfig,
  type PlatformContext,
} from '../../src/database';
import {
  detailLead,
  exportLeadRows,
  listAssignees,
  listLeads,
} from '../../src/leads/leads.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + grant/audit negatives, platform P1 leads.reads
 * pilot (PLATFORM-INFRA-DESIGN §8/§9.2). Real embedded PostgreSQL, no
 * mocks: hand-built Prisma-shape expectations (LeadsService.list /
 * detail / assignees / exportRows semantics) canonical-JSON compared
 * with zero diff against the Drizzle-path functions run inside
 * PlatformDatabaseService.withPlatform as platform_app.
 *
 * Contract assumed from the parallel workers (coordinator: adjust here
 * if the landed signatures differ):
 *  - new PlatformDatabaseService({ config }); withPlatform(ctx, fn, opts)
 *  - mintOperatorContext({ operatorId, role, purpose, ... })
 *  - mintPublicCaptureContext({ ip?, userAgent? })
 *  - listLeads(tx, { page, limit, status?, search?, overdue? })
 *      -> { data, total } (meta/page clamping shape is the service's;
 *         page/limit clamping itself is mirrored in the function)
 *  - detailLead(tx, id) -> lead shape with convertedTenant/assignedTo
 *      joins (null when absent; NotFound stays a service concern)
 *  - listAssignees(tx) -> [{ id, name, email, role }] name ASC
 *  - exportLeadRows(tx, { status?, search?, overdue?, cap })
 *      -> { rows, truncated } capped at cap (service passes
 *         LEAD_EXPORT_MAX_ROWS = 10_000),
 *         rows are bare Lead scalars (no joins), as Prisma exportRows.
 * Ordering is createdAt DESC, id DESC (tiebreaker the Prisma path
 * lacks — design §8 pins it on the converted path).
 *
 * Grant posture proven is the §7 END state (platform_app /
 * platform_public) even though live runtime is still superuser during
 * coexistence (§7B): scratch roles prove grant shape, not live posture.
 * The facade has one pool (platform_app here); platform_public grants
 * are proven with a direct client, since a per-identity pool is the
 * role-split packet's work.
 */

const OP_SUPER = '11111111-1111-4111-8111-111111111111';
const OP_BILLING = '22222222-2222-4222-8222-222222222222';
const OP_SUPPORT = '33333333-3333-4333-8333-333333333333';
const OP_READONLY = '44444444-4444-4444-8444-444444444444';
const OP_DISABLED = '55555555-5555-4555-8555-555555555555';
const OP_GHOST = '99999999-9999-4999-8999-999999999999'; // valid UUID, no row
const TENANT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TENANT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const T = (iso: string) => new Date(iso);
const PAST = T('2026-12-01T09:00:00.000Z'); // follow-up already due
const FUTURE = T('2027-01-15T09:00:00.000Z');

type Row = Record<string, unknown>;

/** Full Lead scalar shape, NULL-heavy by default (Prisma findMany row). */
function leadShape(over: Row): Row {
  return {
    id: 'unset',
    name: 'Unset',
    contact: 'unset@example.com',
    contactType: 'email',
    message: null,
    monthlyOrders: null,
    source: 'landing_page_lead_form',
    status: 'NEW',
    consentGiven: false,
    consentText: null,
    utmSource: null,
    utmCampaign: null,
    assignedToId: null,
    claimedById: null,
    claimedAt: null,
    claimExpiresAt: null,
    followUpAt: null,
    internalNotes: null,
    convertedTenantId: null,
    ip: null,
    userAgent: null,
    fbp: null,
    fbc: null,
    eventId: null,
    ttclid: null,
    tiktokEventId: null,
    createdAt: T('2026-12-10T10:00:00.000Z'),
    updatedAt: T('2026-12-10T10:00:00.000Z'),
    ...over,
  };
}

const JOIN_NONE = { convertedTenant: null, assignedTo: null, claimedBy: null };
const JOIN_TENANT_1 = {
  convertedTenant: { id: TENANT_1, name: 'পাঞ্জাবি ক্লাব', slug: 'panjabi-club' },
};
const JOIN_SUPPORT = {
  assignedTo: { id: OP_SUPPORT, name: 'Arif Support', email: 'arif@example.com' },
};
const JOIN_BILLING = {
  assignedTo: { id: OP_BILLING, name: 'Bina Billing', email: 'bina@example.com' },
};

/**
 * Seeded leads. createdAt DESC, id DESC order is:
 * L8, L3, L2 (L3/L2 tie on createdAt, L3 id wins), L10, L9, L7, L6,
 * L5, L4, L1 — the list test pins exactly that.
 */
const LEADS: Row[] = [
  // L1: NULL-heavy, Bangla name, oldest.
  leadShape({
    id: 'lead-01-null-bangla',
    name: 'মোঃ রফিকুল ইসলাম',
    contact: '+8801712345678',
    contactType: 'phone',
    createdAt: T('2026-12-05T08:00:00.000Z'),
    updatedAt: T('2026-12-05T08:00:00.000Z'),
  }),
  // L2: converted + assigned, terminal WON with past follow-up.
  leadShape({
    id: 'lead-02-converted-won',
    name: 'Converted Trader',
    contact: 'converted@example.com',
    message: 'Dhaka shop, wants POS',
    monthlyOrders: '500-1000',
    status: 'WON',
    consentGiven: true,
    consentText: 'আমি সম্মতি দিচ্ছি',
    utmSource: 'facebook',
    utmCampaign: 'dec-launch',
    assignedToId: OP_SUPPORT,
    followUpAt: PAST,
    internalNotes: 'Converted after demo',
    convertedTenantId: TENANT_1,
    ip: '103.0.113.7',
    userAgent: 'Mozilla/5.0 (golden)',
    fbp: 'fb.1.123',
    fbc: 'fb.1.456',
    eventId: 'evt-02',
    ttclid: 'tt-02',
    tiktokEventId: 'tte-02',
    createdAt: T('2026-12-12T10:00:00.000Z'),
    updatedAt: T('2026-12-13T10:00:00.000Z'),
  }),
  // L3: assigned, non-terminal, past follow-up => the overdue row.
  // Same createdAt as L2; id DESC puts L3 first.
  leadShape({
    id: 'lead-03-overdue',
    name: 'Overdue Operator Lead',
    contact: '+8801812345678',
    contactType: 'phone',
    message: 'Call me back',
    status: 'CONTACTED',
    assignedToId: OP_BILLING,
    followUpAt: PAST,
    createdAt: T('2026-12-12T10:00:00.000Z'),
    updatedAt: T('2026-12-12T11:00:00.000Z'),
  }),
  // L4: ILIKE metacharacters are literal text in name and message.
  leadShape({
    id: 'lead-04-ilike-literal',
    name: '100%_sure \\ Traders',
    contact: 'literal@example.com',
    message: 'Asked about 50%_off deal',
    status: 'QUALIFIED',
    createdAt: T('2026-12-06T10:00:00.000Z'),
    updatedAt: T('2026-12-06T10:00:00.000Z'),
  }),
  // L5: decoy — matches L4's search terms only if %/_ act as wildcards.
  leadShape({
    id: 'lead-05-ilike-decoy',
    name: '100XsureYTraders',
    contact: 'decoy@example.com',
    message: 'Asked about 50Xoff deal',
    status: 'QUALIFIED',
    createdAt: T('2026-12-07T10:00:00.000Z'),
    updatedAt: T('2026-12-07T10:00:00.000Z'),
  }),
  // L6/L7: terminal LOST/CLOSED with past follow-ups (never overdue
  // unless the operator explicitly filters that status).
  leadShape({
    id: 'lead-06-lost',
    name: 'Lost Lead',
    contact: 'lost@example.com',
    status: 'LOST',
    followUpAt: PAST,
    createdAt: T('2026-12-08T10:00:00.000Z'),
    updatedAt: T('2026-12-08T10:00:00.000Z'),
  }),
  leadShape({
    id: 'lead-07-closed',
    name: 'Closed Lead',
    contact: 'closed@example.com',
    status: 'CLOSED',
    followUpAt: PAST,
    createdAt: T('2026-12-09T10:00:00.000Z'),
    updatedAt: T('2026-12-09T10:00:00.000Z'),
  }),
  // L8: future follow-up, lowercase 'dhaka' for case-insensitive search.
  leadShape({
    id: 'lead-08-demo',
    name: 'Demo Scheduled',
    contact: '+8801912345678',
    contactType: 'phone',
    message: 'dhaka outlet demo',
    status: 'DEMO_SCHEDULED',
    followUpAt: FUTURE,
    createdAt: T('2026-12-14T10:00:00.000Z'),
    updatedAt: T('2026-12-14T10:00:00.000Z'),
  }),
  // L9: uppercase contact for case-insensitive contact search.
  leadShape({
    id: 'lead-09-upper-contact',
    name: 'Upper Contact',
    contact: 'UPPER@Example.COM',
    createdAt: T('2026-12-10T12:00:00.000Z'),
    updatedAt: T('2026-12-10T12:00:00.000Z'),
  }),
  // L10: dedicated mutation target for the audit tests (kept out of
  // every filter expectation above except the unfiltered list).
  leadShape({
    id: 'lead-10-audit-target',
    name: 'Audit Target',
    contact: 'audit@example.com',
    createdAt: T('2026-12-11T10:00:00.000Z'),
    updatedAt: T('2026-12-11T10:00:00.000Z'),
  }),
];

const byId = (id: string): Row => {
  const row = LEADS.find((l) => l.id === id);
  if (!row) throw new Error(`seed lead ${id} missing`);
  return row;
};
/** Expected list/detail shape: scalars + detail joins. */
const detailShape = (id: string, joins: Row = JOIN_NONE): Row => ({
  ...byId(id),
  ...JOIN_NONE,
  ...joins,
});

const OPERATORS: Row[] = [
  { id: OP_SUPER, email: 'sana@example.com', name: 'Sana Super', role: 'SUPERADMIN', status: 'ACTIVE' },
  { id: OP_BILLING, email: 'bina@example.com', name: 'Bina Billing', role: 'BILLING', status: 'ACTIVE' },
  { id: OP_SUPPORT, email: 'arif@example.com', name: 'Arif Support', role: 'SUPPORT', status: 'ACTIVE' },
  { id: OP_READONLY, email: 'rita@example.com', name: 'Rita Readonly', role: 'READONLY', status: 'ACTIVE' },
  { id: OP_DISABLED, email: 'dan@example.com', name: 'Dan Disabled', role: 'SUPPORT', status: 'DISABLED' },
];

let golden: GoldenDb;
let db: PlatformDatabaseService;

const readCtx = (): PlatformContext =>
  mintOperatorContext({ operatorId: OP_SUPPORT, role: 'SUPPORT', purpose: 'leads.read' });
const exportCtx = (): PlatformContext =>
  mintOperatorContext({ operatorId: OP_BILLING, role: 'BILLING', purpose: 'leads.export' });

async function insertRow(client: Client, table: string, row: Row): Promise<void> {
  const cols = Object.keys(row);
  await client.query(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
      `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    cols.map((c) => row[c]),
  );
}

async function ownerQuery<T extends Row = Row>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: golden.ownerUrl });
  try {
    await client.connect();
    const r = await client.query(text, params);
    return r.rows as T[];
  } finally {
    await client.end().catch(() => undefined);
  }
}

const codeOf = (err: unknown): string | undefined =>
  (err as { code?: string })?.code;

/** Assert a direct-client statement is denied with 42501. */
async function expectDenied(url: string, text: string, params: unknown[] = []): Promise<void> {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    await expect(client.query(text, params)).rejects.toMatchObject({ code: '42501' });
  } finally {
    await client.end().catch(() => undefined);
  }
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(`[golden-platform-p1] mode=${golden.mode} server=${golden.serverVersion}`);

  const schemaSql = fs.readFileSync(
    path.join(__dirname, 'platform-p1-schema.sql'),
    'utf8',
  );
  const owner = new Client({ connectionString: golden.ownerUrl });
  try {
    await owner.connect();
    await owner.query(schemaSql);

    // Operators with every secret column seeded: the assignees/list
    // shapes must prove these never surface.
    for (const op of OPERATORS) {
      await insertRow(owner, 'PlatformUser', {
        ...op,
        passwordHash: `hash-SECRET-${op.id}`,
        avatarKey: `avatar-SECRET-${op.id}`,
        mfaSecret: `mfa-SECRET-${op.id}`,
        mfaPendingSecret: `mfa-pending-SECRET-${op.id}`,
        mfaEnabledAt: T('2026-11-01T00:00:00.000Z'),
        mfaRecoveryCodes: [`recovery-SECRET-${op.id}`],
        failedLoginCount: 2,
        lockedUntil: null,
        lastLoginAt: T('2026-12-15T00:00:00.000Z'),
        createdAt: T('2026-11-01T00:00:00.000Z'),
        updatedAt: T('2026-11-01T00:00:00.000Z'),
      });
    }

    await insertRow(owner, 'Tenant', {
      id: TENANT_1, slug: 'panjabi-club', name: 'পাঞ্জাবি ক্লাব',
      status: 'ACTIVE', isSystem: false, ownerEmail: 'owner@example.com',
      ownerPhone: '+8801700000000', mediaRetentionDays: null,
      planVersionId: null, trialEndsAt: null, currentPeriodStart: null,
      currentPeriodEnd: null, graceEndsAt: null, suspendedAt: null,
      deletedAt: null,
      createdAt: T('2026-12-01T00:00:00.000Z'),
      updatedAt: T('2026-12-01T00:00:00.000Z'),
    });
    // NULL-heavy tenant with a dangling planVersionId (FK omitted in
    // the pilot schema) — joins must not care.
    await insertRow(owner, 'Tenant', {
      id: TENANT_2, slug: 'null-heavy', name: 'Null Heavy Tenant',
      status: 'TRIAL', isSystem: false, ownerEmail: 'null@example.com',
      ownerPhone: null, mediaRetentionDays: null,
      planVersionId: 'dangling-plan-version', trialEndsAt: FUTURE,
      currentPeriodStart: null, currentPeriodEnd: null, graceEndsAt: null,
      suspendedAt: null, deletedAt: null,
      createdAt: T('2026-12-02T00:00:00.000Z'),
      updatedAt: T('2026-12-02T00:00:00.000Z'),
    });

    for (const lead of LEADS) await insertRow(owner, 'Lead', lead);
  } finally {
    await owner.end().catch(() => undefined);
  }

  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p1',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('leads.reads equivalence (zero diff vs Prisma shape)', () => {
  it('list: full order incl. createdAt tie, joins, total', async () => {
    const result = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20 }),
    );
    assertZeroDiff('list unfiltered', {
      data: [
        detailShape('lead-08-demo'),
        detailShape('lead-03-overdue', JOIN_BILLING),
        detailShape('lead-02-converted-won', { ...JOIN_TENANT_1, ...JOIN_SUPPORT }),
        detailShape('lead-10-audit-target'),
        detailShape('lead-09-upper-contact'),
        detailShape('lead-07-closed'),
        detailShape('lead-06-lost'),
        detailShape('lead-05-ilike-decoy'),
        detailShape('lead-04-ilike-literal'),
        detailShape('lead-01-null-bangla'),
      ],
      total: 10,
    }, result);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('list: pagination page 2 with total from the same tx', async () => {
    const result = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 2, limit: 4 }),
    );
    assertZeroDiff('list page 2', {
      data: [
        detailShape('lead-09-upper-contact'),
        detailShape('lead-07-closed'),
        detailShape('lead-06-lost'),
        detailShape('lead-05-ilike-decoy'),
      ],
      total: 10,
    }, result);
  });

  it('list: status filter', async () => {
    const result = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, status: 'QUALIFIED' }),
    );
    assertZeroDiff('list status=QUALIFIED', {
      data: [detailShape('lead-05-ilike-decoy'), detailShape('lead-04-ilike-literal')],
      total: 2,
    }, result);
  });

  it('list: search is case-insensitive across name/contact/message', async () => {
    const byMessage = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, search: 'DHAKA' }),
    );
    assertZeroDiff('search DHAKA', {
      data: [
        detailShape('lead-08-demo'),
        detailShape('lead-02-converted-won', { ...JOIN_TENANT_1, ...JOIN_SUPPORT }),
      ],
      total: 2,
    }, byMessage);

    const byContact = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, search: 'upper@example' }),
    );
    assertZeroDiff('search contact', {
      data: [detailShape('lead-09-upper-contact')],
      total: 1,
    }, byContact);

    const byBangla = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, search: 'রফিকুল' }),
    );
    assertZeroDiff('search Bangla', {
      data: [detailShape('lead-01-null-bangla')],
      total: 1,
    }, byBangla);
  });

  it('list: ILIKE % and _ in search are literal, not wildcards', async () => {
    for (const search of ['100%_sure', '50%_off']) {
      const result = await db.withPlatform(readCtx(), (tx) =>
        listLeads(tx, { page: 1, limit: 20, search }),
      );
      assertZeroDiff(`search literal ${search}`, {
        data: [detailShape('lead-04-ilike-literal')],
        total: 1,
      }, result);
    }
  });

  it('list: overdue excludes terminal statuses', async () => {
    const result = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, overdue: 'true' }),
    );
    assertZeroDiff('overdue', {
      data: [detailShape('lead-03-overdue', JOIN_BILLING)],
      total: 1,
    }, result);
  });

  it('list: explicit terminal status + overdue returns that status', async () => {
    const won = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, status: 'WON', overdue: 'true' }),
    );
    assertZeroDiff('WON+overdue', {
      data: [detailShape('lead-02-converted-won', { ...JOIN_TENANT_1, ...JOIN_SUPPORT })],
      total: 1,
    }, won);

    const lost = await db.withPlatform(readCtx(), (tx) =>
      listLeads(tx, { page: 1, limit: 20, status: 'LOST', overdue: 'true' }),
    );
    assertZeroDiff('LOST+overdue', {
      data: [detailShape('lead-06-lost')],
      total: 1,
    }, lost);
  });

  it('detail: converted + assigned joins, NULL joins, missing id', async () => {
    const converted = await db.withPlatform(readCtx(), (tx) =>
      detailLead(tx, 'lead-02-converted-won'),
    );
    assertZeroDiff(
      'detail converted',
      detailShape('lead-02-converted-won', { ...JOIN_TENANT_1, ...JOIN_SUPPORT }),
      converted,
    );
    expect(JSON.stringify(converted)).not.toContain('SECRET');

    const nullHeavy = await db.withPlatform(readCtx(), (tx) =>
      detailLead(tx, 'lead-01-null-bangla'),
    );
    assertZeroDiff('detail null-heavy', detailShape('lead-01-null-bangla'), nullHeavy);

    const missing = await db.withPlatform(readCtx(), (tx) =>
      detailLead(tx, 'lead-does-not-exist'),
    );
    expect(missing ?? null).toBeNull();
  });

  it('assignees: ACTIVE triage roles only, name ASC, no secrets', async () => {
    const result = await db.withPlatform(readCtx(), (tx) => listAssignees(tx));
    assertZeroDiff('assignees', [
      { id: OP_SUPPORT, name: 'Arif Support', email: 'arif@example.com', role: 'SUPPORT' },
      { id: OP_BILLING, name: 'Bina Billing', email: 'bina@example.com', role: 'BILLING' },
      { id: OP_SUPER, name: 'Sana Super', email: 'sana@example.com', role: 'SUPERADMIN' },
    ], result);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SECRET');
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('mfa');
    expect(serialized).not.toContain('Rita Readonly');
    expect(serialized).not.toContain('Dan Disabled');
  });

  it('export: bare scalar rows, not truncated under the cap', async () => {
    const result = await db.withPlatform(exportCtx(), (tx) =>
      exportLeadRows(tx, { search: 'রফিকুল', cap: 10_000 }),
    );
    assertZeroDiff('export small', {
      rows: [byId('lead-01-null-bangla')],
      truncated: false,
    }, result);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('export: cap at 10,000 rows with truncated=true', async () => {
    await ownerQuery(
      `INSERT INTO "Lead" ("id", "name", "contact", "contactType", "status",
         "createdAt", "updatedAt")
       SELECT 'exportcap-' || lpad(g::text, 6, '0'), 'ExportCap ' || g,
         'exportcap' || g || '@example.com', 'email', 'NEW',
         TIMESTAMP '2026-12-03 10:00:00', TIMESTAMP '2026-12-03 10:00:00'
       FROM generate_series(1, 10005) AS g`,
    );
    const result = await db.withPlatform(exportCtx(), (tx) =>
      exportLeadRows(tx, { search: 'ExportCap', cap: 10_000 }),
    );
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(10_000);
    // Bare scalars only: no join keys ride along on export rows.
    expect(result.rows[0]).not.toHaveProperty('convertedTenant');
    expect(result.rows[0]).not.toHaveProperty('assignedTo');
    expect(JSON.stringify(result.rows[0])).not.toContain('SECRET');
  });
});

describe('grant negatives (design §3/§7 end state)', () => {
  it('platform_public: INSERT Lead/AuditLog only, every SELECT denied', async () => {
    const client = new Client({ connectionString: golden.publicUrl });
    try {
      await client.connect();
      // No RETURNING: that would need SELECT on the returned columns.
      await client.query(
        `INSERT INTO "Lead" ("id", "name", "contact", "contactType",
           "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'phone', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        ['lead-public-insert', 'Public Capture', '+8801600000000'],
      );
      await client.query(
        `INSERT INTO "AuditLog" ("id", "actorType", "actorId", "action",
           "entity", "entityId")
         VALUES ($1, 'SYSTEM', NULL, 'lead.public-capture', 'Lead', $2)`,
        ['audit-public-insert', 'lead-public-insert'],
      );
    } finally {
      await client.end().catch(() => undefined);
    }
    await expectDenied(golden.publicUrl, 'SELECT "id" FROM "Lead" LIMIT 1');
    await expectDenied(golden.publicUrl, 'SELECT "id" FROM "AuditLog" LIMIT 1');
    await expectDenied(golden.publicUrl, 'SELECT "id" FROM "PlatformUser" LIMIT 1');
    await expectDenied(golden.publicUrl, 'SELECT "id" FROM "Tenant" LIMIT 1');
    await expectDenied(
      golden.publicUrl,
      `UPDATE "Lead" SET "status" = 'CLOSED' WHERE "id" = $1`,
      ['lead-public-insert'],
    );
    await expectDenied(
      golden.publicUrl,
      'DELETE FROM "Lead" WHERE "id" = $1',
      ['lead-public-insert'],
    );
  });

  it('platform_app: AuditLog append-only, Tenant read-only', async () => {
    const client = new Client({ connectionString: golden.appUrl });
    try {
      await client.connect();
      await client.query(
        `INSERT INTO "AuditLog" ("id", "actorType", "actorId", "action",
           "entity", "entityId")
         VALUES ($1, 'PLATFORM', $2, 'lead.golden-probe', 'Lead', $3)`,
        ['audit-app-insert', OP_SUPPORT, 'lead-01-null-bangla'],
      );
      const seen = await client.query(
        'SELECT "id" FROM "AuditLog" WHERE "id" = $1',
        ['audit-app-insert'],
      );
      expect(seen.rows).toHaveLength(1);
      const tenant = await client.query(
        'SELECT "slug" FROM "Tenant" WHERE "id" = $1',
        [TENANT_1],
      );
      expect(tenant.rows[0].slug).toBe('panjabi-club');
    } finally {
      await client.end().catch(() => undefined);
    }
    await expectDenied(
      golden.appUrl,
      `UPDATE "AuditLog" SET "action" = 'tampered' WHERE "id" = $1`,
      ['audit-app-insert'],
    );
    await expectDenied(
      golden.appUrl,
      'DELETE FROM "AuditLog" WHERE "id" = $1',
      ['audit-app-insert'],
    );
    await expectDenied(
      golden.appUrl,
      `UPDATE "Tenant" SET "name" = 'tampered' WHERE "id" = $1`,
      [TENANT_1],
    );
    await expectDenied(
      golden.appUrl,
      'DELETE FROM "Tenant" WHERE "id" = $1',
      [TENANT_1],
    );
  });
});

describe('purpose/identity negatives (design §2/§3)', () => {
  it('minting rejects role/purpose and identity/purpose mismatches', () => {
    // READONLY may not mint any leads purpose.
    expect(() =>
      mintOperatorContext({ operatorId: OP_READONLY, role: 'READONLY', purpose: 'leads.read' }),
    ).toThrow();
    // Export is SUPERADMIN/BILLING only (bulk PII, design §2).
    expect(() =>
      mintOperatorContext({ operatorId: OP_SUPPORT, role: 'SUPPORT', purpose: 'leads.export' }),
    ).toThrow();
    // No operator may mint the public-capture purpose.
    expect(() =>
      mintOperatorContext({ operatorId: OP_SUPER, role: 'SUPERADMIN', purpose: 'leads.public-capture' }),
    ).toThrow();
  });

  it('withPlatform rejects fabricated / absent contexts pre-checkout', async () => {
    const fabricated = {
      __brand: 'PlatformContext',
      identity: { kind: 'public-capture', source: 'public-leads' },
      purpose: 'leads.read',
      operationClass: 'read',
    } as unknown as PlatformContext;
    await expect(
      db.withPlatform(fabricated, async () => 'must not run'),
    ).rejects.toThrow();
    await expect(
      db.withPlatform(undefined as unknown as PlatformContext, async () => 'must not run'),
    ).rejects.toThrow();
  });

  it('public-capture write without an audit descriptor fails closed', async () => {
    const ctx = mintPublicCaptureContext({ ip: '103.0.113.9' });
    await expect(
      db.withPlatform(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO "Lead" ("id", "name", "contact", "contactType",
             "createdAt", "updatedAt")
           VALUES ($1, $2, $3, 'email', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          ['lead-public-no-audit', 'No Audit', 'noaudit@example.com'],
        );
      }),
    ).rejects.toThrow();
    const rows = await ownerQuery('SELECT "id" FROM "Lead" WHERE "id" = $1', [
      'lead-public-no-audit',
    ]);
    expect(rows).toHaveLength(0);
  });
});

describe('audit atomicity (D1: in-tx, fail-closed)', () => {
  it('forced audit failure rolls the mutation back', async () => {
    // Ghost operator: valid UUID shape (mints fine), but the audit
    // row's actorId FK has no PlatformUser to point at, so the facade
    // audit INSERT fails inside the tx and the UPDATE must vanish.
    const ctx = mintOperatorContext({
      operatorId: OP_GHOST,
      role: 'SUPPORT',
      purpose: 'leads.write',
    });
    let caught: unknown;
    try {
      await db.withPlatform(
        ctx,
        async (tx) => {
          await tx.query(
            `UPDATE "Lead" SET "status" = 'CONTACTED' WHERE "id" = $1`,
            ['lead-10-audit-target'],
          );
        },
        {
          audit: {
            action: 'lead.status.update',
            entity: 'Lead',
            entityId: 'lead-10-audit-target',
            before: { status: 'NEW' },
            after: { status: 'CONTACTED' },
          },
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    // Either the raw FK violation (23503) or the facade's audit error
    // wrapping it — both prove the audit insert is what failed.
    const chain = `${(caught as Error)?.message ?? ''} ${codeOf(caught) ?? ''} ${
      codeOf((caught as { cause?: unknown })?.cause) ?? ''
    }`;
    expect(chain).toMatch(/23503|audit/i);

    const lead = await ownerQuery<{ status: string }>(
      'SELECT "status" FROM "Lead" WHERE "id" = $1',
      ['lead-10-audit-target'],
    );
    expect(lead[0].status).toBe('NEW');
    const audits = await ownerQuery(
      `SELECT "id" FROM "AuditLog"
       WHERE "entityId" = $1 AND "action" = 'lead.status.update'`,
      ['lead-10-audit-target'],
    );
    expect(audits).toHaveLength(0);
  });

  it('audited write commits mutation + audit row together', async () => {
    const ctx = mintOperatorContext({
      operatorId: OP_SUPPORT,
      role: 'SUPPORT',
      purpose: 'leads.write',
      ip: '103.0.113.10',
      userAgent: 'golden',
    });
    await db.withPlatform(
      ctx,
      async (tx) => {
        await tx.query(
          `UPDATE "Lead" SET "status" = 'CONTACTED' WHERE "id" = $1`,
          ['lead-10-audit-target'],
        );
      },
      {
        audit: {
          action: 'lead.status.update',
          entity: 'Lead',
          entityId: 'lead-10-audit-target',
          before: { status: 'NEW' },
          after: { status: 'CONTACTED' },
        },
      },
    );
    const lead = await ownerQuery<{ status: string }>(
      'SELECT "status" FROM "Lead" WHERE "id" = $1',
      ['lead-10-audit-target'],
    );
    expect(lead[0].status).toBe('CONTACTED');
    const audits = await ownerQuery(
      `SELECT "actorType", "actorId", "action", "entity", "entityId",
              "before", "after", "ip"
       FROM "AuditLog"
       WHERE "entityId" = $1 AND "action" = 'lead.status.update'`,
      ['lead-10-audit-target'],
    );
    assertZeroDiff('audit row', [{
      actorType: 'PLATFORM',
      actorId: OP_SUPPORT,
      action: 'lead.status.update',
      entity: 'Lead',
      entityId: 'lead-10-audit-target',
      before: { status: 'NEW' },
      after: { status: 'CONTACTED' },
      ip: '103.0.113.10',
    }], audits);
  });

  it('read-only tx physically cannot write', async () => {
    let caught: unknown;
    try {
      await db.withPlatform(readCtx(), async (tx) => {
        await tx.query(
          `UPDATE "Lead" SET "status" = 'CLOSED' WHERE "id" = $1`,
          ['lead-01-null-bangla'],
        );
      });
    } catch (err) {
      caught = err;
    }
    expect(codeOf(caught)).toBe('25006'); // read_only_sql_transaction
    const lead = await ownerQuery<{ status: string }>(
      'SELECT "status" FROM "Lead" WHERE "id" = $1',
      ['lead-01-null-bangla'],
    );
    expect(lead[0].status).toBe('NEW');
  });
});
