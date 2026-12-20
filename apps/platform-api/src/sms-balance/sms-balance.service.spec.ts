import { BadRequestException, NotFoundException } from "@nestjs/common";
import { SmsBalanceService } from "./sms-balance.service";
import { creditTopUpRow } from "./sms-balance.money.drizzle";
import { DEFAULT_SAAS_SMS, type SaasSmsSettings } from "./sms-balance.utils";
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

/**
 * In-memory fake Prisma client with real state, so the tests prove the
 * invariants (FEFO order, idempotency, cache == Σ lots, status-guard
 * claims) instead of asserting mock calls. The fake honours `select`
 * projections — the money-visibility test depends on that: a top-up
 * row returned without projection would leak amountBDT spuriously.
 */

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  ownerEmail: string;
  currentPeriodEnd: Date | null;
}

interface AccountRow {
  tenantId: string;
  balanceCached: number;
  freeGrantClaimed: boolean;
  lowBalanceNotifiedAt: Date | null;
}

interface LotRow {
  id: string;
  tenantId: string;
  source: string;
  smsTotal: number;
  smsRemaining: number;
  expiresAt: Date | null;
  createdAt: Date;
  topUpId?: string | null;
}

interface LedgerRow {
  id: string;
  tenantId: string;
  lotId: string | null;
  kind: string;
  delta: number;
  balanceAfter: number;
  reference: string | null;
  note: string | null;
  createdAt: Date;
}

interface TopUpRow {
  id: string;
  tenantId: string;
  invoiceId: string;
  amountBDT: number;
  smsGranted: number;
  rateSnapshot: Record<string, unknown>;
  status: string;
  createdAt: Date;
  paidAt: Date | null;
}

interface FakeDb {
  tenants: Map<string, TenantRow>;
  invoices: Map<string, { id: string; number: string; status: string }>;
  accounts: Map<string, AccountRow>;
  lots: LotRow[];
  ledger: LedgerRow[];
  topUps: TopUpRow[];
  creditNotes: Array<any>;
  reminders: Array<{ tenantId: string; kind: string; referenceId: string }>;
  settingRows: Map<string, unknown>;
  usageDaily: Array<{
    tenantId: string;
    date: string;
    metric: string;
    value: number;
  }>;
  /** When true, the next SEND findFirst misses (simulates the race window for the P2002 path). */
  blindFindFirstOnce: boolean;
  seq: number;
}

function project<T extends object>(
  row: T,
  select?: Record<string, boolean>,
): any {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (select[key]) out[key] = (row as Record<string, unknown>)[key];
  }
  return out;
}

function applyUpdate(
  row: Record<string, any>,
  data: Record<string, any>,
): void {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "decrement" in value) {
      row[key] = (row[key] ?? 0) - (value as { decrement: number }).decrement;
    } else if (value && typeof value === "object" && "increment" in value) {
      row[key] = (row[key] ?? 0) + (value as { increment: number }).increment;
    } else {
      row[key] = value;
    }
  }
}

function lotMatches(lot: LotRow, where: any): boolean {
  if (!where) return true;
  if (where.tenantId !== undefined && lot.tenantId !== where.tenantId)
    return false;
  if (
    where.smsRemaining?.gt !== undefined &&
    !(lot.smsRemaining > where.smsRemaining.gt)
  )
    return false;
  if (where.expiresAt?.lte !== undefined) {
    if (lot.expiresAt === null || !(lot.expiresAt <= where.expiresAt.lte))
      return false;
  }
  if (where.expiresAt?.gt !== undefined) {
    if (lot.expiresAt === null || !(lot.expiresAt > where.expiresAt.gt))
      return false;
  }
  if (where.OR) {
    const ok = where.OR.some((cond: any) => {
      if (cond.expiresAt === null) return lot.expiresAt === null;
      if (cond.expiresAt?.gt !== undefined) {
        return lot.expiresAt !== null && lot.expiresAt > cond.expiresAt.gt;
      }
      return false;
    });
    if (!ok) return false;
  }
  return true;
}

