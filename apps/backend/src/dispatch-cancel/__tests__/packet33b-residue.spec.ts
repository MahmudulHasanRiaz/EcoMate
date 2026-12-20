import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  DispatchCancelDrizzleRepository,
  selectDispatchCancelConfirm,
  selectDispatchCancelEvaluate,
} from '../dispatch-cancel-drizzle.repository';
import { selectTenantBackupJobs } from '../../tenant-backup/tenant-backup-drizzle.repository';
import { selectCourierSecret } from '../../courier/courier-drizzle.repository';
import { selectObservabilitySecret } from '../../observability/observability-drizzle.repository';

/**
 * Packet33-B selector contract: flag OFF / context-less =
 * Prisma (null); enabled + tenant + unwired throws; enabled +
 * tenant + wired selects. Keys are proposed (unregistered) —
 * registry override here mirrors coordinator registration.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const KEYS = [
  'dispatch-cancel.evaluate',
  'dispatch-cancel.confirm',
  'tenant-backup.jobs',
  'courier.secret',
  'observability.secret',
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

describe('packet33-B selectors', () => {
  const selectors = [
    selectDispatchCancelEvaluate,
    selectDispatchCancelConfirm,
    selectTenantBackupJobs,
    selectCourierSecret,
    selectObservabilitySecret,
  ] as const;

  it('flag OFF: null even with tenant context', () => {
    for (const select of selectors) {
      expect(inTenant(() => select(flags(false), {} as never))).toBeNull();
    }
  });

  it('context-less: null even when enabled (pinned Prisma leg)', () => {
    for (const select of selectors) {
      expect(select(flags(true), {} as never)).toBeNull();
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
      const picked = inTenant(() => select(flags(true), repo));
      expect(picked?.tenantId).toBe(TENANT);
      expect(picked?.repository).toBe(repo);
    }
  });

  it('evaluate SQL is tenant-predicated + parameterized, no sql.raw', async () => {
    const calls: Array<{ text: string; params?: unknown[] }> = [];
    const db = {
      withTenant: async (_t: string, fn: any) =>
        fn({
          query: async (text: string, params?: unknown[]) => {
            calls.push({ text, params });
            return [];
          },
        }),
    };
    const repo = new DispatchCancelDrizzleRepository(db as never);
    await repo.evaluateDispatches(TENANT, 'ord-1');
    expect(calls[0].text).toContain('tenant_id = $1');
    expect(calls[0].text).toContain('"orderId" = $2');
    expect(calls[0].params).toEqual([TENANT, 'ord-1', ['CANCELLED']]);
    expect(calls[0].text).not.toContain('ord-1');
  });
});
