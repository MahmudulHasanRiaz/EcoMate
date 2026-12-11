/**
 * Operator rollup trigger tests.
 *
 * The trigger must be unreachable for tenant users: both handlers are
 * @Public() only in the central-session sense and are gated by
 * PlatformServiceTokenGuard (x-platform-service-token +
 * INTERNAL_SERVICE_SECRET) — a tenant session carries no service
 * token, so the guard rejects it. These tests pin that wiring plus
 * delegation, range validation, and idempotent re-runs.
 */
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator';
import { PlatformServiceTokenGuard } from '../../../entitlements/platform-service-token.guard';
import { InternalRollupController } from '../internal-rollup.controller';

const TENANT = '11111111-1111-4111-8111-111111111111';
const QUERY = { tenantId: TENANT, slug: 'features-test-store' };

function makeController() {
  const coverage = {
    tenantId: TENANT,
    fromDay: '2026-08-20',
    toDay: '2026-09-10',
    totalDays: 22,
    daysWithRows: 1,
    missingDays: ['2026-08-20'],
    fullyCovered: false,
    earliestRollupDay: '2026-09-10',
    latestRollupDay: '2026-09-10',
    totalRows: 1,
  };
  const rollups = {
    backfillTenant: jest.fn(async () => ({
      tenantId: TENANT,
      days: 22,
      rowsWritten: 1,
      dayKeys: [],
      fromDay: '2026-08-20',
      toDay: '2026-09-10',
    })),
    coverageReport: jest.fn(async () => coverage),
  };
  return {
    controller: new InternalRollupController(rollups as any),
    rollups,
    coverage,
  };
}

describe('InternalRollupController', () => {
  it('gates both handlers behind the platform service token', () => {
    for (const handler of [
      InternalRollupController.prototype.backfill,
      InternalRollupController.prototype.coverage,
    ]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true);
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(
        PlatformServiceTokenGuard,
      );
    }
  });

  it('rejects callers without the service token (tenant users included)', () => {
    const original = process.env.INTERNAL_SERVICE_SECRET;
    process.env.INTERNAL_SERVICE_SECRET = 'operator-secret';
    try {
      const guard = new PlatformServiceTokenGuard();
      const ctx = (headers: Record<string, unknown>) =>
        ({
          switchToHttp: () => ({
            getRequest: () => ({
              headers,
              socket: { remoteAddress: '10.0.1.7' },
            }),
          }),
        }) as any;
      // No token header (a tenant session request) and a wrong token
      // are both refused; only the operator token passes.
      expect(() => guard.canActivate(ctx({}))).toThrow(
        UnauthorizedException,
      );
      expect(() =>
        guard.canActivate(ctx({ 'x-platform-service-token': 'tenant-jwt' })),
      ).toThrow(UnauthorizedException);
      expect(
        guard.canActivate(
          ctx({ 'x-platform-service-token': 'operator-secret' }),
        ),
      ).toBe(true);
    } finally {
      if (original === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = original;
    }
  });

  it('backfill runs full history by default and returns coverage', async () => {
    const { controller, rollups, coverage } = makeController();
    const r = await controller.backfill(QUERY as any, {} as any);
    expect(rollups.backfillTenant).toHaveBeenCalledWith(TENANT, {
      fromDay: undefined,
      toDay: undefined,
      slug: 'features-test-store',
    });
    expect(rollups.coverageReport).toHaveBeenCalledWith(TENANT, {
      fromDay: '2026-08-20',
      toDay: '2026-09-10',
      slug: 'features-test-store',
    });
    expect(r).toEqual({
      tenantId: TENANT,
      fromDay: '2026-08-20',
      toDay: '2026-09-10',
      daysProcessed: 22,
      rowsWritten: 1,
      coverage,
    });
  });

  it('backfill is safe to re-run (idempotent delegation)', async () => {
    const { controller } = makeController();
    const first = await controller.backfill(QUERY as any, {} as any);
    const second = await controller.backfill(QUERY as any, {} as any);
    expect(second).toEqual(first);
  });

  it('coverage delegates with the requested range', async () => {
    const { controller, rollups, coverage } = makeController();
    const r = await controller.coverage({
      ...QUERY,
      fromDay: '2026-09-01',
      toDay: '2026-09-10',
    } as any);
    expect(rollups.coverageReport).toHaveBeenCalledWith(TENANT, {
      fromDay: '2026-09-01',
      toDay: '2026-09-10',
      slug: 'features-test-store',
    });
    expect(r).toBe(coverage);
  });

  it('refuses a missing tenant or an inverted range', async () => {
    const { controller, rollups } = makeController();
    await expect(
      controller.backfill({} as any, {} as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.coverage({
        ...QUERY,
        fromDay: '2026-09-10',
        toDay: '2026-09-01',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rollups.backfillTenant).not.toHaveBeenCalled();
    expect(rollups.coverageReport).not.toHaveBeenCalled();
  });
});
