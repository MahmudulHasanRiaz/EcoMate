import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { HrDrizzleRepository, selectHrReads } from '../hr-drizzle.repository';
import { selectCachePurgeReads } from '../../cache-purge/cache-purge-drizzle.repository';

/** Packet27-A selector unit tests (flag OFF default = Prisma). */
describe('packet27a read selectors', () => {
  const repo = new HrDrizzleRepository({
    withTenant: jest.fn(),
  } as never);
  const flagsOn = { isClosureEnabled: jest.fn().mockReturnValue(true) };
  const flagsOff = { isClosureEnabled: jest.fn().mockReturnValue(false) };



  it('hr.reads: enabled + wired -> repository + tenant', () => {
    expect(selectHrReads(flagsOn as never, repo, 't1')).toEqual({
      repository: repo,
      tenantId: 't1',
    });
    // SQL-only selector: flag no longer consulted.
    expect(flagsOn.isClosureEnabled).not.toHaveBeenCalled();
  });

  it('hr.reads: enabled but unwired throws (no silent fallback)', () => {
    expect(() => selectHrReads(flagsOn as never, undefined, 't1')).toThrow(
      'not wired into HrModule',
    );
  });

  it('cache-purge.reads: same selection contract', () => {
    const cacheRepo = { getSettingValue: jest.fn() };
    expect(selectCachePurgeReads(undefined, cacheRepo as never, 't1')).toEqual({
      repository: cacheRepo,
      tenantId: 't1',
    });
    expect(selectCachePurgeReads(flagsOff as never, cacheRepo as never, 't1')).toEqual({
      repository: cacheRepo,
      tenantId: 't1',
    });
    expect(selectCachePurgeReads(flagsOn as never, cacheRepo as never, 't1')).toEqual({
      repository: cacheRepo,
      tenantId: 't1',
    });
    expect(() => selectCachePurgeReads(flagsOn as never, undefined, 't1')).toThrow(
      'not wired into CachePurgeModule',
    );
  });
});