function buildPrisma(db: FakeDb): any {
  const nextId = (prefix: string) => `${prefix}-${++db.seq}`;
  const now = () => new Date(Date.now() + db.seq); // strictly increasing createdAt

  const prisma: any = {
    // Callback form snapshots + restores state on error — real Prisma
    // rolls the whole transaction back (the P2002 backstop test depends
    // on the lot decrements being undone when the ledger write fails).
    $transaction: async (arg: any) => {
      if (typeof arg !== "function") return Promise.all(arg);
      const snapshot = {
        accounts: new Map(
          [...db.accounts].map(([k, v]) => [k, { ...v }] as const),
        ),
        lots: db.lots.map((l) => ({ ...l })),
        ledger: db.ledger.map((r) => ({ ...r })),
        topUps: db.topUps.map((t) => ({ ...t })),
        reminders: db.reminders.map((r) => ({ ...r })),
        usageDaily: db.usageDaily.map((u) => ({ ...u })),
        seq: db.seq,
      };
      try {
        return await arg(prisma);
      } catch (error) {
        db.accounts = snapshot.accounts;
        db.lots.length = 0;
        db.lots.push(...snapshot.lots);
        db.ledger.length = 0;
        db.ledger.push(...snapshot.ledger);
        db.topUps.length = 0;
        db.topUps.push(...snapshot.topUps);
        db.reminders.length = 0;
        db.reminders.push(...snapshot.reminders);
        db.usageDaily.length = 0;
        db.usageDaily.push(...snapshot.usageDaily);
        db.seq = snapshot.seq;
        throw error;
      }
    },

    // SELECT ... FOR UPDATE FEFO lock query (drainLots).
    $queryRaw: async (_strings: TemplateStringsArray, ...values: any[]) => {
      const tenantId = values[0];
      const at = new Date();
      return db.lots
        .filter(
          (lot) =>
            lot.tenantId === tenantId &&
            lot.smsRemaining > 0 &&
            (lot.expiresAt === null || lot.expiresAt > at),
        )
        .sort((a, b) => {
          if (a.expiresAt === null && b.expiresAt === null) {
            return a.createdAt.getTime() - b.createdAt.getTime();
          }
          if (a.expiresAt === null) return 1;
          if (b.expiresAt === null) return -1;
          const byExpiry = a.expiresAt.getTime() - b.expiresAt.getTime();
          return byExpiry !== 0
            ? byExpiry
            : a.createdAt.getTime() - b.createdAt.getTime();
        })
        .map((lot) => ({ id: lot.id, smsRemaining: lot.smsRemaining }));
    },

    tenant: {
      findUnique: async ({ where, select }: any) => {
        const row = db.tenants.get(where.id) ?? null;
        return row ? project(row, select) : null;
      },
      findFirst: async ({ where, select }: any = {}) => {
        const row = where?.id ? db.tenants.get(where.id) ?? null : [...db.tenants.values()][0] ?? null;
        return row ? project(row, select) : null;
      },
      findMany: async ({ where, select }: any = {}) =>
        [...db.tenants.values()]
          .filter((r) => where?.id === undefined || r.id === where.id)
          .map((r) => project(r, select)),
    },

    invoice: {
      findUnique: async ({ where }: any) => {
        const row = db.invoices.get(where.id);
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: any = {}) => {
        const rows = [...db.invoices.values()].filter(
          (r: any) =>
            (where?.id === undefined || r.id === where.id) &&
            (where?.tenantId === undefined || r.tenantId === where.tenantId),
        );
        return rows[0] ? { ...rows[0] } : null;
      },
      findMany: async ({ where }: any = {}) =>
        [...db.invoices.values()]
          .filter(
            (r: any) =>
              (where?.id === undefined || r.id === where.id) &&
              (where?.tenantId === undefined || r.tenantId === where.tenantId),
          )
          .map((r) => ({ ...r })),
      count: async () => db.invoices.size,
      create: async ({ data }: any) => {
        const row = { id: data.id ?? nextId("inv"), ...data };
        db.invoices.set(row.id, row as any);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = db.invoices.get(where.id);
        if (row) applyUpdate(row as any, data);
        return row ?? { id: where.id };
      },
      updateMany: async ({ where, data }: any) => {
        const row = db.invoices.get(where.id);
        if (!row) return { count: 0 };
        applyUpdate(row as any, data);
        return { count: 1 };
      },
    },
    creditNote: {
      findMany: async ({ where }: any = {}) =>
        db.creditNotes.filter(
          (n) =>
            (where?.tenantId === undefined || n.tenantId === where.tenantId) &&
            (where?.appliedInvoiceId === undefined ||
              n.appliedInvoiceId === where.appliedInvoiceId),
        ).map((n) => ({ ...n })),
      create: async ({ data }: any) => {
        const row = { id: data.id ?? nextId("note"), createdAt: now(), ...data };
        db.creditNotes.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = db.creditNotes.find((n) => n.id === where.id);
        if (row) applyUpdate(row, data);
        return row ? { ...row } : { id: where.id };
      },
      updateMany: async ({ where, data }: any) => {
        const row = db.creditNotes.find(
          (n) =>
            n.id === where.id &&
            (where.appliedInvoiceId === undefined ||
              n.appliedInvoiceId === where.appliedInvoiceId),
        );
        if (!row) return { count: 0 };
        applyUpdate(row, data);
        return { count: 1 };
      },
    },
    payment: { findMany: async () => [] },
    invoiceLine: { create: async ({ data }: any) => ({ id: nextId("line"), ...data }) },
    auditLog: { create: async ({ data }: any) => ({ id: nextId("audit"), ...data }) },

    platformSetting: {
      findUnique: async ({ where }: any) =>
        db.settingRows.has(where.key)
          ? { key: where.key, value: db.settingRows.get(where.key) }
          : null,
    },

    tenantSmsAccount: {
      upsert: async ({ where, create }: any) => {
        let row = db.accounts.get(where.tenantId);
        if (!row) {
          row = {
            tenantId: where.tenantId,
            balanceCached: 0,
            freeGrantClaimed: false,
            lowBalanceNotifiedAt: null,
            ...create,
          };
          db.accounts.set(where.tenantId, row);
        }
        return { ...row };
      },
      findUnique: async ({ where, select }: any) => {
        const row = db.accounts.get(where.tenantId) ?? null;
        return row ? project(row, select) : null;
      },
      findMany: async ({ where, orderBy, take, include }: any = {}) => {
        let rows = [...db.accounts.values()];
        if (where?.balanceCached?.lte !== undefined) {
          rows = rows.filter((r) => r.balanceCached <= where.balanceCached.lte);
        }
        const order = Array.isArray(orderBy)
          ? orderBy
          : orderBy
            ? [orderBy]
            : [];
        if (order.some((o: any) => o?.balanceCached === "asc")) {
          rows.sort(
            (a, b) =>
              a.balanceCached - b.balanceCached ||
              a.tenantId.localeCompare(b.tenantId),
          );
        } else if (orderBy?.tenantId === "asc") {
          rows.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
        }
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((row) => {
          const out = { ...row } as any;
          if (include?.tenant) {
            const tenant = db.tenants.get(row.tenantId);
            out.tenant = tenant ? project(tenant, include.tenant.select) : null;
          }
          return out;
        });
      },
      update: async ({ where, data }: any) => {
        const row = db.accounts.get(where.tenantId);
        if (!row) throw new Error("account not found");
        applyUpdate(row as any, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const row = db.accounts.get(where.tenantId);
        if (!row) return { count: 0 };
        if (
          where.freeGrantClaimed !== undefined &&
          row.freeGrantClaimed !== where.freeGrantClaimed
        ) {
          return { count: 0 };
        }
        if (
          where.lowBalanceNotifiedAt !== undefined &&
          row.lowBalanceNotifiedAt !== where.lowBalanceNotifiedAt
        ) {
          return { count: 0 };
        }
        applyUpdate(row as any, data);
        return { count: 1 };
      },
    },

    smsBalanceLot: {
      aggregate: async ({ where }: any) => ({
        _sum: {
          smsRemaining: db.lots
            .filter((lot) => lotMatches(lot, where))
            .reduce((sum, lot) => sum + lot.smsRemaining, 0),
        },
      }),
      findMany: async ({
        where,
        orderBy,
        take,
        skip,
        select,
        include,
      }: any = {}) => {
        let rows = db.lots.filter((lot) => lotMatches(lot, where));
        const order = Array.isArray(orderBy)
          ? orderBy
          : orderBy
            ? [orderBy]
            : [];
        for (const clause of order.reverse()) {
          if (clause.expiresAt === "asc") {
            rows.sort((a, b) => {
              // Prisma ASC sorts NULL first.
              if (a.expiresAt === null && b.expiresAt === null) return 0;
              if (a.expiresAt === null) return -1;
              if (b.expiresAt === null) return 1;
              return a.expiresAt.getTime() - b.expiresAt.getTime();
            });
          }
          if (clause.createdAt === "asc") {
            rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
          }
        }
        if (skip) rows = rows.slice(skip);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((lot) => {
          const out = project(lot, select);
          if (include?.tenant) {
            const tenant = db.tenants.get(lot.tenantId);
            out.tenant = tenant ? project(tenant, include.tenant.select) : null;
          }
          return out;
        });
      },
      findUnique: async ({ where, select }: any) => {
        const row = db.lots.find((lot) => lot.id === where.id) ?? null;
        return row ? project(row, select) : null;
      },
      create: async ({ data }: any) => {
        const row: LotRow = {
          id: nextId("lot"),
          tenantId: data.tenantId,
          source: data.source,
          smsTotal: data.smsTotal,
          smsRemaining: data.smsRemaining,
          expiresAt: data.expiresAt ?? null,
          createdAt: now(),
          topUpId: data.topUpId ?? null,
        };
        db.lots.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = db.lots.find((lot) => lot.id === where.id);
        if (!row) throw new Error("lot not found");
        applyUpdate(row as any, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const row = db.lots.find((lot) => lot.id === where.id);
        if (!row) return { count: 0 };
        if (
          where.smsRemaining !== undefined &&
          row.smsRemaining !== where.smsRemaining
        ) {
          return { count: 0 };
        }
        applyUpdate(row as any, data);
        return { count: 1 };
      },
    },

    smsBalanceLedger: {
      findFirst: async ({ where }: any) => {
        if (db.blindFindFirstOnce) {
          db.blindFindFirstOnce = false;
          return null;
        }
        return (
          db.ledger.find(
            (row) =>
              row.tenantId === where.tenantId &&
              row.kind === where.kind &&
              row.reference === where.reference,
          ) ?? null
        );
      },
      findMany: async ({ where, orderBy, skip, take, select }: any = {}) => {
        let rows = db.ledger.filter((row) => row.tenantId === where?.tenantId);
        const order = Array.isArray(orderBy)
          ? orderBy
          : orderBy
            ? [orderBy]
            : [];
        if (order.some((o: any) => o?.createdAt === "desc")) {
          rows = [...rows].sort(
            (a, b) =>
              b.createdAt.getTime() - a.createdAt.getTime() ||
              b.id.localeCompare(a.id),
          );
        }
        if (skip) rows = rows.slice(skip);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((row) => project(row, select));
      },
      count: async ({ where }: any) =>
        db.ledger.filter((row) => row.tenantId === where?.tenantId).length,
      create: async ({ data }: any) => {
        // The partial unique index (tenantId, reference) WHERE kind='SEND'.
        if (data.kind === "SEND" && data.reference) {
          const dup = db.ledger.find(
            (row) =>
              row.tenantId === data.tenantId &&
              row.kind === "SEND" &&
              row.reference === data.reference,
          );
          if (dup) {
            const error: any = new Error("Unique constraint failed");
            error.code = "P2002";
            throw error;
          }
        }
        const row: LedgerRow = {
          id: nextId("ledger"),
          tenantId: data.tenantId,
          lotId: data.lotId ?? null,
          kind: data.kind,
          delta: data.delta,
          balanceAfter: data.balanceAfter,
          reference: data.reference ?? null,
          note: data.note ?? null,
          createdAt: now(),
        };
        db.ledger.push(row);
        return { ...row };
      },
    },

    smsTopUp: {
      create: async ({ data }: any) => {
        const row: TopUpRow = {
          id: nextId("topup"),
          tenantId: data.tenantId,
          invoiceId: data.invoiceId,
          amountBDT: data.amountBDT,
          smsGranted: data.smsGranted,
          rateSnapshot: data.rateSnapshot,
          status: "PENDING",
          createdAt: now(),
          paidAt: null,
        };
        db.topUps.push(row);
        return { ...row };
      },
      findUnique: async ({ where }: any) => {
        const row = where.invoiceId
          ? db.topUps.find((t) => t.invoiceId === where.invoiceId)
          : db.topUps.find((t) => t.id === where.id);
        return row ? { ...row } : null;
      },
      findMany: async ({
        where,
        orderBy,
        skip,
        take,
        select,
        include,
      }: any = {}) => {
        let rows = db.topUps.filter((t) => {
          if (where?.tenantId !== undefined && t.tenantId !== where.tenantId)
            return false;
          if (where?.status !== undefined && t.status !== where.status)
            return false;
          return true;
        });
        const order = Array.isArray(orderBy)
          ? orderBy
          : orderBy
            ? [orderBy]
            : [];
        if (order.some((o: any) => o?.createdAt === "desc")) {
          rows = [...rows].sort(
            (a, b) =>
              b.createdAt.getTime() - a.createdAt.getTime() ||
              b.id.localeCompare(a.id),
          );
        }
        if (skip) rows = rows.slice(skip);
        if (take !== undefined) rows = rows.slice(0, take);
        return rows.map((t) => {
          const out = project(t, select);
          if (include?.invoice) {
            const inv = db.invoices.get(t.invoiceId);
            out.invoice = inv ? project(inv, include.invoice.select) : null;
          }
          return out;
        });
      },
      count: async ({ where }: any = {}) =>
        db.topUps.filter((t) => {
          if (where?.tenantId !== undefined && t.tenantId !== where.tenantId)
            return false;
          if (where?.status !== undefined && t.status !== where.status)
            return false;
          return true;
        }).length,
      updateMany: async ({ where, data }: any) => {
        const row = db.topUps.find((t) => t.id === where.id);
        if (!row) return { count: 0 };
        if (where.status !== undefined && row.status !== where.status) {
          return { count: 0 };
        }
        applyUpdate(row as any, data);
        return { count: 1 };
      },
      aggregate: async ({ where }: any) => {
        const rows = db.topUps.filter(
          (t) => where?.status === undefined || t.status === where.status,
        );
        return {
          _count: { id: rows.length },
          _sum: {
            smsGranted: rows.reduce((s, t) => s + t.smsGranted, 0),
            amountBDT: rows.reduce((s, t) => s + t.amountBDT, 0),
          },
        };
      },
    },

    invoiceReminder: {
      findUnique: async ({ where }: any) => {
        const key = where.tenantId_kind_referenceId ?? where;
        return (
          db.reminders.find(
            (r) =>
              r.tenantId === key.tenantId &&
              r.kind === key.kind &&
              r.referenceId === key.referenceId,
          ) ?? null
        );
      },
      create: async ({ data }: any) => {
        const dup = db.reminders.find(
          (r) =>
            r.tenantId === data.tenantId &&
            r.kind === data.kind &&
            r.referenceId === data.referenceId,
        );
        if (dup) {
          const error: any = new Error("Unique constraint failed");
          error.code = "P2002";
          throw error;
        }
        db.reminders.push({ ...data });
        return { ...data };
      },
    },

    usageDaily: {
      upsert: async ({ where, create, update }: any) => {
        const key = where.tenantId_date_metric ?? where;
        const existing = db.usageDaily.find(
          (u) =>
            u.tenantId === key.tenantId &&
            u.date === key.date &&
            u.metric === key.metric,
        );
        if (existing) {
          applyUpdate(existing as any, update);
          return { ...existing };
        }
        const row = { ...create };
        db.usageDaily.push(row);
        return { ...row };
      },
    },
  };
  return prisma;
}

function freshDb(): FakeDb {
  return {
    tenants: new Map(),
    invoices: new Map(),
    accounts: new Map(),
    lots: [],
    ledger: [],
    topUps: [],
    creditNotes: [],
    reminders: [],
    settingRows: new Map([["saas_sms", {}]]),
    usageDaily: [],
    blindFindFirstOnce: false,
    seq: 0,
  };
}

/** Recursively collect every key in a value (for the money-visibility test). */
function collectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((v) => collectKeys(v, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.add(k);
      collectKeys(v, out);
    }
  }
  return out;
}

const TENANT_ID = "tenant-1";
const OTHER_TENANT_ID = "tenant-2";

function buildService(settingsOverrides: Partial<SaasSmsSettings> = {}) {
  const db = freshDb();
  const prisma = buildPrisma(db);
  const settingsValue: SaasSmsSettings = {
    ...DEFAULT_SAAS_SMS,
    ...settingsOverrides,
    expiry: {
      ...DEFAULT_SAAS_SMS.expiry,
      ...(settingsOverrides.expiry ?? {}),
    },
  };
  const settings = { getSaasSms: jest.fn(() => settingsValue) };
  const mail = {
    sendSmsLowBalance: jest.fn(async () => undefined),
  };
  const gateway = {
    getEffectiveConfig: jest.fn(() => ({
      provider: "mimsms",
      hasApiKey: true,
      hasUsername: true,
      senderId: "8809611111111",
      endpoint: null,
      configured: true,
    })),
    send: jest.fn(async () => ({ messageId: "mid-1", segments: 1 })),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const invoices = { createInvoice: jest.fn() };
  const service = withActor(new SmsBalanceService(settings as any, mail as any, audit as any, invoices as any, gateway as any, attachSqlFake(prisma, audit) as any));
  const addTenant = (over: Partial<TenantRow> = {}) => {
    const tenant: TenantRow = {
      id: TENANT_ID,
      name: "Test Store",
      slug: "test-store",
      status: "TRIAL",
      ownerEmail: "owner@example.com",
      currentPeriodEnd: null,
      ...over,
    };
    db.tenants.set(tenant.id, tenant);
    return tenant;
  };
  const addLot = (over: Partial<LotRow> = {}) => {
    const lot: LotRow = {
      id: `lot-${++db.seq}`,
      tenantId: TENANT_ID,
      source: "FREE_GRANT",
      smsTotal: 10,
      smsRemaining: 10,
      expiresAt: null,
      createdAt: new Date(Date.now() + db.seq),
      topUpId: null,
      ...over,
    };
    db.lots.push(lot);
    return lot;
  };
  return {
    db,
    prisma,
    service,
    settings,
    settingsValue,
    mail,
    gateway,
    audit,
    invoices,
    addTenant,
    addLot,
    creditTopUp: async (invoice: any) =>
      creditTopUpRow(prisma.__sqlTx, invoice, settingsValue),
  };
}

const DAY_MS = 86_400_000;

describe("SmsBalanceService — free grant", () => {
  it("grants the free allowance exactly once", async () => {
    const { service, db, addTenant } = buildService();
    addTenant();
    const first = await service.grantFreeAllowance(TENANT_ID);
    expect(first).toEqual({ granted: true, SMS: 10 });
    const second = await service.grantFreeAllowance(TENANT_ID);
    expect(second).toEqual({ granted: false, SMS: 0 });
    expect(db.lots).toHaveLength(1);
    expect(db.lots[0]).toMatchObject({
      source: "FREE_GRANT",
      smsTotal: 10,
      smsRemaining: 10,
      expiresAt: null,
    });
    expect(db.accounts.get(TENANT_ID)).toMatchObject({
      balanceCached: 10,
      freeGrantClaimed: true,
    });
    expect(db.ledger).toHaveLength(1);
    expect(db.ledger[0]).toMatchObject({
      kind: "GRANT",
      delta: 10,
      balanceAfter: 10,
      reference: "free-grant",
    });
  });

  it("consumes the claim without a lot when the allowance is 0", async () => {
    const { service, db, addTenant } = buildService({ freeAllowance: 0 });
    addTenant();
    const result = await service.grantFreeAllowance(TENANT_ID);
    expect(result).toEqual({ granted: true, SMS: 0 });
    expect(db.lots).toHaveLength(0);
    expect(db.accounts.get(TENANT_ID)?.freeGrantClaimed).toBe(true);
  });

  it("computes the lot expiry from the grant moment (FIXED_DAYS)", async () => {
    const { service, db, addTenant } = buildService({
      expiry: { mode: "FIXED_DAYS", days: 30, warnDays: 7 },
    });
    addTenant();
    const before = Date.now();
    await service.grantFreeAllowance(TENANT_ID);
    const expiresAt = db.lots[0].expiresAt?.getTime() ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY_MS);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 30 * DAY_MS);
  });
});

