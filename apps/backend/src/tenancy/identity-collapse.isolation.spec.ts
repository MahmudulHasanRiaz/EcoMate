// Identity collapse (2026-12-07) — NEGATIVE cross-tenant isolation.
//
// Real-DB spec: overrides, customer profiles and orders created under
// tenant A must be invisible under tenant B (PostgreSQL RLS on
// app.tenant_id is the final boundary), and findMyOrders with tenant A's
// customerProfileId must return empty under tenant B.
//
// Runs ONLY when IDENTITY_COLLAPSE_TEST_DATABASE_URL is set — it must
// point at a disposable database migrated with the collapse migration,
// connected as a NON-superuser role (e.g. ecomate_tenant_app) so RLS
// actually applies (superusers bypass RLS even with FORCE). Locally:
//   IDENTITY_COLLAPSE_TEST_DATABASE_URL=postgresql://ecomate_tenant_app@127.0.0.1:55432/ecomate_identity_collapse \
//     npx jest src/tenancy/identity-collapse.isolation.spec.ts --runInBand --forceExit
// (--forceExit: the per-tenant pg pools stay open through the PrismaService
// proxy after the run, like the repo's e2e suite — the run itself is green.)
// Plain `npm test` (CI, no DB) skips this file.
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TenantPrismaManager } from './tenant-prisma.manager';
import { runWithTenant } from './tenant-context';
import { OrdersService } from '../orders/orders.service';
import { OrdersEventService } from '../orders/orders-event.service';
import { TrackingCaptureService } from '../tracking/tracking-capture.service';
import { TrackingSettingsService } from '../tracking/tracking-settings.service';
import { TrackingContextService } from '../tracking/tracking-context.service';
import { CustomersService } from '../customers/customers.service';
import { CustomerAddressService } from '../customers/customer-address.service';
import { SalesChannelService } from '../sales-channel/sales-channel.service';
import { StockService } from '../stock/stock.service';
import { StockRouterService } from '../stock/stock-router.service';
import { BlockedEntriesService } from '../blocked-entries/blocked-entries.service';
import { SecurityService } from '../security/security.service';
import { CouponsService } from '../coupons/coupons.service';
import { ManagedStockLedgerService } from '../inventory/managed-stock-ledger.service';
import { CostingLotService } from '../stock/costing-lot.service';
import { CancelReturnStockService } from '../stock/cancel-return-stock.service';
import { CustomizationService } from '../customization/customization.service';
import { OrderStockDeductService } from '../stock/order-stock-deduct.service';
import { OrderEditLockService } from '../orders/order-edit-lock.service';
import { CommissionsService } from '../commissions/commissions.service';
import { DiscountsService } from '../discounts/discounts.service';
import { TrackingEligibilityGate } from '../tracking/tracking-eligibility-gate';
import { CacheService } from '../cache/cache.service';

const TEST_DB_URL = process.env['IDENTITY_COLLAPSE_TEST_DATABASE_URL'];

const TENANT_A = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  slug: 'isolation-a',
};
const TENANT_B = {
  tenantId: '22222222-2222-4222-8222-222222222222',
  slug: 'isolation-b',
};

const maybeDescribe = TEST_DB_URL ? describe : describe.skip;

