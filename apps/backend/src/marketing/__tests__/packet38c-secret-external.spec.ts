import { attachSqlFake, withSqlWriteFallback } from './sql-fake';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  MarketingSecretDrizzleRepository,
  marketingDrizzleOAuthSecret,
  marketingDrizzleWebhookSecret,
} from '../marketing-secret-drizzle.repository';
import { gatewaysDrizzlePgwClaim } from '../../gateways/pgw-claim-drizzle.repository';
import { MarketingPlatformsService } from '../marketing-platforms.service';

/**
 * Packet38-C unit: selector fail-to-Prisma semantics for
 * 'marketing.oauth-secret', 'marketing.webhook-secret',
 * 'gateways.pgw-claim' (flags OFF in prod, registry/env
 * coordinator-owned).
 */
const KEYS = [
  'marketing.oauth-secret',
  'marketing.webhook-secret',
  'gateways.pgw-claim',
];
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: Object.fromEntries(
      KEYS.map((k) => [
        k,
        { owner: 'drizzle-migration', description: 't', expiry: 't' },
      ]),
    ) as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const TENANT = '11111111-1111-4111-8111-111111111111';
const repo = new MarketingSecretDrizzleRepository({
  withTenant: jest.fn(),
} as never);


describe('packet38-C selectors', () => {
  it('flag OFF still selects SQL selects SQL even in tenant context', async () => {
    await runWithTenant({ tenantId: TENANT, slug: 't' }, async () => {
      expect(marketingDrizzleOAuthSecret(flags(false), repo)).not.toBeNull();
      expect(marketingDrizzleWebhookSecret(flags(false), repo)).not.toBeNull();
      expect(
        gatewaysDrizzlePgwClaim(flags(false), repo as never),
      ).not.toBeNull();
    });
  });

  it('context-less throws (no Prisma fallback)', () => {
    expect(() => marketingDrizzleOAuthSecret(flags(true), repo)).toThrow(/Tenant context/);
    expect(() => marketingDrizzleWebhookSecret(flags(true), repo)).toThrow(/Tenant context/);
    expect(() => gatewaysDrizzlePgwClaim(flags(true), repo as never)).toThrow(/Tenant context/);
  });

  it('flag ON + tenant selects repository; unwired throws', async () => {
    await runWithTenant({ tenantId: TENANT, slug: 't' }, async () => {
      expect(
        marketingDrizzleOAuthSecret(flags(true), repo)?.tenantId,
      ).toBe(TENANT);
      expect(() =>
        marketingDrizzleOAuthSecret(flags(true), undefined),
      ).toThrow('refusing to silently fall back to Prisma');
      expect(() =>
        gatewaysDrizzlePgwClaim(flags(true), undefined),
      ).toThrow('gateways.pgw-claim');
    });
  });

  it('context-less ensureDefaults throws (no Prisma fallback)', async () => {
    const upsert = jest.fn(async () => ({}));
    const svc = new MarketingPlatformsService(
      { marketingPlatform: { upsert } } as never,
      undefined,
      flags(true));
    await expect(svc.ensureDefaults()).rejects.toThrow(/Tenant context/);
    expect(upsert).not.toHaveBeenCalled();
  });
});
