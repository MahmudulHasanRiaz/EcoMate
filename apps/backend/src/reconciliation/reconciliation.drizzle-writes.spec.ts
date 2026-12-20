import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import { ReconciliationDrizzleRepository } from './reconciliation-drizzle.repository';

/**
 * Dual-path write tests (packet20g, 'reconciliation.writes').
 * Run-finish legs only; advisory-lock create tx + per-row stock
 * apply stay Prisma pinned. Service wiring is exercised via the
 * golden spec's repository equivalence + apply spec suite.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

function makeRepo(rows: Record<string, unknown>[]) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return rows;
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never, opts?: unknown) => {
      expect(opts).toEqual({ accessMode: 'read-write', operationClass: 'write' });
      return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
    }),
  };
  return { repo: new ReconciliationDrizzleRepository(database as never), calls };
}

describe('reconciliation.writes (packet20g)', () => {
  it('finishRun COMPLETED: tenant $1, AS alias, jsonb result', async () => {
    const { repo, calls } = makeRepo([
      {
        tenantId: TENANT_ID,
        id: 'run-1',
        performedBy: 'boss',
        backupId: 'bk-1',
        appliedCount: 2,
        skippedCount: 1,
        result: { applied: ['a'] },
        status: 'COMPLETED',
        createdAt: new Date('2026-12-17T09:00:00.000Z'),
        finishedAt: new Date('2026-12-17T10:00:00.000Z'),
      },
    ]);
    const out = await inTenant(() =>
      repo.finishRun(TENANT_ID, 'run-1', {
        status: 'COMPLETED',
        appliedCount: 2,
        skippedCount: 1,
        result: { applied: ['a'] },
      }),
    );
    expect(calls[0].text).toContain('UPDATE "ReconciliationRun" AS rr');
    expect(calls[0].text).toContain('rr.tenant_id = $1');
    expect(calls[0].params).toEqual([
      TENANT_ID,
      'run-1',
      'COMPLETED',
      2,
      1,
      JSON.stringify({ applied: ['a'] }),
    ]);
    expect(out.status).toBe('COMPLETED');
    expect(out.finishedAt).toBeInstanceOf(Date);
  });

  it('missing run -> P2025; 23503 -> P2003', async () => {
    const { repo } = makeRepo([]);
    await expect(
      repo.finishRun(TENANT_ID, 'nope', {
        status: 'FAILED',
        appliedCount: 0,
        skippedCount: 0,
        result: {},
      }),
    ).rejects.toMatchObject({ code: 'P2025' });

    const database = {
      withTenant: jest.fn(async (_t: string, fn: never) =>
        (fn as (tx: unknown) => Promise<unknown>)({
          query: async () => {
            throw Object.assign(new Error('fk'), { code: '23503' });
          },
        }),
      ),
    };
    const repo2 = new ReconciliationDrizzleRepository(database as never);
    await expect(
      repo2.finishRun(TENANT_ID, 'run-1', {
        status: 'FAILED',
        appliedCount: 0,
        skippedCount: 0,
        result: {},
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('flags service accepts the writes key shape (registry injected)', () => {
    const flags = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'reconciliation.writes',
      } as NodeJS.ProcessEnv,
      registry: {
        'reconciliation.writes': {
          owner: 'drizzle-migration',
          description: 't',
          expiry: 't',
        },
      } as never,
      auditLog: () => {},
      warnLog: () => {},
    });
    expect(
      flags.isClosureEnabled('reconciliation.writes' as never, TENANT_ID),
    ).toBe(true);
  });
});
