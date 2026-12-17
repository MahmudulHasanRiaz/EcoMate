import { readFileSync } from 'fs';
import { join } from 'path';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CourierSettlementImportService } from '../courier-settlement-import.service';
import { CourierSettlementImportProcessor } from '../courier-settlement-import.processor';
import {
  CourierSettlementImportDrizzleRepository,
  courierSettlementImportCommitDrizzle,
  exactImportMoneyText,
  type CommitImportInput,
} from '../courier-settlement-import-drizzle.repository';

/**
 * Packet24-D 'courier-settlement.import-commit' dual-path
 * (flag OFF; coordinator registers key + requires
 * customer-credit.grant-spend / courier-settlement.writes).
 * Golden embedded-PG proof:
 * packet24d-courier-import-commit.golden.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'courier-settlement.import-commit': {
    owner: 't',
    description: 't',
    expiry: 't',
    requires: ['customer-credit.grant-spend', 'courier-settlement.writes'],
  },
  'customer-credit.grant-spend': { owner: 't', description: 't', expiry: 't' },
  'courier-settlement.writes': { owner: 't', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES:
      'courier-settlement.import-commit,customer-credit.grant-spend,courier-settlement.writes',
  });

type Handler = (
  text: string,
  params?: unknown[],
) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({
      query,
    });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const invoiceRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'inv-1',
  displayId: 'CS-1',
  courier: 'pathao',
  provider: 'pathao',
  credentialSetId: null,
  invoiceNo: null,
  invoiceDate: new Date('2026-11-30T10:00:00Z'),
  rowCount: 3,
  fileStorageId: null,
  fileOriginalName: 'pathao.csv',
  fileSha256: 'abc',
  fileMime: 'text/csv',
  fileSize: 10,
  rawTotals: null,
  sourceHeaders: null,
  effectiveTotals: null,
  isRevision: false,
  revisionOfId: null,
  supersedesInvoiceId: null,
  state: 'ANALYZED',
  importProgress: 0,
  importStage: null,
  finalizingToken: null,
  finalizingStartedAt: null,
  finalizedAt: null,
  finalizedBy: null,
  journalEntryId: null,
  accountingStatus: 'PENDING',
  accountingError: null,
  accountingAttemptedAt: null,
  accountingAttemptedBy: null,
  version: 1,
  createdAt: new Date('2026-11-30T10:00:00Z'),
  updatedAt: new Date('2026-11-30T10:00:00Z'),
  ...over,
});

const baseInput = (over: Partial<CommitImportInput> = {}): CommitImportInput => ({
  invoiceId: 'inv-1',
  acceptedStates: ['UPLOADED', 'ANALYZED', 'MAPPING_REQUIRED', 'IMPORTING'],
  state: 'READY_FOR_REVIEW',
  rowCount: 1,
  provider: 'pathao',
  courier: 'pathao',
  credentialSetId: null,
  invoiceNo: 'INV-9',
  invoiceDate: new Date('2026-11-30T10:00:00Z'),
  sourceHeaders: ['Consignment ID'],
  rows: [
    {
      rowNumber: 1,
      rowClass: 'DATA',
      rowKind: 'DELIVERY',
      consignmentId: 'C1',
      orderId: 'ord-1',
      dispatchId: 'dsp-1',
      credentialSetId: null,
      identifier: 'C1',
      declaredCollected: 100.005,
      declaredCharges: 10,
      declaredNet: 90.005,
      declaredResidual: 0,
      effectiveCollected: 100.005,
      effectiveCharges: 10,
      effectiveNet: 90.005,
      effectiveResidual: 0,
      matchMethod: 'BY_CONSIGNMENT',
      matched: true,
      matchContext: { field: 'consignmentId' },
      rawJson: { 'Consignment ID': 'C1' },
      normalized: {},
      reviewState: 'green',
    },
  ],
  exceptions: [
    {
      rowNumber: null,
      orderId: null,
      dispatchId: null,
      ruleId: 'INVOICE_RULE',
      severity: 'yellow',
      blocked: false,
      message: 'm',
      context: null,
    },
  ],
  settlementRows: [
    {
      rowClass: 'DATA',
      rowKind: 'DELIVERY',
      orderId: 'ord-1',
      effectiveCollected: 100.005,
    },
    // RETURN + non-finite never book (Prisma gates preserved)
    {
      rowClass: 'DATA',
      rowKind: 'RETURN',
      orderId: 'ord-1',
      effectiveCollected: 999,
    },
    {
      rowClass: 'DATA',
      rowKind: 'DELIVERY',
      orderId: 'ord-2',
      effectiveCollected: Number.NaN,
    },
  ],
  actor: 'u1',
  ...over,
});

describe('packet24-D courier-settlement.import-commit', () => {
  it('exactImportMoneyText: HALF_UP once, non-finite preserved', () => {
    expect(exactImportMoneyText(100.005)).toBe('100.01');
    expect(exactImportMoneyText(2.135)).toBe('2.14');
    expect(exactImportMoneyText(-1.005)).toBe('-1.01');
    expect(exactImportMoneyText(0)).toBe('0');
    expect(exactImportMoneyText(Number.NaN)).toBe('NaN');
    expect(exactImportMoneyText(Infinity)).toBe('Infinity');
    expect(exactImportMoneyText(-Infinity)).toBe('-Infinity');
  });

  it('flag off / requires missing: selector null (fail-to-Prisma)', async () => {
    const { database } = makeDatabase(() => []);
    await inTenant(async () => {
      expect(
        courierSettlementImportCommitDrizzle(
          database as never,
          makeFlags({}),
        ),
      ).toBeNull();
      // import-commit alone without its requires never enables
      expect(
        courierSettlementImportCommitDrizzle(
          database as never,
          makeFlags({
            DRIZZLE_DATABASE_ENABLED: 'true',
            DRIZZLE_CLOSURES: 'courier-settlement.import-commit',
          }),
        ),
      ).toBeNull();
      expect(
        courierSettlementImportCommitDrizzle(
          database as never,
          enabled(),
        )?.tenantId,
      ).toBe(TENANT_ID);
    });
  });

  it('commitImport: one money tx, rows+exceptions+payment+grant+stamp, tenant $1', async () => {
    const handler: Handler = (text) => {
      if (text.includes('FOR UPDATE') && text.includes('CourierSettlementInvoice'))
        return [{ state: 'ANALYZED' }];
      if (text.includes('count(*)')) return [{ n: '0' }];
      if (text.includes('FROM "Payment" p') && text.includes('transactionId'))
        return [];
      if (text.includes('FROM "Order" o') && text.includes('FOR UPDATE'))
        return [{ id: 'ord-1' }];
      if (text.includes('o.total::text'))
        return [{ id: 'ord-1', total: '80.00', customerId: 'cust-1' }];
      if (text.includes('p.amount::text'))
        return [{ orderId: 'ord-1', amount: '10.00', status: 'PAID' }];
      if (text.startsWith('UPDATE "CourierSettlementInvoice"'))
        return [invoiceRow({ state: 'READY_FOR_REVIEW' })];
      return [];
    };
    const { database, calls, options } = makeDatabase(handler);
    const repo = new CourierSettlementImportDrizzleRepository(
      database as never,
    );
    const grant = jest.fn(async () => ({ id: 'credit-1' }));
    const out = await repo.commitImport(
      TENANT_ID,
      baseInput({ grant: grant as never }),
    );
    expect(out.state).toBe('READY_FOR_REVIEW');
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'money' },
    ]);
    for (const c of calls) {
      expect(c.text).toMatch(/tenant_id = \$1|\(tenant_id,/);
      expect(c.params?.[0]).toBe(TENANT_ID);
      expect(c.text).not.toMatch(/sql\.raw|Enc|credentials/);
    }
    const rowInsert = calls.find((c) =>
      c.text.startsWith('INSERT INTO "CourierSettlementRow"'),
    );
    expect(rowInsert?.params).toContain('100.01'); // exact HALF_UP
    expect(
      calls.some((c) =>
        c.text.startsWith('INSERT INTO "CourierSettlementException"'),
      ),
    ).toBe(true);
    const payment = calls.find((c) =>
      c.text.startsWith('INSERT INTO "Payment"'),
    );
    expect(payment?.params).toContain('100.01');
    expect(payment?.params).toContain('inv-1:ord-1');
    expect(payment?.params).toContain(
      'Courier settlement inv-1: pathao collected 100.01',
    );
    expect(grant).toHaveBeenCalledTimes(1);
    expect(grant.mock.calls[0][1]).toMatchObject({
      customerId: 'cust-1',
      orderId: 'ord-1',
      orderTotal: '80.00',
      paidBefore: '10',
      newAmount: '100.01',
      isPaid: true,
    });
  });

  it('commitImport: replay state conflicts before any insert', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.includes('FOR UPDATE') ? [{ state: 'READY_FOR_REVIEW' }] : [],
    );
    const repo = new CourierSettlementImportDrizzleRepository(
      database as never,
    );
    await expect(repo.commitImport(TENANT_ID, baseInput())).rejects.toThrow(
      'already been imported',
    );
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('commitImport: already-booked payment skipped, no grant', async () => {
    const handler: Handler = (text) => {
      if (text.includes('CourierSettlementInvoice') && text.includes('FOR UPDATE'))
        return [{ state: 'IMPORTING' }];
      if (text.includes('count(*)')) return [{ n: '0' }];
      if (text.includes('p."transactionId"'))
        return [{ transactionId: 'inv-1:ord-1' }];
      if (text.includes('o.total::text'))
        return [{ id: 'ord-1', total: '80.00', customerId: 'cust-1' }];
      if (text.startsWith('UPDATE "CourierSettlementInvoice"'))
        return [invoiceRow({ state: 'READY_FOR_REVIEW' })];
      return [];
    };
    const { database, calls } = makeDatabase(handler);
    const repo = new CourierSettlementImportDrizzleRepository(
      database as never,
    );
    const grant = jest.fn(async () => null);
    await repo.commitImport(TENANT_ID, baseInput({ grant: grant as never }));
    expect(
      calls.some((c) => c.text.startsWith('INSERT INTO "Payment"')),
    ).toBe(false);
    expect(grant).not.toHaveBeenCalled();
  });

  it('service commit enabled: Prisma untouched, activity after tx', async () => {
    const csv = readFileSync(
      join(__dirname, '../parsing/__fixtures__/pathao.csv'),
    );
    const events: string[] = [];
    const handler: Handler = (text) => {
      events.push(text.slice(0, 40));
      if (text.startsWith('SELECT i.tenant_id')) return [invoiceRow()];
      if (text.includes('FOR UPDATE')) return [{ state: 'ANALYZED' }];
      if (text.includes('count(*)')) return [{ n: '0' }];
      if (text.startsWith('UPDATE "CourierSettlementInvoice"'))
        return [invoiceRow({ state: 'ISSUE_FOUND' })];
      return [];
    };
    const { database, calls, options } = makeDatabase(handler);
    const prisma = new Proxy(
      {},
      {
        get: () => {
          throw new Error('Prisma touched on Drizzle path');
        },
      },
    );
    const activity = {
      record: jest.fn(async () => {
        events.push('activity');
        return null;
      }),
    };
    const svc = new CourierSettlementImportService(
      prisma as never,
      activity as never,
      undefined,
      undefined,
      undefined,
      database as never,
      enabled(),
    );
    const out = await inTenant(() => svc.commit('inv-1', 'u1', csv));
    expect(out.invoiceId).toBe('inv-1');
    expect(activity.record).toHaveBeenCalledTimes(2);
    expect(events[events.length - 1]).toBe('activity');
    expect(options).toContainEqual({
      accessMode: 'read-write',
      operationClass: 'money',
    });
    expect(
      calls.some((c) =>
        c.text.startsWith('INSERT INTO "CourierSettlementRow"'),
      ),
    ).toBe(true);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('commitOrSchedule: claim SQL before external queue add', async () => {
    const events: string[] = [];
    const handler: Handler = (text) => {
      if (text.startsWith('SELECT i.tenant_id'))
        return [invoiceRow({ rowCount: 6000 })];
      if (text.includes("'IMPORTING'")) {
        events.push('claim');
        return [{ id: 'inv-1' }];
      }
      return [];
    };
    const { database } = makeDatabase(handler);
    const queue = {
      add: jest.fn(async () => {
        events.push('queue');
        return {};
      }),
    };
    const svc = new CourierSettlementImportService(
      {} as never,
      { record: jest.fn() } as never,
      undefined,
      undefined,
      queue as never,
      database as never,
      enabled(),
    );
    const out = await inTenant(() => svc.commitOrSchedule('inv-1', 'u1'));
    expect(out.state).toBe('IMPORTING');
    expect(events).toEqual(['claim', 'queue']);
    expect(queue.add.mock.calls[0][2]).toMatchObject({
      jobId: 'cs-commit-inv-1',
    });
  });

  it('commitOrSchedule: enqueue failure restores claim, then sync commit path', async () => {
    const texts: string[] = [];
    const handler: Handler = (text) => {
      texts.push(text);
      if (text.startsWith('SELECT i.tenant_id'))
        return [invoiceRow({ rowCount: 6000 })];
      if (text.includes("'IMPORTING'")) return [{ id: 'inv-1' }];
      if (text.includes('"importStage" = NULL')) return [{ id: 'inv-1' }];
      return [];
    };
    const { database } = makeDatabase(handler);
    const queue = {
      add: jest.fn(async () => {
        throw new Error('redis down');
      }),
    };
    const svc = new CourierSettlementImportService(
      {} as never,
      { record: jest.fn() } as never,
      undefined,
      undefined,
      queue as never,
      database as never,
      enabled(),
    );
    // Sync commit then fails honestly: no stored file / storage.
    await expect(
      inTenant(() => svc.commitOrSchedule('inv-1', 'u1')),
    ).rejects.toThrow('original file');
    expect(texts.some((t) => t.includes('"importStage" = NULL'))).toBe(true);
  });

  it('processor: stage + release SQL, Prisma untouched', async () => {
    const handler: Handler = () => [];
    const { database, calls } = makeDatabase(handler);
    const imports = {
      commit: jest.fn(async () => {
        throw new Error('boom');
      }),
    };
    const proc = new CourierSettlementImportProcessor(
      {} as never,
      imports as never,
      undefined,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() =>
        (proc as never as { handle: (j: unknown) => Promise<void> }).handle({
          data: { invoiceId: 'inv-1', actor: 'u1', previousState: 'ANALYZED' },
        }),
      ),
    ).rejects.toThrow('boom');
    expect(calls.some((c) => c.text.includes('"importProgress" = $3'))).toBe(
      true,
    );
    expect(calls.some((c) => c.text.includes("'failed'"))).toBe(true);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });
});
