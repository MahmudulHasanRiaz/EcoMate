import { requireTenant } from './tenant-context';
import type { TenantPrismaManager } from './tenant-prisma.manager';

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
      // promise-likeness (`then`) on injected providers during
      // instantiation, and Node/util inspect symbols. Outside a
      // tenant context these threw and crash-looped boot once
      // DEFAULT_TENANT_ID became fail-closed in production.
      if (
        typeof property === 'symbol' ||
        property === 'then' ||
        property === 'catch' ||
        property === 'finally'
      ) {
        return undefined;
      }

      const client = manager.getClient(resolveTenantId()) as any;
      const value = client[property];
      return typeof value === 'function' ? value.bind(client) : value;
    },
  });
}
