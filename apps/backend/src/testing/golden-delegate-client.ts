/**
 * pg-backed delegate client for golden specs (Prisma removal chunk B).
 *
 * Golden specs that still call delegates directly on their per-tenant
 * PrismaClient (seed / assert / cleanup, or a pinned $transaction leg)
 * relied on the pool's `-c app.tenant_id=<id>` GUC for tenant binding:
 * calls often run outside any async tenant context.
 *
 * `createGoldenDelegateClient(db, tenant_id)` returns the same delegate
 * surface backed by the lane-D pinned SQL client (242-model metadata,
 * parameterized SQL on DatabaseService.withTenant — RLS FORCE plus an
 * explicit tenant_id predicate), with every call wrapped in
 * runWithTenant({ tenantId }) so the binding the pool GUC used to
 * provide is preserved exactly, per client instance.
 *
 * Caveats (why conversion is per-file, proven by running the golden):
 *  - Golden schema SQL creates a subset of columns; a delegate
 *    create/update whose lane-D insert writes a column/default the
 *    subset schema lacks will fail where Prisma (which only sent the
 *    fields it was given plus client-side defaults) succeeded.
 *  - Returned row shape is lane-D's Prisma-shaped row, not Prisma's:
 *    Decimal/Date/Json mapping follows the pinned-client contract.
 *  - $transaction array form: lane-D resolves the already-created
 *    promises; callback form runs in ONE withTenant transaction.
 */
import { laneDPinned } from '../common/lane-d-pinned-drizzle.repository';
import type { DatabaseService } from '../database/database.service';
import { runWithTenant } from '../tenancy/tenant-context';
import type { FakePrismaClient } from './fake-prisma-client';

const PROBES = new Set([
  'then',
  'catch',
  'finally',
  'inspect',
  'toJSON',
  '$$typeof',
  '__esModule',
]);

export function createGoldenDelegateClient(
  database: DatabaseService,
  tenantId: string,
): FakePrismaClient {
  const client = laneDPinned(database, undefined) as Record<
    string,
    unknown
  >;
  const inTenant = <T>(fn: () => T): T =>
    runWithTenant({ tenantId, slug: 'golden' }, fn);

  return new Proxy(
    {
      $disconnect: async (): Promise<void> => undefined,
      $connect: async (): Promise<void> => undefined,
    } as Record<string, unknown>,
    {
      get(object, property, receiver) {
        if (property in object) {
          return Reflect.get(object, property, receiver);
        }
        if (typeof property === 'symbol' || PROBES.has(property)) {
          return undefined;
        }
        const value = client[property];
        if (typeof value === 'function') {
          // $transaction / $queryRaw / $executeRaw / rawQuery / ...
          return (...args: unknown[]) =>
            inTenant(() =>
              (value as (...a: unknown[]) => unknown)(...args),
            );
        }
        if (value && typeof value === 'object') {
          // Model delegate: wrap each method in the bound tenant.
          return new Proxy(value as Record<string, unknown>, {
            get(delegate, method) {
              if (typeof method === 'symbol') return undefined;
              const fn = delegate[method];
              if (typeof fn !== 'function') return fn;
              return (...args: unknown[]) =>
                inTenant(() =>
                  (fn as (...a: unknown[]) => unknown).apply(
                    delegate,
                    args,
                  ),
                );
            },
          });
        }
        return value;
      },
    },
  ) as FakePrismaClient;
}
