import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
/**
 * Per-provider connect gating (Boss D1/D10/D16/D11).
 *
 * A tenant can be granted Woo without Shopify and vice versa, each
 * with its own store limit — enforced in StoresService.connect(),
 * before the platform claim. Trial tenants get 0 stores: the provider
 * keys are excluded from the trial plan AND the trial limits seed at 0.
 */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { StoresService } from '../stores.service';

interface ConnectHarness {
  service: StoresService;
  limits: { assertWithinLimit: jest.Mock };
  entitlements: { canUse: jest.Mock };
}

function makeService(opts: {
  features: string[];
  limits: Record<string, number>;
  counts: Record<string, number>;
}): ConnectHarness {
  const prisma = {
    store: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...data,
        settings: null,
      })),
    },
  };
  const entitlements = {
    canUse: jest
      .fn()
      .mockImplementation((key: string) => opts.features.includes(key)),
  };
  // Mirrors TenantLimitsService.assertWithinLimit for the per-provider
  // keys: absent limit = unlimited, 0 = nothing may connect.
  const limits = {
    assertWithinLimit: jest.fn().mockImplementation(async (key: string) => {
      const limit = opts.limits[key];
      if (limit === undefined || limit === null) return;
      const used = opts.counts[key] ?? 0;
      if (used + 1 > limit) {
        throw new ForbiddenException(
          `Plan limit reached for ${key} (${used}/${limit}). Upgrade your plan to continue.`,
        );
      }
    }),
  };
  const service = new StoresService({} as any, {} as any, undefined, undefined, limits as any, undefined, entitlements as any, undefined, attachSqlFake(prisma) as never);
  // Webhook ensure is best-effort in production; stub it out so the
  // connect test stays about the gating, not the webhook machinery.
  jest
    .spyOn(service as any, 'ensureStoreWebhooksBestEffort')
    .mockResolvedValue({ status: 'ok', topics: [], created: [], recreated: [], deleted: 0, at: new Date().toISOString() });
  return { service, limits, entitlements };
}

const wooDto = {
  kind: 'WOOCOMMERCE',
  name: 'Woo Shop',
  domain: 'woo.example.com',
};
const shopifyDto = {
  kind: 'SHOPIFY',
  name: 'Shopify Shop',
  domain: 'shop.myshopify.com',
};

describe('StoresService.connect — per-provider gating (D1/D10/D16)', () => {
  it('connects Woo when only Woo is granted, and refuses Shopify', async () => {
    const { service } = makeService({
      features: ['admin_stores', 'admin_woocommerce_stores'],
      limits: { woocommerce_stores: 3 },
      counts: {},
    });

    const connected = await service.connect(wooDto as any);
    expect(connected.kind).toBe('WOOCOMMERCE');

    await expect(service.connect(shopifyDto as any)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.connect(shopifyDto as any)).rejects.toThrow(
      /does not include SHOPIFY stores/,
    );
  });

  it('connects Shopify when only Shopify is granted, and refuses Woo', async () => {
    const { service } = makeService({
      features: ['admin_stores', 'admin_shopify_stores'],
      limits: { shopify_stores: 3 },
      counts: {},
    });

    const connected = await service.connect(shopifyDto as any);
    expect(connected.kind).toBe('SHOPIFY');

    await expect(service.connect(wooDto as any)).rejects.toThrow(
      /does not include WOOCOMMERCE stores/,
    );
  });

  it('enforces the per-provider limits independently (Woo full, Shopify open)', async () => {
    const { service, limits } = makeService({
      features: [
        'admin_stores',
        'admin_woocommerce_stores',
        'admin_shopify_stores',
      ],
      limits: { woocommerce_stores: 1, shopify_stores: 2 },
      counts: { woocommerce_stores: 1, shopify_stores: 0 },
    });

    await expect(service.connect(wooDto as any)).rejects.toThrow(
      /Plan limit reached for woocommerce_stores \(1\/1\)/,
    );
    expect(limits.assertWithinLimit).toHaveBeenCalledWith(
      'woocommerce_stores',
    );

    const connected = await service.connect(shopifyDto as any);
    expect(connected.kind).toBe('SHOPIFY');
    expect(limits.assertWithinLimit).toHaveBeenCalledWith('shopify_stores');
  });

  it('enforces the per-provider limits independently in reverse (Shopify full, Woo open)', async () => {
    const { service } = makeService({
      features: [
        'admin_stores',
        'admin_woocommerce_stores',
        'admin_shopify_stores',
      ],
      limits: { woocommerce_stores: 2, shopify_stores: 1 },
      counts: { woocommerce_stores: 0, shopify_stores: 1 },
    });

    await expect(service.connect(shopifyDto as any)).rejects.toThrow(
      /Plan limit reached for shopify_stores \(1\/1\)/,
    );
    const connected = await service.connect(wooDto as any);
    expect(connected.kind).toBe('WOOCOMMERCE');
  });

  it('trial gets 0: no provider feature granted, so connect is refused', async () => {
    const { service, limits } = makeService({
      features: ['admin_stores'],
      limits: {
        woocommerce_stores: 0,
        shopify_stores: 0,
        custom_stores: 0,
      },
      counts: {},
    });

    await expect(service.connect(wooDto as any)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.connect(shopifyDto as any)).rejects.toThrow(
      ForbiddenException,
    );
    // The feature gate fires first — the 0 limit is the backstop.
    expect(limits.assertWithinLimit).not.toHaveBeenCalled();
  });

  it('trial gets 0: even with the feature granted, a 0 limit blocks the connect', async () => {
    const { service } = makeService({
      features: ['admin_stores', 'admin_woocommerce_stores'],
      limits: { woocommerce_stores: 0 },
      counts: {},
    });

    await expect(service.connect(wooDto as any)).rejects.toThrow(
      /Plan limit reached for woocommerce_stores \(0\/0\)/,
    );
  });

  it('connects a custom-bridge store when the custom provider is granted', async () => {
    const { service } = makeService({
      features: ['admin_stores', 'admin_custom_stores'],
      limits: { custom_stores: 1 },
      counts: {},
    });

    const connected = await service.connect({
      kind: 'CUSTOM',
      name: 'Bridge',
      domain: 'bridge.example.com',
    } as any);
    expect(connected.kind).toBe('CUSTOM');
  });

  it('rejects an unknown store kind', async () => {
    const { service } = makeService({ features: [], limits: {}, counts: {} });

    await expect(
      service.connect({ kind: 'NOPE', name: 'X' } as any),
    ).rejects.toThrow(BadRequestException);
  });
});
