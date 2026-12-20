import { attachSqlFake, installTenantContext } from './sql-fake';
import {
  assertAttributionFeature,
  attributionFeatureFor,
  hasAttributionFeature,
} from '../marketing-attribution-features';
import { MarketingConnectionsService } from '../marketing-connections.service';
import { MarketingSyncService } from '../marketing-sync.service';

/**
 * Per-provider Marketing Attribution micros (packaging slice C):
 * facebook/meta → attribution_meta, google_ads/google →
 * attribution_google, tiktok → attribution_tiktok. Connect + sync
 * are gated per provider; reads/disconnect/history are not.
 */
installTenantContext();

describe('attribution provider feature mapping', () => {
  it('maps every provider slug and alias to its micro key', () => {
    expect(attributionFeatureFor('facebook')).toBe('attribution_meta');
    expect(attributionFeatureFor('meta')).toBe('attribution_meta');
    expect(attributionFeatureFor('google_ads')).toBe('attribution_google');
    expect(attributionFeatureFor('google')).toBe('attribution_google');
    expect(attributionFeatureFor('tiktok')).toBe('attribution_tiktok');
    expect(attributionFeatureFor('linkedin')).toBeNull();
    expect(attributionFeatureFor(null)).toBeNull();
  });

  it('fails closed without entitlements, per provider', () => {
    expect(hasAttributionFeature(undefined, 'facebook')).toBe(false);
    const ent = { canUse: (k: string) => k === 'attribution_google' };
    expect(hasAttributionFeature(ent, 'google_ads')).toBe(true);
    expect(hasAttributionFeature(ent, 'facebook')).toBe(false);
    expect(() => assertAttributionFeature(ent, 'tiktok')).toThrow(
      /attribution_tiktok/,
    );
    expect(() => assertAttributionFeature(ent, 'google')).not.toThrow();
    // No micro key = not gated here (linkedin has no adapter either).
    expect(() => assertAttributionFeature(undefined, 'linkedin')).not.toThrow();
  });
});

describe('manual connect gate', () => {
  function makeConnections(features: string[]) {
    const prisma: any = {
      marketingPlatform: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'plat-tt', slug: 'tiktok', name: 'TikTok' }),
      },
      marketingConnection: { create: jest.fn() },
      marketingAuditLog: { create: jest.fn() },
    };
    const svc = new MarketingConnectionsService( attachSqlFake(prisma) as never,
      { encrypt: (v: string) => `enc:${v}` } as any,
      { ensureDefaults: jest.fn().mockResolvedValue(undefined) } as any,
      { hasAdapter: () => true, getAdapter: jest.fn() } as any,
      undefined,
      { canUse: (k: string) => features.includes(k) } as any, attachSqlFake(prisma) as never);
    return { svc, prisma };
  }

  it('denies manual connect without the provider micro before token validation', async () => {
    const { svc, prisma } = makeConnections(['attribution_meta']);
    await expect(
      svc.create({ provider: 'tiktok', accessToken: 'tok' } as any),
    ).rejects.toThrow(/attribution_tiktok/);
    expect(prisma.marketingConnection.create).not.toHaveBeenCalled();
  });
});

describe('sync gate', () => {
  function makeSync(features: string[]) {
    const prisma: any = {
      adAccount: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'acct-1',
          connection: {
            id: 'conn-1',
            status: 'connected',
            platform: { slug: 'google_ads' },
          },
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const svc = new MarketingSyncService( attachSqlFake(prisma) as never,
      {} as any,
      { providerSlug: 'facebook' } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      { canUse: (k: string) => features.includes(k) } as any, attachSqlFake(prisma) as never);
    return svc;
  }

  it('pauses sync (skipped, data kept) without the provider micro', async () => {
    const svc = makeSync(['attribution_meta']);
    const result = await svc.syncAdAccount('acct-1');
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('attribution_google');
  });
});