describe("SmsBalanceService — consume", () => {
  function seedLots(ctx: ReturnType<typeof buildService>) {
    const { addLot, db } = ctx;
    const soon = addLot({
      id: "lot-soon",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 5 * DAY_MS),
    });
    const later = addLot({
      id: "lot-later",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 30 * DAY_MS),
    });
    const never = addLot({
      id: "lot-never",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: null,
    });
    db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 15,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    return { soon, later, never };
  }

  it("drains FEFO: earliest-expiring first, never-expiring last", async () => {
    const ctx = buildService();
    ctx.addTenant();
    const { soon, later, never } = seedLots(ctx);
    const result = await ctx.service.consume(TENANT_ID, 7, "job-1");
    expect(result).toEqual({ allowed: true, remaining: 8 });
    expect(ctx.db.lots.find((l) => l.id === soon.id)?.smsRemaining).toBe(0);
    expect(ctx.db.lots.find((l) => l.id === later.id)?.smsRemaining).toBe(3);
    expect(ctx.db.lots.find((l) => l.id === never.id)?.smsRemaining).toBe(5);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(8);
    // Two ledger rows (one per lot touched), the reference on the first only.
    const sends = ctx.db.ledger.filter((r) => r.kind === "SEND");
    expect(sends).toHaveLength(2);
    expect(sends[0]).toMatchObject({ delta: -5, reference: "job-1" });
    expect(sends[1]).toMatchObject({ delta: -2, reference: null });
    expect(sends.map((r) => r.balanceAfter)).toEqual([10, 8]);
  });

  it("is all-or-nothing when the balance is short", async () => {
    const ctx = buildService();
    ctx.addTenant();
    seedLots(ctx);
    const result = await ctx.service.consume(TENANT_ID, 16, "job-1");
    expect(result).toEqual({ allowed: false, remaining: 15 });
    expect(ctx.db.lots.every((l) => l.smsRemaining === 5)).toBe(true);
    expect(ctx.db.ledger).toHaveLength(0);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(15);
  });

  it("never spends expired lots", async () => {
    const ctx = buildService();
    ctx.addTenant();
    ctx.addLot({
      smsTotal: 10,
      smsRemaining: 10,
      expiresAt: new Date(Date.now() - DAY_MS),
    });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 10,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    const result = await ctx.service.consume(TENANT_ID, 1, "job-1");
    expect(result).toEqual({ allowed: false, remaining: 0 });
  });

  it("is idempotent on the reference: a retry never double-charges", async () => {
    const ctx = buildService();
    ctx.addTenant();
    seedLots(ctx);
    const first = await ctx.service.consume(TENANT_ID, 3, "job-9");
    expect(first).toEqual({ allowed: true, remaining: 12 });
    const retry = await ctx.service.consume(TENANT_ID, 3, "job-9");
    expect(retry).toEqual({ allowed: true, remaining: 12, duplicate: true });
    expect(ctx.db.lots.reduce((s, l) => s + l.smsRemaining, 0)).toBe(12);
    expect(ctx.db.ledger.filter((r) => r.kind === "SEND")).toHaveLength(1);
  });

  it("resolves a concurrent retry via the P2002 backstop", async () => {
    const ctx = buildService();
    ctx.addTenant();
    seedLots(ctx);
    await ctx.service.consume(TENANT_ID, 3, "job-race");
    // Simulate the race: the idempotency check misses, the ledger
    // create hits the partial unique index instead.
    ctx.db.blindFindFirstOnce = true;
    const retry = await ctx.service.consume(TENANT_ID, 3, "job-race");
    expect(retry).toEqual({ allowed: true, remaining: 12, duplicate: true });
    expect(ctx.db.lots.reduce((s, l) => s + l.smsRemaining, 0)).toBe(12);
  });

  it("rejects a non-positive count", async () => {
    const ctx = buildService();
    ctx.addTenant();
    await expect(ctx.service.consume(TENANT_ID, 0, "job-1")).rejects.toThrow(
      BadRequestException,
    );
  });

  it("warns once per low-balance crossing, then again after recovery", async () => {
    const ctx = buildService({ lowBalanceThreshold: 10 });
    ctx.addTenant();
    seedLots(ctx);
    // 15 → 9 crosses the threshold: one warning.
    await ctx.service.consume(TENANT_ID, 6, "job-1");
    expect(ctx.mail.sendSmsLowBalance).toHaveBeenCalledTimes(1);
    expect(ctx.mail.sendSmsLowBalance).toHaveBeenCalledWith(
      expect.objectContaining({ remaining: 9, threshold: 10 }),
    );
    // Still below: no second warning.
    await ctx.service.consume(TENANT_ID, 1, "job-2");
    expect(ctx.mail.sendSmsLowBalance).toHaveBeenCalledTimes(1);
    // Recover above the threshold (operator adjustment clears the flag),
    // then cross again: a second warning.
    await ctx.service.adjustBalance(TENANT_ID, 5, "test recovery", "op-1");
    expect(ctx.db.accounts.get(TENANT_ID)?.lowBalanceNotifiedAt).toBeNull();
    await ctx.service.consume(TENANT_ID, 4, "job-3");
    expect(ctx.mail.sendSmsLowBalance).toHaveBeenCalledTimes(2);
  });

  it("does not warn when the balance starts below the threshold", async () => {
    const ctx = buildService({ lowBalanceThreshold: 10 });
    ctx.addTenant();
    ctx.addLot({ smsTotal: 5, smsRemaining: 5 });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 5,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    await ctx.service.consume(TENANT_ID, 1, "job-1");
    expect(ctx.mail.sendSmsLowBalance).not.toHaveBeenCalled();
  });
});

