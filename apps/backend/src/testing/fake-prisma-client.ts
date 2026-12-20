/**
 * Prisma-free test doubles (Prisma removal chunk B).
 *
 * Production services no longer call Prisma delegates: they talk SQL
 * through DatabaseService / pinned Drizzle repositories, and the
 * injected PrismaService is only a legacy constructor seam (returned
 * unchanged by the pinned-client helpers when no DatabaseService is
 * wired, which is how unit-spec delegate mocks keep working).
 *
 * Two doubles live here:
 *
 * 1. `createThrowingPrismaFake` — for specs that construct a real
 *    PrismaClient only to pass it into a service that is already
 *    DatabaseService-backed (most golden twin-path specs). Any
 *    delegate / $transaction / raw access throws immediately, so a
 *    spec that secretly still needs the Prisma leg fails loudly with
 *    the accessed property named instead of silently passing against
 *    a real client. `$disconnect`/`$connect` are no-ops so existing
 *    afterAll cleanup keeps working unchanged.
 *
 * 2. `createPrismaServiceMock` — jest-mock factory shape for unit
 *    specs, centralising the `$transaction(cb) -> cb(mock)` passthrough
 *    that specs currently hand-roll. It does NOT remove the
 *    `provide: PrismaService` token: that token is the constructor
 *    injection key, so it can only go when the runtime constructors
 *    drop the PrismaService parameter (runtime chunk, not specs).
 */

/** Structural stand-in for the old PrismaClient type in specs. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FakePrismaClient = Record<string, any> & {
  $disconnect(): Promise<void>;
  $connect(): Promise<void>;
};

// Framework / inspection probes must never throw: Nest checks
// promise-likeness and lifecycle hooks on providers, jest and
// util.inspect probe toJSON/inspect when printing failures.
const PROBES = new Set([
  'then',
  'catch',
  'finally',
  'inspect',
  'toJSON',
  '$$typeof',
  '__esModule',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
]);

export function createThrowingPrismaFake(
  label = 'golden spec',
): FakePrismaClient {
  const target: Record<string, unknown> = {
    $disconnect: async (): Promise<void> => undefined,
    $connect: async (): Promise<void> => undefined,
  };
  return new Proxy(target, {
    get(object, property, receiver) {
      if (property in object) {
        return Reflect.get(object, property, receiver);
      }
      if (typeof property === 'symbol' || PROBES.has(property)) {
        return undefined;
      }
      throw new Error(
        `Prisma client removed (${label}): "${String(property)}" was ` +
          'accessed on the throwing fake. The service under test must ' +
          'use DatabaseService / its pinned Drizzle repository; if this ' +
          'spec still needs a real delegate leg, convert it to ' +
          'createGoldenDelegateClient (testing/golden-delegate-client) ' +
          'instead of resurrecting PrismaClient.',
      );
    },
  }) as FakePrismaClient;
}

/**
 * Unit-spec PrismaService mock: caller-supplied delegate mocks plus
 * the standard $transaction passthrough (callback receives the mock
 * itself, array form resolves all). Specs that assert on tx delegates
 * keep observing the same mock objects.
 */
export function createPrismaServiceMock<T extends Record<string, unknown>>(
  delegates: T = {} as T,
): T & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction: (arg: any, options?: unknown) => Promise<any>;
  $disconnect(): Promise<void>;
  $connect(): Promise<void>;
} {
  const mock = {
    ...delegates,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    $transaction: async (arg: any): Promise<any> =>
      typeof arg === 'function' ? arg(mock) : Promise.all(arg),
    $disconnect: async (): Promise<void> => undefined,
    $connect: async (): Promise<void> => undefined,
  };
  return mock;
}
