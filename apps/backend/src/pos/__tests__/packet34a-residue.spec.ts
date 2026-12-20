import { attachSqlFake } from '../../testing/sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  PosDrizzleRepository,
  selectPosTransferRequest,
} from '../pos-drizzle.repository';
import {
  AccountingDrizzleRepository,
  selectAccountingBackfillScan,
  selectAccountingGate,
} from '../../accounting/accounting-drizzle.repository';
import { AccountingEnabledGuard } from '../../accounting/accounting-enabled.guard';
import {
  StockDrizzleRepository,
  selectStockCostingRestorable,
  selectStockGate,
  selectStockReconcileScan,
} from '../../stock/stock-drizzle.repository';
import { StockRouterService } from '../../stock/stock-router.service';
import {
  ensureGatewaySettlementAccountSql,
  selectPaymentsSettlementAccount,
} from '../../payments/payment-account-drizzle';

/**
 * Packet34-A selector + SQL-shape contract: flag OFF /
 * context-less = Prisma (null); enabled + tenant + unwired
 * throws; enabled + tenant + wired selects. Keys proposed
 * (unregistered) — registry override mirrors coordinator
 * registration. Golden twin-path proof is in
 * packet34a-residue.golden.spec.ts.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEYS = [
  'pos.transfer-request',
  'accounting.gate',
  'accounting.backfill-scan',
  'stock.reconcile-scan',
  'stock.gate',
  'stock.costing-restorable',
  'payments.settlement-account',
];
const REGISTRY = Object.fromEntries(
  KEYS.map((k) => [
    k,
    { owner: 'drizzle-migration', description: 't', expiry: 't' },
  ]),
);
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => T) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

const fakeDb = (
  handler: (text: string, params?: unknown[]) => unknown[],
  calls: Array<{ text: string; params?: unknown[] }> = [],
) => ({
  calls,
  withTenant: async (_t: string, fn: any) =>
    fn({
      query: async (text: string, params?: unknown[]) => {
        calls.push({ text, params });
        return handler(text, params);
      },
    }),
});

describe('packet34-A selectors', () => {
  const selectors = [
    selectPosTransferRequest,
    selectAccountingGate,
    selectAccountingBackfillScan,
    selectStockReconcileScan,
    selectStockGate,
    selectStockCostingRestorable,
    selectPaymentsSettlementAccount,
  ] as const;



  it('context-less: throws even when enabled', () => {
    for (const select of selectors) {
      expect(() => select(flags(true), {} as never)).toThrow(/Tenant context required/);
    }
  });

  it('enabled + tenant + unwired: throws, never silent Prisma', () => {
    for (const select of selectors) {
      expect(() => inTenant(() => select(flags(true), undefined))).toThrow(
        'refusing to silently fall back to Prisma',
      );
    }
  });

  it('enabled + tenant + wired: selects with tenantId', () => {
    for (const select of selectors) {
      const repo = {} as never;
      const picked: any = inTenant(() => select(flags(true), repo));
      expect(picked?.tenantId).toBe(TENANT);
      expect(picked?.repository ?? picked?.database).toBe(repo);
    }
  });
});

describe('packet34-A SQL shapes', () => {
  it('pos transfer: reuse pending header, create fresh header+items', async () => {
    const db = fakeDb((text, params) => {
      if (text.includes('FROM "Product"'))
        return [{ type: 'simple', name: 'Panjabi' }];
      if (text.includes('COUNT(*)'))
        return [{ count: 1, quantity: 10, reserved: 2 }];
      if (text.includes('FROM "StockTransfer" h'))
        return [
          {
            id: 'hdr-pending',
            sourceWarehouseId: 'wh-1',
            status: 'REQUESTED',
            items: [{ productId: 'p-1', variantId: null, quantity: 2 }],
          },
        ];
      if (text.includes('INSERT INTO "StockTransfer"'))
        return [{ id: 'hdr-new' }];
      if (text.includes('INSERT INTO "StockTransferItem"'))
        return [{ id: 'item-1' }];
      throw new Error(`unexpected SQL: ${text} ${params}`);
    });
    const repo = new PosDrizzleRepository(db as never);
    const out = await repo.initiateTransfer(
      TENANT,
      {
        items: [
          { productId: 'p-1', sourceWarehouseId: 'wh-1', quantity: 2 },
          { productId: 'p-1', sourceWarehouseId: 'wh-2', quantity: 3 },
        ],
      },
      'cashier-1',
      'showroom-1',
    );
    expect(out.count).toBe(2);
    expect(out.transfers[0]).toMatchObject({
      id: 'hdr-new',
      sourceWarehouseId: 'wh-2',
      status: 'REQUESTED',
    });
    expect(out.transfers[1]).toMatchObject({
      id: 'hdr-pending',
      sourceWarehouseId: 'wh-1',
    });
    for (const call of db.calls) {
      expect(call.text).toContain('tenant_id');
      expect(call.text).not.toContain('sql.raw');
    }
    const insert = db.calls.find((c) =>
      c.text.includes('INSERT INTO "StockTransfer"'),
    );
    expect(insert?.params?.[0]).toBe(TENANT);
    expect(String(insert?.params?.[1])).toMatch(/^POS_TRF_cashier-1_/);
  });

  it('pos transfer: variable product without variant refuses pre-write', async () => {
    const db = fakeDb(() => [{ type: 'variable', name: 'Shirt' }]);
    const repo = new PosDrizzleRepository(db as never);
    await expect(
      repo.initiateTransfer(
        TENANT,
        {
          items: [{ productId: 'p-1', sourceWarehouseId: 'wh-1', quantity: 1 }],
        },
        'cashier-1',
        'showroom-1',
      ),
    ).rejects.toThrow('variable product');
    expect(db.calls.some((c) => c.text.includes('INSERT'))).toBe(false);
  });

  it('accounting gate + backfill scan: exact keys, exact money', async () => {
    const db = fakeDb((text) => {
      if (text.includes('"SystemSetting"')) return [{ value: 'true' }];
      if (text.includes('"PayrollPayment"'))
        return [{ id: 'pp-1', amount: '1234.50' }];
      if (text.includes('"SupplierPayment"')) return [];
      if (text.includes('"Payment"')) return [{ id: 'pay-1', amount: '0.10' }];
      throw new Error(text);
    });
    const repo = new AccountingDrizzleRepository(db as never);
    await expect(repo.accountingEnabled(TENANT)).resolves.toBe(true);
    const scan = await repo.backfillScan(TENANT, 50);
    expect(scan.payroll[0].amount.toString()).toBe('1234.5');
    expect(scan.receipts[0].amount.toString()).toBe('0.1');
    expect(Number(scan.payroll[0].amount)).toBe(1234.5);
    for (const call of db.calls) expect(call.text).toContain('tenant_id = $1');
  });

  it('accounting guard: SQL setting true passes, false/context-less throws', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({ key: 'accounting_enabled', value: 'true', tenantId: TENANT }),
      },
    };
    const off = new AccountingEnabledGuard(attachSqlFake(prisma as never), attachSqlFake(prisma as never) as never);
    await expect(inTenant(() => off.canActivate({} as never))).resolves.toBe(true);

    const db = fakeDb(() => [{ value: 'false' }]);
    const on = new AccountingEnabledGuard(
      prisma as never,
      db as never,
      flags(true),
    );
    await expect(inTenant(() => on.canActivate({} as never))).rejects.toThrow(
      'Accounting module is not enabled',
    );
    await expect(on.canActivate({} as never)).rejects.toThrow(
      'Accounting module is not enabled',
    );
  });

  it('stock gate: no-tx SQL when on, tx form stays Prisma', async () => {
    const prisma = {
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({ value: 'false' }),
      },
    };
    const db = fakeDb(() => [{ value: 'true' }]);
    const router = new StockRouterService(
      prisma as never,
      db as never,
      flags(true),
    );
    await expect(
      inTenant(() => router.isInventoryManagementEnabled()),
    ).resolves.toBe(true);
    const tx = {
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({ value: 'false' }),
      },
    };
    await expect(
      inTenant(() => router.isInventoryManagementEnabled(tx as never)),
    ).resolves.toBe(false);
    expect(tx.systemSetting.findFirst).toHaveBeenCalledTimes(1);
  });

  it('stock restorable + reconcile scan shapes', async () => {
    const db = fakeDb((text) => {
      if (text.includes('"CostingLotConsumption"')) return [{ restorable: 7 }];
      if (text.includes('FROM "Order" o'))
        return [
          {
            id: 'ord-1',
            displayId: 'ORD-1',
            statusName: 'Delivered',
            items: [
              {
                managedStockReserved: true,
                managedStockDeducted: false,
                comboComponents: [],
              },
            ],
          },
        ];
      if (text.includes('Reservation')) return [{ orderId: 'ord-1' }];
      throw new Error(text);
    });
    const repo = new StockDrizzleRepository(db as never);
    await expect(repo.restorableQuantity(TENANT, 'c-1')).resolves.toBe(7);
    const scan = await repo.reconcileScan(TENANT);
    expect(scan.orders[0].status.name).toBe('Delivered');
    expect(scan.activePhysical[0].orderId).toBe('ord-1');
    for (const call of db.calls) expect(call.text).toContain('tenant_id');
  });

  it('settlement account: create+map once, existing never remaps, no credentials', async () => {
    let account: any = null;
    const db = fakeDb((text) => {
      if (text.includes('SELECT') && text.includes('"Account"'))
        return account ? [account] : [];
      if (text.includes('INSERT INTO "Account"')) {
        account = {
          id: 'acc-1',
          code: 'bkash',
          name: 'bKash',
          type: 'asset',
          isActive: true,
          isGroup: false,
          isSystem: true,
        };
        return [account];
      }
      if (text.includes('UPDATE "PaymentGateway"')) return [{ id: 'gw-1' }];
      throw new Error(text);
    });
    const first = await ensureGatewaySettlementAccountSql(db as never, TENANT, {
      id: 'gw-1',
      code: 'bkash',
      name: 'bKash',
      accountId: null,
    });
    expect(first).toEqual({ accountId: 'acc-1', created: true, mapped: true });
    const second = await ensureGatewaySettlementAccountSql(
      db as never,
      TENANT,
      { id: 'gw-1', code: 'bkash', name: 'bKash', accountId: null },
    );
    expect(second).toEqual({ accountId: null, created: false, mapped: false });
    for (const call of db.calls) {
      expect(call.text).not.toContain('credentials');
      expect(call.text).toContain('tenant_id');
    }
  });
});
