import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
import { DATABASE_SERVICE } from '../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { CourierCustomerHistoryService, CourierReport } from './courier-customer-history.service';

const PHONE = '01712345678';
const NOR_PHONE = '01712345678';

function mockPathaoApi(globalFetch: jest.Mock, rating: string | null, totalOrders: number | null, extra: Record<string, unknown> = {}) {
  globalFetch.mockImplementation((url: string) => {
    if (url.includes('/api/v1/login')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ access_token: 'TOKEN' }),
      } as any);
    }
    if (url.includes('/user/success')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          data: { customer_rating: rating ?? '', total_orders: totalOrders ?? undefined, ...extra },
        }),
      } as any);
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) } as any);
  });
}

function neverResolvedCache(prisma: any, row: any = null) {
  prisma.courierReportCache.findFirst.mockResolvedValue(row);
}

describe('CourierCustomerHistoryService', () => {
  let service: CourierCustomerHistoryService;
  let prisma: any;
  let globalFetchSpy: jest.Mock;

  beforeEach(() => {
    globalFetchSpy = jest.fn();
    jest.spyOn(global, 'fetch').mockImplementation(globalFetchSpy as any);

    prisma = {
      courierReportCache: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
      courierCredentials: {
        findFirst: jest.fn().mockResolvedValue({
          courier: 'pathao',
          enabled: true,
          username: 'user',
          password: 'pass',
          credentials: {},
        }),
      },
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function makeService() {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CourierCustomerHistoryService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();
    service = module.get(CourierCustomerHistoryService);
  }

  describe('Pathao rating normalization', () => {
    beforeEach(async () => await makeService());

    it.each([
      ['New Customer', 'new', null],
      ['new_customer', 'new', null],
      ['Excellent', 'normalized', 90],
      ['excellent', 'normalized', 90],
      ['excellent_customer', 'normalized', 90],
      ['Good', 'normalized', 80],
      ['good_customer', 'normalized', 80],
      ['Moderate', 'normalized', 70],
      ['moderate_customer', 'normalized', 70],
      ['average_customer', 'normalized', 70],
      ['Risky', 'normalized', 40],
      ['risky_customer', 'normalized', 40],
      ['bad_customer', 'normalized', 40],
    ] as [string, string, number | null][])(
      'rating "%s" resolves to source %s with ratio %s',
      async (rating, expectedSource, expectedRatio) => {
        mockPathaoApi(globalFetchSpy, rating, 25);
        const res = await service.getCustomerHistory('pathao', PHONE);
        expect(res.report).not.toBeNull();
        expect(res.report!.source).toBe(expectedSource);
        expect(res.report!.successRatio).toBe(expectedRatio);
        expect(res.report!.rating).toBe(rating);
      },
    );

    it('never fabricates success/cancel counts for a new customer', async () => {
      mockPathaoApi(globalFetchSpy, 'New Customer', 25);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toEqual({
        success: 0,
        cancel: 0,
        total: 25,
        successRatio: null,
        source: 'new',
        rating: 'New Customer',
        schemaVersion: 3,
      });
    });

    it('builds normalized counts from the calibrated ratio', async () => {
      mockPathaoApi(globalFetchSpy, 'Excellent', 20);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 18,
        cancel: 2,
        total: 20,
        successRatio: 90,
        source: 'normalized',
      });
    });

    it('rounds normalized counts non-trivially (90% of 7 = 6)', async () => {
      mockPathaoApi(globalFetchSpy, 'Excellent', 7);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({ success: 6, cancel: 1, total: 7, successRatio: 90 });
    });

    it('unknown rating is neutral (never the old 50% default)', async () => {
      mockPathaoApi(globalFetchSpy, 'VIP Customer', 12);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({ source: 'new', successRatio: null, success: 0 });
    });

    it('rating-based response (no counts) uses 100-unit normalized representation', async () => {
      mockPathaoApi(globalFetchSpy, 'excellent_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 90,
        cancel: 10,
        total: 100,
        successRatio: 90,
        source: 'normalized',
        rating: 'excellent_customer',
      });
    });

    it('rating present with total: 0 (rating-only data) still yields a report', async () => {
      mockPathaoApi(globalFetchSpy, 'good_customer', null, { total: 0 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 80,
        cancel: 20,
        total: 100,
        successRatio: 80,
        source: 'normalized',
      });
    });

    it('new_customer rating-only response is neutral with total 0 (never fabricated counts)', async () => {
      mockPathaoApi(globalFetchSpy, 'new_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toEqual({
        success: 0,
        cancel: 0,
        total: 0,
        successRatio: null,
        source: 'new',
        rating: 'new_customer',
        schemaVersion: 3,
      });
    });

    it('rating present with real totals scales normalized counts to the real total', async () => {
      mockPathaoApi(globalFetchSpy, 'excellent_customer', 20);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 18,
        cancel: 2,
        total: 20,
        successRatio: 90,
        source: 'normalized',
      });
    });

    it('rating-only response scales to the customer real parcel total from another courier, not 100', async () => {
      prisma.courierReportCache.findMany.mockResolvedValue([
        { courier: 'steadfast', phone: NOR_PHONE, report: { success: 21, cancel: 4, total: 25 } },
      ]);
      mockPathaoApi(globalFetchSpy, 'excellent_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 23,
        cancel: 2,
        total: 25,
        successRatio: 90,
        source: 'normalized',
      });
      expect(prisma.courierReportCache.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ phone: NOR_PHONE, courier: { not: 'pathao' } }) }),
      );
    });

    it('uses the LARGEST parcel total across other couriers as the scale base', async () => {
      prisma.courierReportCache.findMany.mockResolvedValue([
        { courier: 'steadfast', phone: NOR_PHONE, report: { success: 21, cancel: 4, total: 25 } },
        { courier: 'redx', phone: NOR_PHONE, report: { success: 34, cancel: 6, total: 40 } },
        { courier: 'carrybee', phone: NOR_PHONE, report: { success: 0, cancel: 0, total: 0 } },
      ]);
      mockPathaoApi(globalFetchSpy, 'good_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 32,
        cancel: 8,
        total: 40,
        successRatio: 80,
        source: 'normalized',
      });
    });

    it('integer-splits odd totals without fractional counts (90% of 25 → 23/2)', async () => {
      prisma.courierReportCache.findMany.mockResolvedValue([
        { courier: 'steadfast', phone: NOR_PHONE, report: { success: 13, cancel: 12, total: 25 } },
      ]);
      mockPathaoApi(globalFetchSpy, 'excellent_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({ success: 23, cancel: 2, total: 25 });
      expect(Number.isInteger(res.report!.success)).toBe(true);
      expect(Number.isInteger(res.report!.cancel)).toBe(true);
    });

    it('prefers Pathao own real totals over the other-courier scale when both exist', async () => {
      prisma.courierReportCache.findMany.mockResolvedValue([
        { courier: 'steadfast', phone: NOR_PHONE, report: { success: 90, cancel: 10, total: 100 } },
      ]);
      mockPathaoApi(globalFetchSpy, 'excellent_customer', 3);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({ success: 3, cancel: 0, total: 3, successRatio: 90 });
    });

    it('still uses the 100-unit fallback when no other courier has cached data', async () => {
      prisma.courierReportCache.findMany.mockResolvedValue([]);
      mockPathaoApi(globalFetchSpy, 'excellent_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 90,
        cancel: 10,
        total: 100,
        successRatio: 90,
        source: 'normalized',
      });
    });

    it('falls back to 100 when the scale lookup itself fails', async () => {
      prisma.courierReportCache.findMany.mockRejectedValue(new Error('db down'));
      mockPathaoApi(globalFetchSpy, 'good_customer', null);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({ success: 80, cancel: 20, total: 100 });
    });

    it('no rating and total_orders = 0 yields no report (zero history, not 0% success)', async () => {
      mockPathaoApi(globalFetchSpy, null, 0);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toBeNull();
      expect(res.fresh).toBe(false);
      expect(prisma.courierReportCache.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ courierStatus: 'no_data' }),
        }),
      );
    });

    it('honors a configured calibration override from system settings', async () => {
      prisma.systemSetting.findFirst.mockResolvedValue({
        key: 'pathao_rating_calibration',
        value: JSON.stringify({ excellent: 95, good: 200, moderate: -5 }),
      });
      mockPathaoApi(globalFetchSpy, 'Excellent', 20);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report!.successRatio).toBe(95);
      expect(res.report!.success).toBe(19);

      globalFetchSpy.mockReset();
      mockPathaoApi(globalFetchSpy, 'Good', 20);
      const res2 = await service.getCustomerHistory('pathao', PHONE);
      expect(res2.report!.successRatio).toBe(80);
    });

    it('falls back to defaults when calibration JSON is invalid', async () => {
      prisma.systemSetting.findFirst.mockResolvedValue({
        key: 'pathao_rating_calibration',
        value: 'not-json{',
      });
      mockPathaoApi(globalFetchSpy, 'Risky', 20);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report!.successRatio).toBe(40);
    });
  });

  describe('Pathao actual counts first (v2 customer object)', () => {
    beforeEach(async () => await makeService());

    function mockV2(
      rating: string | null,
      customer: Record<string, unknown> | undefined,
      showCount: boolean | undefined = true,
    ) {
      mockPathaoApi(globalFetchSpy, rating, null, {
        ...(showCount === undefined ? {} : { show_count: showCount }),
        ...(customer === undefined ? {} : { customer }),
      });
    }

    it('prefers actual counts over rating calibration when the customer object is present', async () => {
      mockV2('good_customer', { total_delivery: 9, successful_delivery: 7 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 7,
        cancel: 2,
        total: 9,
        source: 'actual',
        rating: 'good_customer',
      });
    });

    it('computes the ratio from actual counts, not the calibrated 80% (7/9 = 77.78)', async () => {
      mockV2('good_customer', { total_delivery: 9, successful_delivery: 7 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report!.successRatio).toBeCloseTo(77.78, 2);
      expect(res.report!.successRatio).not.toBe(80);
    });

    it('show_count=false falls back to the normalized smart strategy', async () => {
      mockV2('good_customer', { total_delivery: 9, successful_delivery: 7 }, false);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 80,
        cancel: 20,
        total: 100,
        successRatio: 80,
        source: 'normalized',
      });
    });

    it('customer object without successful_delivery falls back to normalized on Pathao own total', async () => {
      mockV2('good_customer', { total_delivery: 9 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        total: 9,
        successRatio: 80,
        source: 'normalized',
      });
    });

    it('success exceeding total is invalid and falls back to normalized', async () => {
      mockV2('good_customer', { total_delivery: 5, successful_delivery: 9 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report!.source).toBe('normalized');
      expect(res.report!.successRatio).toBe(80);
    });

    it('actual counts with no rating are still actual (never neutral when a real split exists)', async () => {
      mockV2('', { total_delivery: 9, successful_delivery: 7 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toMatchObject({
        success: 7,
        cancel: 2,
        total: 9,
        source: 'actual',
      });
      expect(res.report!.successRatio).toBeCloseTo(77.78, 2);
    });

    it('empty customer object with no rating yields no report', async () => {
      mockV2('', {});
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.report).toBeNull();
    });

    it('refetches schema-v2 cached pathao rows (normalized-only era) under actual-counts-first', async () => {
      neverResolvedCache(prisma, {
        courier: 'pathao',
        phone: NOR_PHONE,
        report: { success: 80, cancel: 20, total: 100, successRatio: 80, source: 'normalized', schemaVersion: 2 },
        courierStatus: 'fresh',
        fetchedAt: new Date(),
        expiresAt: new Date(Date.now() + 100000),
      });
      mockV2('good_customer', { total_delivery: 9, successful_delivery: 7 });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(globalFetchSpy).toHaveBeenCalled();
      expect(res.report).toMatchObject({ success: 7, total: 9, source: 'actual' });
    });
  });

  describe('Cache handling and schema versioning', () => {
    beforeEach(async () => await makeService());

    it('serves a fresh schema-v3 cached pathao report without refetching', async () => {
      neverResolvedCache(prisma, {
        courier: 'pathao',
        phone: NOR_PHONE,
        report: {
          success: 18,
          cancel: 2,
          total: 20,
          successRatio: 90,
          source: 'normalized',
          rating: 'Excellent',
          schemaVersion: 3,
        },
        courierStatus: 'fresh',
        fetchedAt: new Date(),
        expiresAt: new Date(Date.now() + 100000),
      });
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(res.cached).toBe(true);
      expect(res.fresh).toBe(true);
      expect(res.report).toMatchObject({ source: 'normalized', successRatio: 90 });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('refetches legacy pathao cache rows without schema metadata (ambiguous synthesized data)', async () => {
      neverResolvedCache(prisma, {
        courier: 'pathao',
        phone: NOR_PHONE,
        report: { success: 12, cancel: 13, total: 25, successRatio: 50 },
        courierStatus: 'fresh',
        fetchedAt: new Date(),
        expiresAt: new Date(Date.now() + 100000),
      });
      mockPathaoApi(globalFetchSpy, 'Excellent', 20);
      const res = await service.getCustomerHistory('pathao', PHONE);
      expect(globalFetchSpy).toHaveBeenCalled();
      expect(res.report).toMatchObject({ success: 18, successRatio: 90, source: 'normalized' });
      expect(prisma.courierReportCache.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ courierStatus: 'fresh' }),
        }),
      );
    });

    it('coerces legacy non-pathao cache rows to actual counts without refetching', async () => {
      neverResolvedCache(prisma, {
        courier: 'steadfast',
        phone: NOR_PHONE,
        report: { success: 3, cancel: 1, total: 4, successRatio: 75 },
        courierStatus: 'fresh',
        fetchedAt: new Date(),
        expiresAt: new Date(Date.now() + 100000),
      });
      const res = await service.getCustomerHistory('steadfast', PHONE);
      expect(res.cached).toBe(true);
      expect(res.report).toMatchObject({ source: 'actual', successRatio: 75, success: 3, total: 4 });
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });

    it('stamps non-pathao fetched reports as actual', async () => {
      const creds = { courier: 'steadfast', enabled: true, apiKey: 'k', secretKey: 's', credentials: {} };
      prisma.courierCredentials.findFirst.mockResolvedValue(creds);
      globalFetchSpy.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          status: 200,
          phone: PHONE,
          delivery_ratio: 75,
          cancellation_ratio: 25,
          volume_band: 'low',
          volume_range: '7',
          delivered_count: 3,
          cancelled_count: 1,
          total_reports: 0,
          fraud_categories: [],
          score: null,
          level: null,
          reasons: [],
          scoring_disabled: true,
        }),
      } as any);
      const res = await service.getCustomerHistory('steadfast', PHONE);
      expect(res.report).toMatchObject({ success: 3, cancel: 1, total: 4, successRatio: 75, source: 'actual' });
      expect((res.report as any).steadfastFraud).toMatchObject({
        deliveryRatio: 75,
        cancellationRatio: 25,
        volumeBand: 'low',
        deliveredCount: 3,
        cancelledCount: 1,
      });
      expect(res.fetchedAt).toBeInstanceOf(Date);
      expect(prisma.courierReportCache.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            report: expect.objectContaining({ schemaVersion: 3, source: 'actual' }),
          }),
        }),
      );
    });

    it('force revalidation refetches even from a fresh cache and updates fetchedAt', async () => {
      const oldFetched = new Date(Date.now() - 60 * 60 * 1000);
      neverResolvedCache(prisma, {
        courier: 'pathao',
        phone: NOR_PHONE,
        report: { success: 5, cancel: 5, total: 10, successRatio: 50, source: 'normalized', schemaVersion: 3 },
        courierStatus: 'fresh',
        fetchedAt: oldFetched,
        expiresAt: new Date(Date.now() + 100000),
      });
      mockPathaoApi(globalFetchSpy, 'excellent_customer', 20);
      const res = await service.refresh(PHONE, 'pathao');
      expect(globalFetchSpy).toHaveBeenCalled();
      expect(res.report).toMatchObject({ success: 18, successRatio: 90, source: 'normalized' });
      expect(res.fetchedAt).toBeInstanceOf(Date);
      expect(res.fetchedAt!.getTime()).toBeGreaterThan(oldFetched.getTime());
      expect(prisma.courierReportCache.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ courierStatus: 'fresh' }),
        }),
      );
    });

    it('force revalidation keeps the previous fetchedAt when the courier fetch fails', async () => {
      const oldFetched = new Date(Date.now() - 2 * 60 * 60 * 1000);
      neverResolvedCache(prisma, {
        courier: 'pathao',
        phone: NOR_PHONE,
        report: { success: 18, cancel: 2, total: 20, successRatio: 90, source: 'normalized', schemaVersion: 3 },
        courierStatus: 'fresh',
        fetchedAt: oldFetched,
        expiresAt: new Date(Date.now() + 100000),
      });
      globalFetchSpy.mockResolvedValue({ ok: false, json: () => Promise.resolve({}) });
      const res = await service.refresh(PHONE, 'pathao');
      expect(res.report).toMatchObject({ success: 18, successRatio: 90 });
      expect(res.cached).toBe(true);
      expect(res.fresh).toBe(false);
      expect(res.fetchedAt!.getTime()).toBe(oldFetched.getTime());
    });

    it('refresh all forces a fetch for every courier', async () => {
      const creds = { courier: 'steadfast', enabled: true, apiKey: 'k', secretKey: 's', credentials: {} };
      prisma.courierCredentials.findFirst.mockResolvedValue(creds);
      globalFetchSpy.mockImplementation((url: string) => {
        if (url.includes('/fraud_check/score/')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                status: 200,
                phone: PHONE,
                delivery_ratio: 75,
                cancellation_ratio: 25,
                volume_band: 'low',
                volume_range: '7',
                delivered_count: 3,
                cancelled_count: 1,
                total_reports: 0,
                fraud_categories: [],
                score: null,
                level: null,
                reasons: [],
                scoring_disabled: true,
              }),
          } as any);
        }
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) } as any);
      });
      const res = await service.refresh(PHONE);
      expect(Object.keys(res)).toEqual(['steadfast', 'pathao', 'redx', 'carrybee']);
      expect(Object.values(res).every(r => r !== null)).toBe(true);
      expect(res.steadfast!.report).toMatchObject({
        success: 3,
        cancel: 1,
        total: 4,
        successRatio: 75,
        source: 'actual',
      });
      expect((res.steadfast!.report as any).steadfastFraud).toMatchObject({
        deliveryRatio: 75,
        cancellationRatio: 25,
        volumeBand: 'low',
        deliveredCount: 3,
        cancelledCount: 1,
      });
      expect(globalFetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/fraud_check/score/'),
        expect.anything(),
      );
    });
  });
});