describe("SmsBalanceService — top-up", () => {
  const RATE = { unit: "PER_SMS" as const, pricePerUnit: 0.5 };

  function mockInvoice(ctx: ReturnType<typeof buildService>, status = "OPEN") {
    const invoice = {
      id: "inv-1",
      number: "INV-001",
      status,
      total: 500,
    };
    ctx.invoices.createInvoice.mockResolvedValue(invoice);
    ctx.db.invoices.set(invoice.id, {
      id: invoice.id,
      number: invoice.number,
      status: invoice.status,
    });
    return invoice;
  }

  it("creates a PENDING top-up with the rate snapshotted + a TOPUP invoice", async () => {
    const ctx = buildService(RATE);
    ctx.addTenant();
    mockInvoice(ctx);
    const result = await ctx.service.createTopUp(TENANT_ID, 500, "op-1");
    expect(result.smsGranted).toBe(1000);
    expect(result.invoiceId).toEqual(expect.any(String));
    expect(result.invoiceNumber).toMatch(/^INV-/);
    expect(ctx.invoices.createInvoice).not.toHaveBeenCalled();
    expect(
      (ctx.prisma as any).__sqlCalls.some(
        (c: any) => c.sql.includes('"Invoice"') && (c.sql.includes("TOPUP") || c.params.includes("TOPUP")),
      ),
    ).toBe(true);
    expect(ctx.db.topUps).toHaveLength(1);
    expect(ctx.db.topUps[0]).toMatchObject({
      status: "PENDING",
      amountBDT: 500,
      smsGranted: 1000,
      rateSnapshot: { unit: "PER_SMS", pricePerUnit: 0.5 },
    });
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sms.topup.create" }),
    );
  });

  it("rejects a top-up when the rate is not configured", async () => {
    const ctx = buildService();
    ctx.addTenant();
    await expect(ctx.service.createTopUp(TENANT_ID, 500)).rejects.toThrow(
      BadRequestException,
    );
    expect(ctx.invoices.createInvoice).not.toHaveBeenCalled();
  });

  it("rejects an amount below the price of 1 sms", async () => {
    const ctx = buildService(RATE);
    ctx.addTenant();
    await expect(ctx.service.createTopUp(TENANT_ID, 0.49)).rejects.toThrow(
      /Minimum top-up/,
    );
  });

  it("rejects a top-up for a deleted tenant", async () => {
    const ctx = buildService(RATE);
    ctx.addTenant({ status: "DELETED" });
    await expect(ctx.service.createTopUp(TENANT_ID, 500)).rejects.toThrow(
      BadRequestException,
    );
  });

  it("credits immediately when open credit settles the invoice at creation", async () => {
    const ctx = buildService(RATE);
    ctx.addTenant();
    mockInvoice(ctx, "PAID");
    ctx.db.creditNotes.push({
      id: "note-open",
      tenantId: TENANT_ID,
      amount: 500,
      currency: "BDT",
      reason: "open credit",
      appliedInvoiceId: null,
      createdAt: new Date(),
    });
    const result = await ctx.service.createTopUp(TENANT_ID, 500, "op-1");
    expect(result.smsGranted).toBe(1000);
    expect(ctx.db.topUps[0].status).toBe("PAID");
    expect(ctx.db.lots).toHaveLength(1);
    expect(ctx.db.lots[0]).toMatchObject({
      source: "TOPUP",
      smsRemaining: 1000,
    });
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(1000);
  });
});

