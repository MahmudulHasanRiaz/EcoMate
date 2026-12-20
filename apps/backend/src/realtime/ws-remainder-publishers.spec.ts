import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
/**
 * WS-first remainder (ADR-010): stock writes outside the inventory
 * module and expense writes publish tenant-topic invalidations.
 *
 * StockService.notifyStockChanged is the choke point every caller
 * (order deduct, POS, purchases, returns, ...) funnels through;
 * CancelReturnStockService restores write physical rows directly;
 * expenses have no topic of their own and co-publish dashboard with
 * an action-only payload. Tenant comes from ALS only (fail closed).
 */
import { Test, TestingModule } from '@nestjs/testing';
import { KnownRequestError } from '../database/shared-types';
import { StockService } from '../stock/stock.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { CostingLotService } from '../stock/costing-lot.service';
import { ExpensesService } from '../expenses/expenses.service';
import { CompensationExpenseService } from '../expenses/compensation-expense.service';
import { PrismaService } from '../prisma/prisma.service';
import { CacheService } from '../cache/cache.service';
import { TenantEventsService } from './tenant-events.service';
import { runWithTenant, tenantStorage } from '../tenancy/tenant-context';

function eventsHarness() {
  const published: any[] = [];
  return {
    published,
    provider: {
      provide: TenantEventsService,
      useValue: { publish: (input: any) => published.push(input) },
    },
  };
}

const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: '11111111-2222-4333-8444-555555555555', slug: 'a' }, fn);