maybeDescribe('Identity collapse — cross-tenant isolation (real DB)', () => {
  let manager: TenantPrismaManager;
  let prisma: PrismaService;
  let orders: OrdersService;
  let moduleRef: TestingModule;

  const run = randomUUID().slice(0, 8);
  const centralId = `central-iso-${run}`;
  const phone = `+88017000000${run.slice(0, 2)}`;
  let profileId = '';
  let orderId = '';
  let statusId = '';

  beforeAll(async () => {
    process.env['DATABASE_URL'] = TEST_DB_URL;
    manager = new TenantPrismaManager();
    prisma = new PrismaService(manager);

    moduleRef = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prisma },
        { provide: OrdersEventService, useValue: {} },
        { provide: TrackingCaptureService, useValue: {} },
        { provide: TrackingSettingsService, useValue: {} },
        { provide: TrackingContextService, useValue: {} },
        { provide: CustomersService, useValue: {} },
        { provide: CustomerAddressService, useValue: {} },
        { provide: SalesChannelService, useValue: {} },
        { provide: StockService, useValue: {} },
        { provide: StockRouterService, useValue: {} },
        { provide: BlockedEntriesService, useValue: {} },
        { provide: SecurityService, useValue: {} },
        { provide: CouponsService, useValue: {} },
        { provide: ManagedStockLedgerService, useValue: {} },
        { provide: CostingLotService, useValue: {} },
        { provide: CancelReturnStockService, useValue: {} },
        { provide: CustomizationService, useValue: {} },
        { provide: OrderStockDeductService, useValue: {} },
        { provide: OrderEditLockService, useValue: {} },
        { provide: CommissionsService, useValue: {} },
        { provide: DiscountsService, useValue: {} },
        { provide: TrackingEligibilityGate, useValue: {} },
        { provide: CacheService, useValue: {} },
      ],
    }).compile();
    orders = moduleRef.get<OrdersService>(OrdersService);

    // Seed tenant A's rows: an override, a customer profile, a status,
    // and one SALE order for that profile.
    await runWithTenant(TENANT_A, async () => {
      await prisma.userPermissionOverride.create({
        data: {
          betterAuthUserId: centralId,
          overridePermissions: ['view_orders'],
          deniedPermissions: [],
        },
      });
      const profile = await prisma.customerProfile.create({
        data: {
          betterAuthUserId: centralId,
          phone,
          name: 'Isolation Customer',
        },
      });
      profileId = profile.id;
      const status = await prisma.orderStatus.create({
        data: { name: 'Pending', isInitial: true },
      });
      statusId = status.id;
      const order = await prisma.order.create({
        data: {
          displayId: `ISO-${run}-0001`,
          kind: 'SALE',
          customerId: profileId,
          statusId,
          subtotal: 1000,
          total: 1000,
        },
      });
      orderId = order.id;
    });
  }, 60_000);

  afterAll(async () => {
    if (profileId) {
      await runWithTenant(TENANT_A, async () => {
        await prisma.order.deleteMany({ where: { id: orderId } });
        await prisma.orderStatus.deleteMany({ where: { id: statusId } });
        await prisma.customerProfile.deleteMany({ where: { id: profileId } });
        await prisma.userPermissionOverride.deleteMany({
          where: { betterAuthUserId: centralId },
        });
      }).catch(() => undefined);
    }
    await moduleRef.close().catch(() => undefined);
    await manager.onModuleDestroy();
  }, 60_000);

  it('tenant A sees its own rows (positive control)', async () => {
    await runWithTenant(TENANT_A, async () => {
      expect(
        await prisma.userPermissionOverride.findMany({
          where: { betterAuthUserId: centralId },
        }),
      ).toHaveLength(1);
      expect(
        await prisma.customerProfile.findFirst({ where: { id: profileId } }),
      ).not.toBeNull();
      expect(
        await prisma.order.findFirst({ where: { id: orderId } }),
      ).not.toBeNull();
      const mine = await orders.findMyOrders(profileId, {});
      expect(mine.data).toHaveLength(1);
      expect(mine.data[0].id).toBe(orderId);
    });
  });

  it('tenant B cannot read tenant A overrides, profiles or orders', async () => {
    await runWithTenant(TENANT_B, async () => {
      expect(
        await prisma.userPermissionOverride.findMany({
          where: { betterAuthUserId: centralId },
        }),
      ).toEqual([]);
      expect(
        await prisma.customerProfile.findFirst({ where: { id: profileId } }),
      ).toBeNull();
      expect(
        await prisma.order.findFirst({ where: { id: orderId } }),
      ).toBeNull();
    });
  });

  it('tenant B findMyOrders with tenant A customerProfileId returns empty', async () => {
    const result = await runWithTenant(TENANT_B, () =>
      orders.findMyOrders(profileId, {}),
    );
    expect(result.data).toEqual([]);
    expect(result.meta.total).toBe(0);
    const detail = await runWithTenant(TENANT_B, () =>
      orders.findMyOrderById(profileId, orderId).catch((e) => e),
    );
    expect(detail).toBeInstanceOf(Error);
    expect((detail as Error).message).toMatch(/Order not found/);
  });
});