describe("SmsBalanceService — creditTopUp (approveProof hook)", () => {
  const RATE = { unit: "PER_SMS" as const, pricePerUnit: 0.5 };

  async function pendingTopUp(
    ctx: ReturnType<typeof buildService>,
    smsGranted = 1000,
  ) {
    ctx.addTenant();
    ctx.db.invoices.set("inv-1", {
      id: "inv-1",
      number: "INV-001",
      status: "PAID",
    });
    const topUp = await ctx.prisma.smsTopUp.create({
      data: {
        tenantId: TENANT_ID,
        invoiceId: "inv-1",
        amountBDT: 500,
        smsGranted,
        rateSnapshot: { unit: "PER_SMS", pricePerUnit: 0.5 },
      },
    });
    return topUp;
  }

  it("credits the lot + ledger + cache and marks the top-up PAID", async () => {
    const ctx = buildService(RATE);
    const topUp = await pendingTopUp(ctx);
    const result = await ctx.creditTopUp({
      id: "inv-1",
      status: "PAID",
      number: "INV-001",
    });
    expect(result).toEqual({ topUpId: topUp.id, smsGranted: 1000 });
    expect(ctx.db.topUps[0]).toMatchObject({ status: "PAID" });
    expect(ctx.db.topUps[0].paidAt).not.toBeNull();
    expect(ctx.db.lots).toHaveLength(1);
    expect(ctx.db.lots[0]).toMatchObject({
      source: "TOPUP",
      smsTotal: 1000,
      smsRemaining: 1000,
      topUpId: topUp.id,
    });
    expect(ctx.db.ledger).toHaveLength(1);
    expect(ctx.db.ledger[0]).toMatchObject({
      kind: "GRANT",
      delta: 1000,
      balanceAfter: 1000,
      reference: "INV-001",
    });
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(1000);
  });

  it("is a no-op for a non-PAID invoice (partial payment credits nothing)", async () => {
    const ctx = buildService(RATE);
    await pendingTopUp(ctx);
    const result = await ctx.creditTopUp({
      id: "inv-1",
      status: "PARTIALLY_PAID",
    });
    expect(result).toBeNull();
    expect(ctx.db.lots).toHaveLength(0);
    expect(ctx.db.topUps[0].status).toBe("PENDING");
  });

  it("is a no-op for an invoice with no top-up", async () => {
    const ctx = buildService(RATE);
    ctx.addTenant();
    const result = await ctx.creditTopUp({
      id: "inv-other",
      status: "PAID",
    });
    expect(result).toBeNull();
  });

  it("cannot double-credit: the second call is a no-op", async () => {
    const ctx = buildService(RATE);
    await pendingTopUp(ctx);
    await ctx.creditTopUp({ id: "inv-1", status: "PAID" });
    const second = await ctx.creditTopUp({
      id: "inv-1",
      status: "PAID",
    });
    expect(second).toBeNull();
    expect(ctx.db.lots).toHaveLength(1);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(1000);
  });

  it("grants exactly the snapshotted count — an overpayment adds nothing", async () => {
    const ctx = buildService(RATE);
    // The invoice was overpaid (the excess is BDT credit, handled by
    // approveProof's CreditNote path); the lot is the snapshot only.
    await pendingTopUp(ctx, 1000);
    await ctx.creditTopUp({
      id: "inv-1",
      status: "PAID",
    });
    expect(ctx.db.lots[0].smsRemaining).toBe(1000);
  });

  it("computes expiry at credit time, not creation time", async () => {
    const ctx = buildService({
      ...RATE,
      expiry: { mode: "FIXED_DAYS", days: 30, warnDays: 7 },
    });
    await pendingTopUp(ctx);
    const before = Date.now();
    await ctx.creditTopUp({
      id: "inv-1",
      status: "PAID",
    });
    const expiresAt = ctx.db.lots[0].expiresAt?.getTime() ?? 0;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 30 * DAY_MS);
  });
});

