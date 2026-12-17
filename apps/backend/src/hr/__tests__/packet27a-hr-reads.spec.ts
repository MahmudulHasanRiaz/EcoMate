import { HrDrizzleRepository, selectHrReads } from '../hr-drizzle.repository';
import { selectCachePurgeReads } from '../../cache-purge/cache-purge-drizzle.repository';

/** Packet27-A selector unit tests (flag OFF default = Prisma). */
describe('packet27a read selectors', () => {
  const repo = new HrDrizzleRepository({
    withTenant: jest.fn(),
  } as never);
  const flagsOn = { isClosureEnabled: jest.fn().mockReturnValue(true) };
  const flagsOff = { isClosureEnabled: jest.fn().mockReturnValue(false) };

  it('hr.reads: off / unwired / no tenant -> null (Prisma path)', () => {
    expect(selectHrReads(undefined, repo, 't1')).toBeNull();
    expect(selectHrReads(flagsOff as never, repo, 't1')).toBeNull();
    expect(selectHrReads(flagsOn as never, repo, undefined)).toBeNull();
  });

  it('hr.reads: enabled + wired -> repository + tenant', () => {
    expect(selectHrReads(flagsOn as never, repo, 't1')).toEqual({
      repository: repo,
      tenantId: 't1',
    });
    expect(flagsOn.isClosureEnabled).toHaveBeenCalledWith('hr.reads', 't1');
  });

  it('hr.reads: enabled but unwired throws (no silent fallback)', () => {
    expect(() => selectHrReads(flagsOn as never, undefined, 't1')).toThrow(
      'not wired into HrModule',
    );
  });

  it('cache-purge.reads: same selection contract', () => {
    const cacheRepo = { getSettingValue: jest.fn() };
    expect(selectCachePurgeReads(undefined, cacheRepo as never, 't1')).toBeNull();
    expect(selectCachePurgeReads(flagsOff as never, cacheRepo as never, 't1')).toBeNull();
    expect(selectCachePurgeReads(flagsOn as never, cacheRepo as never, 't1')).toEqual({
      repository: cacheRepo,
      tenantId: 't1',
    });
    expect(() => selectCachePurgeReads(flagsOn as never, undefined, 't1')).toThrow(
      'not wired into CachePurgeModule',
    );
  });
});
