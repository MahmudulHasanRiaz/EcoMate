import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { GatewayConfigController } from '../gateway-config.controller';

/**
 * packet15-I: 'gateways.reads' flips admin config reads only.
 * Credential VALUES are never selected (keys computed in SQL);
 * public findAll stays Prisma even when enabled; payment-form
 * flips only under packet49-C 'gateways.payment-form-presence'.
 */
const TENANT = '11111111-2222-4333-8444-555555555555';
const D = new Date('2026-12-01T10:00:00.000Z');
const gatewayRow = {
  tenantId: TENANT, id: 'g1', code: 'bkash_pgw', name: 'bKash PGW',
  type: 'api', paymentOptionType: 'FULL_PAYMENT', enabled: true,
  mode: 'production', phoneNumber: null, accountId: null, sortOrder: 7,
  staffAutoVerifiedOverride: null, editAllowedOverride: null,
  showOnStorefront: true, showOnAdmin: true, showOnPos: true,
  logoUrl: null, createdAt: D, updatedAt: D,
  credentialKeys: ['appKey', 'appSecret'],
  option_tenantId: TENANT, option_id: 'o1', option_type: 'FULL_PAYMENT',
  option_name: 'Full Payment', option_description: null,
  option_enabled: true, option_sortOrder: 1,
  option_createdAt: D, option_updatedAt: D,
};

function make(enabled: boolean) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const database: any = {
    withTenant: async (_t: string, fn: any) =>
      fn({
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes('FROM "PaymentGateway"')) return [gatewayRow];
          return [];
        },
      }),
  };
  const prisma: any = {
    paymentGateway: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    paymentOption: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn() },
    productPaymentOption: { findMany: jest.fn().mockResolvedValue([]) },
    bankAccount: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const flags = new ClosureFlagsService({
    env: enabled
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'gateways.reads' }
      : {},
  });
  const controller = new GatewayConfigController(
    prisma, undefined, database, flags,
  );
  return { controller, prisma, queries };
}
const run = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT } as any, fn);

describe('gateways.reads dual-path', () => {
  it('flag off: Prisma path for admin list', async () => {
    const { controller, prisma, queries } = make(false);
    await run(() => controller.findAllAdmin());
    expect(prisma.paymentGateway.findMany).toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  it('flag on: admin list carries credentialKeys, never values/secrets in SQL select', async () => {
    const { controller, prisma, queries } = make(true);
    const res: any = await run(() => controller.findAllAdmin());
    expect(prisma.paymentGateway.findMany).not.toHaveBeenCalled();
    expect(res[0].credentialKeys).toEqual(['appKey', 'appSecret']);
    expect(res[0]).not.toHaveProperty('credentials');
    expect(JSON.stringify(res)).not.toContain('secret-value');
    for (const q of queries) {
      // credentials may only appear inside the jsonb_each key filter
      const stripped = q.sql.replace(/jsonb_each\([^)]*\)/g, '').replace(/COALESCE\([^)]*credentials[^)]*\)/g, '');
      expect(stripped).not.toContain('credentials');
      expect(q.sql).toContain('tenant_id = $1');
      expect(q.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    }
  });

  it('flag on: public findAll + payment-form stay Prisma under reads flag (exclusion)', async () => {
    const { controller, prisma } = make(true);
    await run(() => controller.findAll());
    await run(() => controller.findAllForPaymentForm());
    expect(prisma.paymentGateway.findMany).toHaveBeenCalledTimes(2);
  });
});