describe("SmsBalanceService — operator adjustment", () => {
  it("adds a never-expiring lot for a positive delta", async () => {
    const ctx = buildService();
    ctx.addTenant();
    const result = await ctx.service.adjustBalance(
      TENANT_ID,
      25,
      "goodwill credit",
      "op-1",
    );
    expect(result).toMatchObject({ balance: 25, delta: 25 });
    expect(result.lotId).not.toBeNull();
    expect(ctx.db.lots[0]).toMatchObject({
      source: "ADJUSTMENT",
      smsRemaining: 25,
      expiresAt: null,
    });
    expect(ctx.db.ledger[0]).toMatchObject({
      kind: "ADJUSTMENT",
      delta: 25,
      balanceAfter: 25,
      note: "goodwill credit",
    });
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sms.balance.adjust" }),
    );
  });

  it("drains FEFO for a negative delta and cannot go below zero", async () => {
    const ctx = buildService();
    ctx.addTenant();
    ctx.addLot({ smsTotal: 5, smsRemaining: 5 });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 5,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    await expect(
      ctx.service.adjustBalance(TENANT_ID, -6, "too much", "op-1"),
    ).rejects.toThrow(/exceeds the spendable balance/);
    const result = await ctx.service.adjustBalance(
      TENANT_ID,
      -5,
      "correction",
      "op-1",
    );
    expect(result).toEqual({ balance: 0, delta: -5, lotId: null });
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(0);
  });

  it("requires a non-zero delta and a reason", async () => {
    const ctx = buildService();
    ctx.addTenant();
    await expect(
      ctx.service.adjustBalance(TENANT_ID, 0, "x", "op-1"),
    ).rejects.toThrow(BadRequestException);
    await expect(
      ctx.service.adjustBalance(TENANT_ID, 5, "   ", "op-1"),
    ).rejects.toThrow(BadRequestException);
  });
});