describe('WS remainder publishers (stock + expenses)', () => {
  describe('StockService allocated reservation trio', () => {
    async function makeStock() {
      const events = eventsHarness();
      const prismaMock: any = {
        physicalReservation: {
          get findUnique() {
            return (this as any).findFirst;
          },
          findFirst: jest.fn().mockResolvedValue({
            id: 'res-1',
            productId: 'p1',
            variantId: null,
            warehouseId: 'w1',
            status: 'ACTIVE',
            allocations: [{ physicalInventoryId: 'pi-1', quantity: 2 }],
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update: jest.fn().mockResolvedValue({}),
        },
        physicalReservationAllocation: {
          findMany: jest.fn().mockResolvedValue([{ id: 'alloc-1', physicalInventoryId: 'pi-1', quantity: 2 }]),
        },
        physicalInventory: {
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'pi-1', productId: 'p1', warehouseId: 'w1', quantity: 3, reservedQuantity: 2 }),
          findMany: jest.fn().mockResolvedValue([{ id: 'pi-1', productId: 'p1', warehouseId: 'w1', quantity: 3, reservedQuantity: 2 }]),
        },
        product: { findFirst: jest.fn().mockResolvedValue({ id: 'p1', manageStock: true, availabilityMode: 'INVENTORY_CONTROLLED' }) },
        warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'w1', name: 'Main' }) },
        physicalInventoryLedger: { create: jest.fn().mockResolvedValue({}) },
        costingLotConsumption: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          StockService,
          ...(() => { const __p = attachSqlFake(prismaMock); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
          {
            provide: CacheService,
            useValue: {
              invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
            },
          },
          {
            provide: CostingLotService,
            useValue: {
              consumeFIFOAggregated: jest.fn().mockResolvedValue(undefined),
            },
          },
          events.provider,
        ],
      }).compile();
      return { service: module.get(StockService), events };
    }

    it('fulfillPhysicalReservation publishes inventory + dashboard (stripped)', async () => {
      const { service, events } = await makeStock();
      await inTenant(() =>
        service.fulfillPhysicalReservation({
          orderId: 'o1',
          cycleId: 'c1',
          orderItemId: 'oi1',
          quantity: 2,
          reference: 'dispatch',
        }),
      );
      expect(events.published).toEqual([
        {
          tenantId: '11111111-2222-4333-8444-555555555555',
          topic: 'inventory',
          type: 'inventory.updated',
          data: { action: 'physical:fulfill-reservation', id: undefined },
        },
        {
          tenantId: '11111111-2222-4333-8444-555555555555',
          topic: 'dashboard',
          type: 'dashboard.updated',
          data: { action: 'physical:fulfill-reservation' },
        },
      ]);
    });

    it('releasePhysicalAllocated publishes inventory + dashboard', async () => {
      const { service, events } = await makeStock();
      await inTenant(() =>
        service.releasePhysicalAllocated({
          orderId: 'o1',
          cycleId: 'c1',
          orderItemId: 'oi1',
        }),
      );
      expect(events.published.map((p) => p.topic)).toEqual([
        'inventory',
        'dashboard',
      ]);
      expect(events.published[0].data.action).toBe('physical:release-allocated');
    });

    it('drops the event without tenant context (fail closed)', async () => {
      const { service, events } = await makeStock();
      tenantStorage.enterWith(undefined as never);
      await expect(service.releasePhysicalAllocated({
        orderId: 'o1',
        cycleId: 'c1',
        orderItemId: 'oi1',
      })).rejects.toThrow(/tenant/i);
      expect(events.published).toHaveLength(0);
    });
  });

  describe('CancelReturnStockService direct physical restore', () => {
    it('restoreForOrder publishes inventory + dashboard', async () => {
      const events = eventsHarness();
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          CancelReturnStockService,
          ...(() => { const __p = attachSqlFake({}); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
          {
            provide: StockService,
            useValue: { operate: jest.fn().mockResolvedValue([]) },
          },
          {
            provide: StockRouterService,
            useValue: {
              isInventoryManagementEnabled: jest.fn().mockResolvedValue(true),
              resolve: jest
                .fn()
                .mockReturnValue({ ms: 'skip', pi: 'add', msConditionalOnSync: false }),
            },
          },
          {
            provide: CostingLotService,
            useValue: { restoreForReturn: jest.fn().mockResolvedValue(undefined) },
          },
          {
            provide: CacheService,
            useValue: {
              invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
            },
          },
          events.provider,
        ],
      }).compile();
      const service = module.get(CancelReturnStockService);
      const txMock: any = {
        orderStockCycle: {
          findFirst: jest.fn().mockResolvedValue({ id: 'c1' }),
          update: jest.fn().mockResolvedValue({}),
        },
        order: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'o1',
            items: [
              {
                id: 'oi1',
                productId: 'p1',
                quantity: 2,
                product: {
                  availabilityMode: 'INVENTORY_CONTROLLED',
                  syncManagedStock: false,
                },
              },
            ],
          }),
        },
        physicalReservation: {
          get findUnique() {
            return (this as any).findFirst;
          },
          findFirst: jest.fn().mockResolvedValue({
            status: 'CONSUMED',
            productId: 'p1',
            variantId: null,
            warehouseId: 'w1',
            allocations: [{ physicalInventoryId: 'pi-1', quantity: 2 }],
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        physicalInventory: {
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findFirst: jest
            .fn()
            .mockResolvedValue({ quantity: 5, reservedQuantity: 0 }),
        },
        physicalInventoryLedger: { create: jest.fn().mockResolvedValue({}) },
        orderItem: { update: jest.fn().mockResolvedValue({}) },
        costingLotConsumption: { findMany: jest.fn().mockResolvedValue([]) },
        costingLotRestoration: { create: jest.fn().mockResolvedValue({}) },
        costingLot: { update: jest.fn().mockResolvedValue({}) },
      };
      await inTenant(() =>
        service.restoreForOrder({
          orderId: 'o1',
          referencePrefix: 'cancel',
          tx: txMock,
        }),
      );
      expect(events.published).toContainEqual({
        tenantId: '11111111-2222-4333-8444-555555555555',
        topic: 'inventory',
        type: 'inventory.updated',
        data: { action: 'stock_restored:cancel', id: 'o1' },
      });
      expect(events.published).toContainEqual({
        tenantId: '11111111-2222-4333-8444-555555555555',
        topic: 'dashboard',
        type: 'dashboard.updated',
        data: { action: 'stock_restored:cancel' },
      });
    });
  });

  describe('ExpensesService dashboard co-publish', () => {
    async function makeExpenses() {
      const events = eventsHarness();
      const mockPrisma: any = {
        $transaction: jest.fn(async (fn: any) => fn(mockPrisma)),
        expenseCategory: {
          findFirst: jest.fn().mockResolvedValue({ id: 'c1', accountId: null }),
        },
        expense: {
          create: jest.fn().mockResolvedValue({ id: 'e1' }),
          findFirst: jest.fn().mockResolvedValue({ id: 'e1' }),
          update: jest.fn().mockResolvedValue({ id: 'e1' }),
          delete: jest.fn().mockResolvedValue({ id: 'e1' }),
        },
        account: { findFirst: jest.fn() },
        systemSetting: { findFirst: jest.fn().mockResolvedValue(null) },
        journalEntry: { update: jest.fn(), delete: jest.fn() },
        journalEntryLine: { findMany: jest.fn().mockResolvedValue([]) },
      };
      mockPrisma.expense_categories = mockPrisma.expenseCategory;
      mockPrisma.expenseCategories = mockPrisma.expenseCategory;
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ExpensesService,
          ...(() => { const __p = attachSqlFake(mockPrisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
          {
            provide: CacheService,
            useValue: {
              invalidateByPrefix: jest.fn().mockResolvedValue(undefined),
            },
          },
          events.provider,
        ],
      }).compile();
      return { service: module.get(ExpensesService), events, mockPrisma };
    }

    it('create publishes dashboard expense_created (action only)', async () => {
      const { service, events } = await makeExpenses();
      await inTenant(() =>
        service.create(
          {
            categoryId: 'c1',
            amount: 500,
            expenseDate: new Date('2026-12-19T00:00:00Z'),
            description: 'test',
          } as any,
          'u1',
        ),
      );
      expect(events.published).toEqual([
        {
          tenantId: '11111111-2222-4333-8444-555555555555',
          topic: 'dashboard',
          type: 'dashboard.updated',
          data: { action: 'expense_created' },
        },
      ]);
    });

    it('update and remove publish expense_updated / expense_deleted', async () => {
      const { service, events } = await makeExpenses();
      const existing: any = {
        id: 'e1',
        amount: 100,
        taxAmount: 0,
        categoryId: 'c1',
        paymentAccountId: null,
        expenseDate: new Date('2026-12-19T00:00:00Z'),
        journalEntryId: null,
      };
      jest.spyOn(service, 'findOne').mockResolvedValue(existing);
      await inTenant(() => service.update('e1', { amount: 120 } as any));
      await inTenant(() => service.remove('e1'));
      expect(events.published.map((p) => p.data.action)).toEqual([
        'expense_updated',
        'expense_deleted',
      ]);
      expect(events.published.every((p) => p.topic === 'dashboard')).toBe(true);
    });
  });

  describe('CompensationExpenseService dashboard co-publish', () => {
    it('publishes on post, not on idempotent duplicate', async () => {
      const events = eventsHarness();
      const seen = new Set<string>();
      const prisma: any = {
        expense: {
          create: jest.fn(async ({ data }: any) => {
            const key = `${data.sourceType}|${data.sourceId}`;
            if (seen.has(key)) {
              throw new KnownRequestError('unique', {
                code: 'P2002',
                clientVersion: 'test',
              });
            }
            seen.add(key);
            return { id: 'e1', ...data };
          }),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        expenseCategory: {
          findFirst: jest.fn().mockResolvedValue({ id: 'cat-salaries' }),
          create: jest.fn(),
        },
      };
      const service = new CompensationExpenseService(attachSqlFake(prisma), events.provider.useValue as any, attachSqlFake(prisma) as never);
      const input = {
        sourceType: 'payroll' as const,
        sourceId: 'ps-1',
        amount: 1000,
        expenseDate: new Date('2026-12-19T00:00:00Z'),
        description: 'salary',
        categorySlug: 'salaries' as const,
      };
      await inTenant(() => service.postCompensationExpense(input));
      await inTenant(() => service.postCompensationExpense(input));
      expect(events.published).toEqual([
        {
          tenantId: '11111111-2222-4333-8444-555555555555',
          topic: 'dashboard',
          type: 'dashboard.updated',
          data: { action: 'expense_created' },
        },
      ]);
    });
  });
});
