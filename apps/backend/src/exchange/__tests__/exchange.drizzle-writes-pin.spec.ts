import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ExchangeService } from '../exchange.service';

/**
 * Packet18-B pin: exchange has ZERO safe write sites.
 * createFromOrder is one settlement + stock + refund/payment
 * transaction; no 'exchange.writes' closure exists, so even a
 * hypothetical writes flag (injected registry) must not route
 * any part of it to the Drizzle pool.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
installTenantContext(TENANT_ID);

describe('exchange writes pin (packet18-B)', () => {
  it('createFromOrder stays Prisma even with a hypothetical writes flag on', async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(),
    };
    const queries: string[] = [];
    const withTenant = jest.fn(async (_t: string, fn: any) =>
      fn({ query: async (sql: string) => { queries.push(sql); return []; } }),
    );
    const flags = new ClosureFlagsService({
      env: {
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'exchange.writes',
      } as NodeJS.ProcessEnv,
      registry: {
        'exchange.writes': { owner: 'd', description: 't', expiry: 't' },
      } as never,
      auditLog: () => {},
      warnLog: () => {},
    });
    const svc = new ExchangeService(
      attachSqlFake(prisma) as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { withTenant } as never,
      flags,
    );
    await expect(
      runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, () =>
        svc.createFromOrder(
          'order-1',
          { items: [{ productId: 'p1', quantity: 1, price: 100 }] } as never,
          { userId: 'u1', email: 'u@example.com' },
        ),
      ),
    ).rejects.toThrow(NotFoundException);
    // SQL-only now: pre-read goes through DatabaseService tx,
    // hypothetical 'exchange.writes' flag changes nothing.
    expect(queries.some((sql) => sql.includes('FROM "Order"'))).toBe(true);
    expect(withTenant).toHaveBeenCalled();
  });
});
