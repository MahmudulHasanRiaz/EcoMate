import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { validate } from 'class-validator';
import { CourierManagerController } from '../courier-manager.controller';
import { UpdateCourierEnabledDto } from '../dto/update-courier-enabled.dto';

/**
 * Queue burn-down D1: the settings card's enable switch must persist on its
 * own. These tests pin that the dedicated route writes ONLY `enabled` (never
 * touching credential columns or the legacy `credentials` JSON) and that a
 * failed write is surfaced instead of being reported as success.
 */
const createController = () => {
  // Explicit DatabaseService fake: capture the UPDATE SQL/params and
  // serve the RETURNING row the test configured (persisted shape).
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  let returning: Array<Record<string, unknown>> = [];
  let failure: Error | undefined;
  const database = {
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (sql: string, params?: unknown[]) => {
          calls.push({ sql, params });
          if (failure) throw failure;
          return returning;
        },
      }),
  };
  const prisma = { courierCredentials: { update: jest.fn() } };
  const controller = new CourierManagerController({} as any, {} as any, prisma as any, {} as any, {} as any, undefined, undefined, undefined, database as never);
  return {
    controller,
    prisma,
    calls,
    setReturning: (rows: Array<Record<string, unknown>>) => (returning = rows),
    setFailure: (err: Error) => (failure = err),
  };
};

describe('CourierManagerController — PATCH credentials/:courier/enabled', () => {
  it('writes only the enabled flag (no credential columns, no credentials reset)', async () => {
    const { controller, prisma, calls, setReturning } = createController();
    setReturning([{ courier: 'steadfast', enabled: true }]);

    await controller.setCourierEnabled('steadfast', { enabled: true });

    expect(prisma.courierCredentials.update).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    // Only enabled (+updatedAt) is SET; tenant+courier bound; narrow
    // RETURNING so no credential column can leak back.
    expect(calls[0].sql).toContain('SET enabled = $3');
    expect(calls[0].sql).not.toMatch(/apiKey|secretKey|webhookSecret|credentials =/);
    expect(calls[0].sql).toContain('RETURNING c.courier, c.enabled');
    expect(calls[0].params?.slice(1)).toEqual(['steadfast', true]);
  });

  it('persists disabling as well', async () => {
    const { controller, calls, setReturning } = createController();
    setReturning([{ courier: 'pathao', enabled: false }]);

    await controller.setCourierEnabled('pathao', { enabled: false });

    expect(calls[0].params?.slice(1)).toEqual(['pathao', false]);
  });

  it('returns the persisted row instead of a hardcoded success payload', async () => {
    const { controller, setReturning } = createController();
    setReturning([{ courier: 'redx', enabled: false }]);

    await expect(
      controller.setCourierEnabled('redx', { enabled: true }),
    ).resolves.toEqual({ courier: 'redx', enabled: false });
  });

  it('propagates a failed write (no false success)', async () => {
    const { controller, setReturning } = createController();
    setReturning([]); // no row -> coded P2025, as Prisma surfaced

    await expect(
      controller.setCourierEnabled('carrybee', { enabled: true }),
    ).rejects.toThrow('Record to update not found.');
  });

  it('rejects a non-boolean body via the DTO contract', async () => {
    const asString = Object.assign(new UpdateCourierEnabledDto(), {
      enabled: 'true',
    });
    const asMissing = new UpdateCourierEnabledDto();

    expect(await validate(asString)).not.toHaveLength(0);
    expect(await validate(asMissing)).not.toHaveLength(0);
    expect(
      await validate(Object.assign(new UpdateCourierEnabledDto(), {
        enabled: true,
      })),
    ).toHaveLength(0);
  });
});
