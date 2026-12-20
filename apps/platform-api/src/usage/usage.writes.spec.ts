import {
  USAGE_WRITES_CLOSURE,
  runUsageWrite,
  usageWritesEnabled,
} from './usage.writes.drizzle';

/** usage.writes unit proof (P5-C): flag + identity fail-closed. */
describe('usageWritesEnabled (SQL-only: platformDb presence)', () => {
  it('is off without platformDb, on with it (closure flags removed)', () => {
    expect(usageWritesEnabled({})).toBe(false);
    expect(usageWritesEnabled({ platformDb: {} as never })).toBe(true);
  });
});

describe('runUsageWrite identity', () => {
  it('fails closed without an operator actor with role', () => {
    const deps = { platformDb: {} as never, closureFlags: {} as never };
    const audit = { action: 'x', entity: 'Y', entityId: null };
    expect(() => runUsageWrite(deps, undefined, audit, async () => 1)).toThrow(
      'Operator identity with role is required for this write',
    );
  });
});
