import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
/**
 * Shopify credential writer — StoresService level (roadmap
 * 2026-12-05).
 *
 * - `onModuleInit` wires the provider's `setCredentialWriter` through
 *   the registry to `persistRotatedShopifyTokens` (one-directional:
   * StoresService → registry → provider, no cycle).
 * - `persistRotatedShopifyTokens` merges the rotated pair into the
 *   store's latest credential payload and appends a NEW StoreCredential
 *   row — shop/clientId/clientSecret/webhookSecret preserved, tokens
 *   overwritten, payload encrypted at rest (never plaintext), and the
 *   plaintext never returned.
 * - Non-Shopify stores are a no-op (the writer is Shopify's alone).
 */
import { StoresService } from '../stores.service';
import { ShopifyProvider } from '../providers/shopify.provider';

const encryption: any = {
  encrypt: jest.fn((s: string) => `enc:${s}`),
  decrypt: jest.fn((s: string) => String(s).replace(/^enc:/, '')),
};

function buildPrisma(storeRow: any) {
  const credRows: any[] = [];
  const store = { ...storeRow };
  const prisma: any = {
    credRows,
    store: {
      findFirst: jest.fn(async ({ where }: any = {}) =>
        where?.id === store.id ? { ...store } : null,
      ),
      findUnique: jest.fn(async () => ({ ...store })),
      create: jest.fn(async ({ data }: any) => {
        Object.assign(store, data);
        return { ...store };
      }),
      update: jest.fn(async ({ data }: any) => {
        Object.assign(store, data);
        return { ...store };
      }),
    },
    storeCredential: {
      findFirst: jest.fn(async () => credRows[credRows.length - 1] ?? null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `cred-${credRows.length}`, rotatedAt: new Date(), ...data };
        credRows.push(row);
        return row;
      }),
    },
    storeHealthCheck: { create: jest.fn(async () => ({})) },
  };
  return prisma;
}

function decryptRow(row: any): Record<string, unknown> {
  return JSON.parse(String(row.credentialsEnc).replace(/^enc:/, ''));
}

const SHOP_STORE = {
  id: 'store-shopify-rot',
  kind: 'SHOPIFY',
  status: 'CONNECTED',
  settings: {},
};

const SEED_SECRETS = {
  shop: 'rotation-test.myshopify.com',
  clientId: 'client-id',
  clientSecret: 'client-secret',
  webhookSecret: 'wh_old_secret',
  oauthAccessToken: 'stale-access-token',
  oauthRefreshToken: 'original-refresh-token',
  oauthAccessTokenExpiresAt: '2026-12-05T00:00:00.000Z',
};

describe('Shopify credential writer (rotated pair persistence)', () => {
  function buildWired() {
    const prisma = buildPrisma(SHOP_STORE);
    prisma.credRows.push({
      id: 'cred-0',
      rotatedAt: new Date(),
      credentialsEnc: `enc:${JSON.stringify(SEED_SECRETS)}`,
    });
    const shopifyProvider = new ShopifyProvider();
    const registry: any = {
      providerFor: jest.fn(() => shopifyProvider),
      providerBySlug: jest.fn(() => shopifyProvider),
    };
    const enc = {
      encrypt: jest.fn((s: string) => `enc:${s}`),
      decrypt: jest.fn((s: string) => String(s).replace(/^enc:/, '')),
    };
    const svc = new StoresService(enc as any, registry as any, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
    return { prisma, svc, shopifyProvider, encryption: enc };
  }

  it('onModuleInit wires the provider writer to persistRotatedShopifyTokens', async () => {
    const { prisma, svc, shopifyProvider } = buildWired();
    svc.onModuleInit();

    // Simulate the provider finishing a rotation and calling its writer.
    const captured = (shopifyProvider as any).credentialWriter as
      | ((store: { id: string }, rotated: Record<string, string>) => Promise<void>)
      | undefined;
    expect(typeof captured).toBe('function');
    await captured!({ id: 'store-shopify-rot' }, {
      oauthAccessToken: 'rotated-access',
      oauthRefreshToken: 'rotated-refresh',
      oauthAccessTokenExpiresAt: '2026-12-05T01:00:00.000Z',
    });

    expect(prisma.storeCredential.create).toHaveBeenCalledTimes(1);
    const merged = decryptRow(prisma.credRows[prisma.credRows.length - 1]);
    expect(merged.oauthAccessToken).toBe('rotated-access');
    expect(merged.oauthRefreshToken).toBe('rotated-refresh');
    expect(merged.oauthAccessTokenExpiresAt).toBe('2026-12-05T01:00:00.000Z');
    // Everything else in the payload is preserved.
    expect(merged.shop).toBe('rotation-test.myshopify.com');
    expect(merged.clientId).toBe('client-id');
    expect(merged.clientSecret).toBe('client-secret');
    expect(merged.webhookSecret).toBe('wh_old_secret');
  });

  it('persistRotatedShopifyTokens appends an encrypted row', async () => {
    const { prisma, svc, encryption: enc } = buildWired();
    await svc.persistRotatedShopifyTokens('store-shopify-rot', {
      oauthAccessToken: 'rotated-access',
      oauthRefreshToken: 'rotated-refresh',
      oauthAccessTokenExpiresAt: '2026-12-05T01:00:00.000Z',
    });

    expect(prisma.credRows).toHaveLength(2);
    const row = prisma.credRows[1];
    // Encrypted at rest — the payload goes through the EncryptionService
    // (AES-256-GCM in production; the fake here records the plaintext it
    // was handed so the encrypt call itself is the assertion).
    expect(row.credentialsEnc.startsWith('enc:')).toBe(true);
    expect(enc.encrypt).toHaveBeenCalledTimes(1);
    const encryptedInput = String(enc.encrypt.mock.calls[0][0]);
    const parsedInput = JSON.parse(encryptedInput);
    expect(parsedInput.oauthRefreshToken).toBe('rotated-refresh');
    expect(parsedInput.oauthAccessToken).toBe('rotated-access');
  });

  it('a non-Shopify store is a no-op', async () => {
    const prisma = buildPrisma({ id: 'store-woo-rot', kind: 'WOOCOMMERCE', status: 'CONNECTED', settings: {} });
    prisma.credRows.push({
      id: 'cred-0',
      rotatedAt: new Date(),
      credentialsEnc: `enc:${JSON.stringify({ consumerKey: 'k1' })}`,
    });
    const registry: any = {
      providerFor: jest.fn(),
      providerBySlug: jest.fn(() => new ShopifyProvider()),
    };
    const svc = new StoresService(encryption as any, registry as any, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
    await svc.persistRotatedShopifyTokens('store-woo-rot', {
      oauthAccessToken: 'x',
      oauthAccessTokenExpiresAt: '2026-12-05T01:00:00.000Z',
    });
    expect(prisma.storeCredential.create).not.toHaveBeenCalled();
  });

  it('wiring survives a registry without the shopify slug (logged, no boot failure)', () => {
    const prisma = buildPrisma(SHOP_STORE);
    const registry: any = {}; // no providerBySlug
    const svc = new StoresService(encryption as any, registry as any, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(prisma) as never);
    expect(() => svc.onModuleInit()).not.toThrow();
  });
});