describe("SmsBalanceService — relay", () => {
  function seeded(ctx: ReturnType<typeof buildService>, SMS = 10) {
    ctx.addTenant();
    ctx.addLot({ smsTotal: SMS, smsRemaining: SMS });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: SMS,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
  }

  const INPUT = {
    tenantId: TENANT_ID,
    to: "01712345678",
    message: "Your EcoMate code is 123456",
    reference: "otp-req-1",
  };

  it("consumes 1 segment, sends via the gateway, and meters the send", async () => {
    const ctx = buildService();
    seeded(ctx);
    const result = await ctx.service.relaySend(INPUT);
    expect(result).toEqual({
      sent: true,
      remaining: 9,
      segments: 1,
      messageId: "mid-1",
    });
    expect(ctx.gateway.send).toHaveBeenCalledWith({
      // Normalized before consume, so an invalid number never eats balance.
      to: "8801712345678",
      message: "Your EcoMate code is 123456",
    });
    expect(ctx.db.usageDaily).toHaveLength(1);
    expect(ctx.db.usageDaily[0]).toMatchObject({
      tenantId: TENANT_ID,
      metric: "sms_sent_saas",
      value: 1,
    });
  });

  it("consumes segments for a long Bengali Unicode message (70/segment)", async () => {
    const ctx = buildService();
    seeded(ctx);
    const bengali = "আপনার যাচাইকরণ কোড "; // 19 UTF-16 units × 4 = 76 → 2 segments
    const result = await ctx.service.relaySend({
      ...INPUT,
      message: bengali.repeat(4),
      reference: "otp-req-2",
    });
    expect(result).toEqual({
      sent: true,
      remaining: 8,
      segments: 2,
      messageId: "mid-1",
    });
    expect(ctx.db.usageDaily[0]).toMatchObject({ value: 2 });
  });

  it("fails exhausted without sending when the balance is empty", async () => {
    const ctx = buildService();
    seeded(ctx, 0);
    const result = await ctx.service.relaySend(INPUT);
    expect(result).toEqual({
      sent: false,
      reason: "sms_balance_exhausted",
      remaining: 0,
      segments: 1,
    });
    expect(ctx.gateway.send).not.toHaveBeenCalled();
  });

  it("fails for a suspended tenant without consuming", async () => {
    const ctx = buildService();
    seeded(ctx);
    ctx.db.tenants.get(TENANT_ID)!.status = "SUSPENDED";
    const result = await ctx.service.relaySend(INPUT);
    expect(result.reason).toBe("tenant_suspended");
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(10);
    expect(ctx.gateway.send).not.toHaveBeenCalled();
  });

  it("fails when the saas_sms setting row is missing (kill switch)", async () => {
    const ctx = buildService();
    seeded(ctx);
    ctx.db.settingRows.delete("saas_sms");
    const result = await ctx.service.relaySend(INPUT);
    expect(result.reason).toBe("saas_sms_disabled");
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(10);
  });

  it("fails before consuming when no SMS gateway is configured", async () => {
    const ctx = buildService();
    seeded(ctx);
    ctx.gateway.getEffectiveConfig.mockReturnValue({
      provider: null,
      hasApiKey: false,
      hasUsername: false,
      senderId: null,
      endpoint: null,
      configured: false,
    });
    const result = await ctx.service.relaySend(INPUT);
    expect(result.reason).toBe("platform_sms_unconfigured");
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(10);
    expect(ctx.gateway.send).not.toHaveBeenCalled();
  });

  it("refunds the consumed segments when the provider send fails", async () => {
    const ctx = buildService();
    seeded(ctx);
    ctx.gateway.send.mockRejectedValueOnce(new Error("provider down"));
    const result = await ctx.service.relaySend(INPUT);
    expect(result).toEqual({
      sent: false,
      reason: "send_failed",
      refunded: true,
      remaining: 10,
      segments: 1,
    });
    // Balance fully restored; SEND + refund ADJUSTMENT both in the ledger.
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(10);
    expect(ctx.db.lots[0].smsRemaining).toBe(10);
    expect(ctx.db.ledger.filter((r) => r.kind === "SEND")).toHaveLength(1);
    const refunds = ctx.db.ledger.filter((r) => r.kind === "ADJUSTMENT");
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      delta: 1,
      balanceAfter: 10,
      reference: "refund:otp-req-1",
    });
    // No usage metering for a send that never went out.
    expect(ctx.db.usageDaily).toHaveLength(0);
  });

  it("never re-sends or re-charges on a duplicate reference", async () => {
    const ctx = buildService();
    seeded(ctx);
    const first = await ctx.service.relaySend(INPUT);
    expect(first.sent).toBe(true);
    const retry = await ctx.service.relaySend(INPUT);
    expect(retry).toEqual({
      sent: false,
      reason: "duplicate_reference",
      duplicate: true,
      remaining: 9,
      segments: 1,
    });
    expect(ctx.gateway.send).toHaveBeenCalledTimes(1);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(9);
  });

  it("after a refunded failure, the same reference stays duplicate and a new reference sends", async () => {
    const ctx = buildService();
    seeded(ctx);
    ctx.gateway.send.mockRejectedValueOnce(new Error("provider down"));
    const failed = await ctx.service.relaySend(INPUT);
    expect(failed).toMatchObject({
      sent: false,
      refunded: true,
      remaining: 10,
    });
    const sameRef = await ctx.service.relaySend(INPUT);
    expect(sameRef).toMatchObject({
      sent: false,
      reason: "duplicate_reference",
    });
    expect(ctx.gateway.send).toHaveBeenCalledTimes(1);
    const newRef = await ctx.service.relaySend({
      ...INPUT,
      reference: "otp-req-1b",
    });
    expect(newRef).toMatchObject({ sent: true, remaining: 9 });
    expect(ctx.gateway.send).toHaveBeenCalledTimes(2);
  });

  it("fails invalid_number / invalid_message before consuming", async () => {
    const ctx = buildService();
    seeded(ctx);
    const badNumber = await ctx.service.relaySend({ ...INPUT, to: "12345" });
    expect(badNumber).toEqual({
      sent: false,
      reason: "invalid_number",
      remaining: 10,
      segments: 0,
    });
    const empty = await ctx.service.relaySend({
      ...INPUT,
      message: "   ",
      reference: "otp-req-empty",
    });
    expect(empty).toMatchObject({ sent: false, reason: "invalid_message" });
    expect(ctx.gateway.send).not.toHaveBeenCalled();
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(10);
    expect(ctx.db.ledger).toHaveLength(0);
  });

  it("throws for an unknown tenant", async () => {
    const ctx = buildService();
    await expect(ctx.service.relaySend(INPUT)).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe("SmsBalanceService — tenant order SMS", () => {
  const ORDER_INPUT = {
    tenantId: TENANT_ID,
    to: "01712345678",
    message: "Your order #1042 is confirmed. Thank you!",
    reference: "order-1042:confirmed",
  };

  function seeded(ctx: ReturnType<typeof buildService>, SMS = 10) {
    ctx.addTenant();
    ctx.addLot({ smsTotal: SMS, smsRemaining: SMS });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: SMS,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
  }

  it("consumes segments, sends, meters, and namespaces the ledger reference", async () => {
    const ctx = buildService();
    seeded(ctx);
    const result = await ctx.service.tenantOrderSend(ORDER_INPUT);
    expect(result).toEqual({
      sent: true,
      remaining: 9,
      segments: 1,
      messageId: "mid-1",
    });
    const sends = ctx.db.ledger.filter((r) => r.kind === "SEND");
    expect(sends).toHaveLength(1);
    expect(sends[0].reference).toBe("order-sms:order-1042:confirmed");
    expect(ctx.db.usageDaily[0]).toMatchObject({
      metric: "sms_sent_saas",
      value: 1,
    });
  });

  it("an order reference never collides with an OTP reference of the same value", async () => {
    const ctx = buildService();
    seeded(ctx);
    const otp = await ctx.service.relaySend({
      tenantId: TENANT_ID,
      to: "01712345678",
      message: "Your EcoMate code is 123456",
      reference: "order-1042:confirmed",
    });
    expect(otp.sent).toBe(true);
    const order = await ctx.service.tenantOrderSend(ORDER_INPUT);
    expect(order.sent).toBe(true);
    expect(ctx.gateway.send).toHaveBeenCalledTimes(2);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(8);
  });

  it("refunds the exact FEFO lots drained when the provider fails mid-multi-segment", async () => {
    const ctx = buildService();
    ctx.addTenant();
    const soon = ctx.addLot({
      id: "lot-soon",
      smsTotal: 2,
      smsRemaining: 2,
      expiresAt: new Date(Date.now() + 5 * DAY_MS),
    });
    const never = ctx.addLot({ id: "lot-never", smsTotal: 5, smsRemaining: 5 });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 7,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    ctx.gateway.send.mockRejectedValueOnce(new Error("provider down"));
    // 76 Bengali units = 2 segments; use 3 segments to span both lots.
    const result = await ctx.service.tenantOrderSend({
      ...ORDER_INPUT,
      message: "আপনার অর্ডার নিশ্চিত হয়েছে। ".repeat(5),
    });
    expect(result.sent).toBe(false);
    expect(result.reason).toBe("send_failed");
    expect(result.refunded).toBe(true);
    expect(result.segments).toBeGreaterThanOrEqual(3);
    // Every lot restored to its pre-send remaining (expiry untouched).
    expect(ctx.db.lots.find((l) => l.id === soon.id)?.smsRemaining).toBe(2);
    expect(ctx.db.lots.find((l) => l.id === never.id)?.smsRemaining).toBe(5);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(7);
    expect(result.remaining).toBe(7);
    const refunds = ctx.db.ledger.filter((r) => r.kind === "ADJUSTMENT");
    expect(refunds.reduce((sum, r) => sum + r.delta, 0)).toBe(result.segments);
    expect(
      refunds.every(
        (r) => r.reference === "refund:order-sms:order-1042:confirmed",
      ),
    ).toBe(true);
  });

  it("fails exhausted without sending when segments exceed the balance (all-or-nothing)", async () => {
    const ctx = buildService();
    seeded(ctx, 1);
    const result = await ctx.service.tenantOrderSend({
      ...ORDER_INPUT,
      message: "আপনার অর্ডার নিশ্চিত হয়েছে। ".repeat(4),
    });
    expect(result).toMatchObject({
      sent: false,
      reason: "sms_balance_exhausted",
      remaining: 1,
    });
    expect(result.segments).toBeGreaterThan(1);
    expect(ctx.gateway.send).not.toHaveBeenCalled();
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(1);
    expect(ctx.db.ledger).toHaveLength(0);
  });
});

describe("SmsBalanceService — expiry + reconcile", () => {
  it("expires past-due lots, zeroes them, and audits per tenant", async () => {
    const ctx = buildService();
    ctx.addTenant();
    const expired = ctx.addLot({
      smsTotal: 8,
      smsRemaining: 8,
      expiresAt: new Date(Date.now() - DAY_MS),
    });
    ctx.addLot({
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 5 * DAY_MS),
    });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 13,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    const result = await ctx.service.expireLots();
    expect(result).toEqual({
      lotsExpired: 1,
      smsExpired: 8,
      tenantsAffected: 1,
    });
    expect(ctx.db.lots.find((l) => l.id === expired.id)?.smsRemaining).toBe(0);
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(5);
    expect(ctx.db.ledger).toHaveLength(1);
    expect(ctx.db.ledger[0]).toMatchObject({
      kind: "EXPIRE",
      delta: -8,
      balanceAfter: 5,
      reference: expired.id,
    });
    expect(ctx.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sms.balance.expire" }),
    );
    // Idempotent: a second run expires nothing.
    expect(await ctx.service.expireLots()).toEqual({
      lotsExpired: 0,
      smsExpired: 0,
      tenantsAffected: 0,
    });
  });

  it("reconcile fixes a drifted cache and logs an ADJUSTMENT row", async () => {
    const ctx = buildService();
    ctx.addTenant();
    ctx.addLot({ smsTotal: 10, smsRemaining: 7 });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 10, // drifted: lots sum to 7
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    const result = await ctx.service.reconcile();
    expect(result).toEqual({ checked: 1, drifted: 1 });
    expect(ctx.db.accounts.get(TENANT_ID)?.balanceCached).toBe(7);
    expect(ctx.db.ledger).toHaveLength(1);
    expect(ctx.db.ledger[0]).toMatchObject({
      kind: "ADJUSTMENT",
      delta: -3,
      balanceAfter: 7,
      note: "reconcile: cache drift correction",
    });
    expect(await ctx.service.reconcile()).toEqual({
      checked: 1,
      drifted: 0,
    });
  });
});

describe("SmsBalanceService — reads + money visibility", () => {
  it("getBalance returns lots in FEFO order (never-expiring last)", async () => {
    const ctx = buildService();
    ctx.addTenant();
    ctx.addLot({
      id: "lot-never",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: null,
    });
    ctx.addLot({
      id: "lot-later",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 30 * DAY_MS),
    });
    ctx.addLot({
      id: "lot-soon",
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 5 * DAY_MS),
    });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 15,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    const result = await ctx.service.getBalance(TENANT_ID);
    expect(result.balance).toBe(15);
    expect(result.lots.map((l: any) => l.id)).toEqual([
      "lot-soon",
      "lot-later",
      "lot-never",
    ]);
  });

  it("getBalance carries NO money fields anywhere (tenant-facing counts only)", async () => {
    const ctx = buildService({ unit: "PER_SMS", pricePerUnit: 0.5 });
    ctx.addTenant();
    await ctx.service.grantFreeAllowance(TENANT_ID);
    const result = await ctx.service.getBalance(TENANT_ID);
    const keys = collectKeys(result);
    // 'total' is deliberately NOT in this list: smsTotal and the
    // ledger meta total are counts, not money.
    const moneyKeys = [...keys].filter((k) =>
      /bdt|amount|price|revenue|money|cost/i.test(k),
    );
    expect(moneyKeys).toEqual([]);
  });

  it("getInternalBalance carries no money BALANCE — only the public rate preview", async () => {
    const ctx = buildService({ unit: "PER_1000", pricePerUnit: 500 });
    ctx.addTenant();
    await ctx.service.grantFreeAllowance(TENANT_ID);
    const result = await ctx.service.getInternalBalance(TENANT_ID);
    expect(result.balance).toBe(10);
    expect(result.topUp).toEqual({
      rateConfigured: true,
      unit: "PER_1000",
      pricePerUnit: 500,
      minimumBDT: 0.5,
      expiryMode: "NONE",
      expiryDays: null,
    });
    // The only money-ish keys are the documented price list
    // (pricePerUnit/minimumBDT) — never a balance.
    const keys = collectKeys(result);
    const balanceMoneyKeys = [...keys].filter((k) =>
      /balance.*(bdt|amount|money)|amountBDT|revenueBDT|moneyBalance/i.test(k),
    );
    expect(balanceMoneyKeys).toEqual([]);
  });

  it("getInternalBalance reports an unconfigured rate as nulls", async () => {
    const ctx = buildService();
    ctx.addTenant();
    const result = await ctx.service.getInternalBalance(TENANT_ID);
    expect(result.topUp.rateConfigured).toBe(false);
    expect(result.topUp.pricePerUnit).toBeNull();
    expect(result.topUp.minimumBDT).toBeNull();
  });

  it("overview lists low tenants, expiring lots, and operator-only volume", async () => {
    const ctx = buildService({ lowBalanceThreshold: 10 });
    ctx.addTenant();
    ctx.addTenant({
      id: OTHER_TENANT_ID,
      name: "Other Store",
      slug: "other-store",
      status: "TRIAL",
    });
    ctx.addLot({
      tenantId: TENANT_ID,
      smsTotal: 5,
      smsRemaining: 5,
      expiresAt: new Date(Date.now() + 3 * DAY_MS),
    });
    ctx.db.accounts.set(TENANT_ID, {
      tenantId: TENANT_ID,
      balanceCached: 5,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    ctx.db.accounts.set(OTHER_TENANT_ID, {
      tenantId: OTHER_TENANT_ID,
      balanceCached: 500,
      freeGrantClaimed: true,
      lowBalanceNotifiedAt: null,
    });
    ctx.db.topUps.push({
      id: "topup-1",
      tenantId: TENANT_ID,
      invoiceId: "inv-1",
      amountBDT: 500,
      smsGranted: 1000,
      rateSnapshot: {},
      status: "PAID",
      createdAt: new Date(),
      paidAt: new Date(),
    });
    const result = await ctx.service.overview();
    expect(result.threshold).toBe(10);
    expect(result.lowBalanceTenants).toHaveLength(1);
    expect(result.lowBalanceTenants[0]).toMatchObject({
      tenantId: TENANT_ID,
      balance: 5,
    });
    expect(result.expiringLots).toHaveLength(1);
    expect(result.expiringLots[0]).toMatchObject({
      tenantId: TENANT_ID,
      smsRemaining: 5,
    });
    // Operator-only totals (deliberately money — this endpoint is
    // console-only, never tenant-facing).
    expect(result.topUpVolume).toEqual({
      count: 1,
      smsGranted: 1000,
      revenueBDT: 500,
    });
  });

  it("spendableBalance ignores expired lots", async () => {
    const ctx = buildService();
    ctx.addTenant();
    ctx.addLot({
      smsTotal: 10,
      smsRemaining: 10,
      expiresAt: new Date(Date.now() - DAY_MS),
    });
    ctx.addLot({ smsTotal: 3, smsRemaining: 3, expiresAt: null });
    expect(await ctx.service.spendableBalance(TENANT_ID)).toBe(3);
  });
});
