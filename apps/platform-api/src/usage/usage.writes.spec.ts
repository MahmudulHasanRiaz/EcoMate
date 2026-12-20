import {
  USAGE_WRITES_CLOSURE,
  runUsageWrite,
  usageWritesEnabled,
} from './usage.writes.drizzle';

/** usage.writes unit proof (P5-C): flag + identity fail-closed. */
describe('usageWritesEnabled (fail-to-Prisma)', () => {
  const flags = (known: string[], enabled: boolean) =>
    ({
      snapshot: () => known.map((key) => ({ key })),
      isEnabled: () => enabled,
    }) as never;

  it('is off without deps / before registration / flag off', () => {
    expect(usageWritesEnabled({})).toBe(false);
    expect(
      usageWritesEnabled({
        platformDb: {} as never,
        closureFlags: flags([], true),
      }),
    ).toBe(false);
    expect(
      usageWritesEnabled({
        platformDb: {} as never,
        closureFlags: flags([USAGE_WRITES_CLOSURE], false),
      }),
    ).toBe(false);
    expect(
      usageWritesEnabled({
        platformDb: {} as never,
        closureFlags: flags([USAGE_WRITES_CLOSURE], true),
      }),
    ).toBe(true);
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
