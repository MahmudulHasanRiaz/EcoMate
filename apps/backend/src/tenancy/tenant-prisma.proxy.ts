import { requireTenant } from './tenant-context';
import type { TenantPrismaManager } from './tenant-prisma.manager';

const FRAMEWORK_PROBES = new Set([
  // Promise-likeness (Nest instantiation)
  'then',
  'catch',
  'finally',
  // Nest lifecycle hooks (boot/shutdown, all providers)
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
  // Node/util/serialization probes
  'inspect',
  'toJSON',
  '$$typeof',
  '__esModule',
]);

/**
 * Forward every member the target does not own (model delegates,
 * $transaction, $queryRaw/$executeRaw(+Unsafe)) to the current
 * tenant's client from TenantPrismaManager — since chunk D a Lane-D
 * pinned client over the shared DatabaseService pool (tx-local
 * app.tenant_id GUC), not a PrismaClient. Target-owned members
 * (rawQuery/rawSystemQuery/isRestoreWriteBlocked/$connect/
 * $disconnect/lifecycle) never resolve a tenant.
 */
export function createTenantPrismaProxy<T extends object>(
  target: T,
  manager: Pick<TenantPrismaManager, 'getClient'>,
  resolveTenantId: () => string = () => requireTenant().tenantId,
): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (property in object) {
        return Reflect.get(object, property, receiver);
      }
      // Framework probes must never resolve a tenant: Nest checks
      // promise-likeness (`then`) during instantiation and lifecycle
      // hooks (hasOnAppBootstrapHook etc.) on every provider at
      // boot/shutdown; Node/util probes symbols/inspect/toJSON.
      // PrismaService only implements onModuleInit/onModuleDestroy,
      // so the other hooks are absent from the target — outside a
      // tenant context these threw and crash-looped boot once
      // DEFAULT_TENANT_ID became fail-closed in production.
      if (typeof property === 'symbol' || FRAMEWORK_PROBES.has(property)) {
        return undefined;
      }

      const client = manager.getClient(resolveTenantId()) as any;
      const value = client[property];
      return typeof value === 'function' ? value.bind(client) : value;
    },
  });
}
