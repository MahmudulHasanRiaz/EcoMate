import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StoresProductSyncDrizzleRepository } from '../stores-product-sync-drizzle.repository';

/**
 * Packet32-A unit: management repo SQL discipline (tenant
 * predicate $1 on every leg, atomic jsonb bumps, ILIKE
 * escaping, no raw/secret). Golden proof:
 * packet32a-import-management.golden.spec.ts (DEC-22).
 */
const TENANT = '11111111-2222-4333-8444-555555555555';

function fakeRepo() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const repo = new StoresProductSyncDrizzleRepository({
    withTenant: async (
      _tenantId: string,
      fn: (tx: { query: (sql: string, params: unknown[]) => Promise<unknown[]> }) => Promise<unknown>,
    ) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return [];
        },
      }),
  } as never);
  return { repo, calls };
}

describe('packet32-A management repository', () => {
  it('every leg binds tenant_id = $1 first', async () => {
    const { repo, calls } = fakeRepo();
    await repo.importLastStartedAt(TENANT, 'store-1');
    await repo.catalogAnnotateRows(TENANT, 'store-1', ['e1'], ['SKU'], ['word']);
    await repo.importLinkTargetIds(TENANT, ['p1']);
    await repo.importIdempotentRunId(TENANT, 'store-1', 'k');
    await repo.syncRunById(TENANT, 'run-1');
    await repo.failedImportExternalIds(TENANT, ['child-1']);
    await repo.bumpImageJobsTotal(TENANT, 'run-1', 1);
    await repo.bumpImportSummary(TENANT, 'run-1', {
      variantsImported: 1, categoriesCreated: 0, categoriesReused: 0,
    });
    expect(calls.length).toBeGreaterThanOrEqual(10);
    for (const c of calls) {
      expect(c.params[0]).toBe(TENANT);
      expect(c.sql).toMatch(/tenant_id = \$1/);
    }
  });

  it('annotate escapes ILIKE wildcards in bound patterns', async () => {
    const { repo, calls } = fakeRepo();
    await repo.catalogAnnotateRows(TENANT, 's', [], [], ['100%', 'a_b', 'c\\d']);
    const ilike = calls.find((c) => c.sql.includes('ILIKE'));
    expect(ilike?.params[1]).toEqual(['%100\\%%', '%a\\_b%', '%c\\\\d%']);
  });

  it('bumps are single atomic jsonb updates, no read-modify-write', async () => {
    const { repo, calls } = fakeRepo();
    await repo.bumpImageJobsTotal(TENANT, 'run-1', 3);
    await repo.bumpImportSummary(TENANT, 'run-1', {
      variantsImported: 1, categoriesCreated: 2, categoriesReused: 3,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toMatch(/jsonb_set/);
    expect(calls[1].sql).toMatch(/jsonb_build_object/);
    for (const c of calls) expect(c.sql).not.toMatch(/^\s*SELECT/);
  });

  it('empty inputs short-circuit without a query', async () => {
    const { repo, calls } = fakeRepo();
    expect(await repo.importLinkTargetIds(TENANT, [])).toEqual([]);
    expect(await repo.failedImportExternalIds(TENANT, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('source discipline: no sql.raw/db.query/new Pool/secret columns', () => {
    const source = readFileSync(
      join(__dirname, '..', 'stores-product-sync-drizzle.repository.ts'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(source).not.toMatch(/sql\.raw/);
    expect(source).not.toMatch(/db\.query/);
    expect(source).not.toMatch(/new Pool/);
    expect(source).not.toMatch(/StoreCredential/);
    expect(source).not.toMatch(/secret|token|password/i);
  });

  it('service + processor wire management legs dual-path', () => {
    const svc = readFileSync(
      join(__dirname, '..', 'sync', 'store-product-import.service.ts'),
      'utf8',
    );
    for (const leg of [
      'importLastStartedAt', 'catalogAnnotateRows', 'categoryExists',
      'importLinkTargetIds', 'importIdempotentRunId', 'syncRunById',
      'failedImportExternalIds', 'setSyncRunTotalCount',
      'bumpImageJobsTotal', 'bumpImportSummary',
    ]) {
      expect(svc).toMatch(new RegExp(`repository\\s*\\.\\s*${leg}`));
    }
    const proc = readFileSync(
      join(__dirname, '..', 'sync', 'store-product-import.processor.ts'),
      'utf8',
    );
    expect(proc).toContain('repository.setProductImages');
  });
});
