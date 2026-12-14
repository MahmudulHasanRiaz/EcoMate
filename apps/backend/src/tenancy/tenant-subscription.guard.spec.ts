import { ExecutionContext } from '@nestjs/common';
import { TenantSubscriptionGuard } from './tenant-subscription.guard';
import { TenantAccessState } from './tenant-entitlements.service';

function contextFor(method: string, path = '/orders'): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({ method, path }),
    }),
  } as unknown as ExecutionContext;
}

interface GuardOpts {
  revenue?: boolean;
  quota?: unknown;
  terminal?: boolean;
}

function makeGuard(
  state: TenantAccessState,
  skip = false,
  opts: GuardOpts = {},
) {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => {
      if (key === 'skip_subscription') return skip;
      if (key === 'revenueWrite') return opts.revenue ?? undefined;
      return undefined;
    }),
  };
  const entitlements = {
    getAccessState: jest.fn().mockReturnValue(state),
    getBlockedAreas: jest.fn().mockReturnValue([]),
    getQuotaState: jest.fn().mockResolvedValue(opts.quota ?? null),
    isTerminallyClosed: jest.fn().mockReturnValue(opts.terminal ?? false),
    isPaymentPending: jest.fn().mockReturnValue(state === 'payment_pending'),
  };
  return {
    guard: new TenantSubscriptionGuard(
      reflector as any,
      entitlements as any,
    ),
    reflector,
    entitlements,
  };
}

function makeGuardWithAreas(
  state: TenantAccessState,
  areas: string[],
  blocked: string[],
  opts: GuardOpts = {},
) {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => {
      if (key === 'billing_area') return areas;
      if (key === 'revenueWrite') return opts.revenue ?? undefined;
      return undefined;
    }),
  };
  const entitlements = {
    getAccessState: jest.fn().mockReturnValue(state),
    getBlockedAreas: jest.fn().mockReturnValue(blocked),
    getQuotaState: jest.fn().mockResolvedValue(opts.quota ?? null),
    isTerminallyClosed: jest.fn().mockReturnValue(opts.terminal ?? false),
    isPaymentPending: jest.fn().mockReturnValue(state === 'payment_pending'),
  };
  return {
    guard: new TenantSubscriptionGuard(
      reflector as any,
      entitlements as any,
    ),
    reflector,
    entitlements,
  };
}

describe('TenantSubscriptionGuard', () => {
  it.each(['full', 'grace'] as TenantAccessState[])(
    'allows writes while the subscription is %s',
    async (state) => {
      const { guard } = makeGuard(state);
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
      await expect(guard.canActivate(contextFor('DELETE'))).resolves.toBe(
        true,
      );
    },
  );

  it.each(['read_only', 'suspended'] as TenantAccessState[])(
    'allows reads while the subscription is %s',
    async (state) => {
      const { guard } = makeGuard(state);
      await expect(guard.canActivate(contextFor('GET'))).resolves.toBe(
        true,
      );
      await expect(guard.canActivate(contextFor('HEAD'))).resolves.toBe(
        true,
      );
      await expect(guard.canActivate(contextFor('OPTIONS'))).resolves.toBe(
        true,
      );
    },
  );

  it('blocks writes for a read-only workspace with an actionable message', async () => {
    const { guard } = makeGuard('read_only');
    await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
      'This workspace is read-only. Writes are disabled until the subscription is restored.',
    );
  });

  it('blocks writes for a suspended workspace with a distinct message', async () => {
    const { guard } = makeGuard('suspended');
    await expect(guard.canActivate(contextFor('PATCH'))).rejects.toThrow(
      'This workspace is suspended. Writes are disabled until the subscription is restored.',
    );
  });

  it('honours @SkipSubscription metadata', async () => {
    const { guard, reflector } = makeGuard('suspended', true);
    await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
      'skip_subscription',
      expect.any(Array),
    );
  });

  it('does not consult the access state when skipped', async () => {
    const { guard, entitlements } = makeGuard('suspended', true);
    await guard.canActivate(contextFor('POST'));
    expect(entitlements.getAccessState).not.toHaveBeenCalled();
  });

  describe('strict blocking (§9.2)', () => {
    it('blocks a write when its declared area is blocked', async () => {
      const { guard } = makeGuardWithAreas('full', ['products'], [
        'products',
      ]);
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'Payment required — your subscription payment is overdue. Complete the payment to resume product creation.',
      );
    });

    it('blocks in the grace state too (area check runs before the state check)', async () => {
      const { guard } = makeGuardWithAreas('grace', ['pos'], ['pos']);
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'Complete the payment to resume POS sales.',
      );
    });

    it('lets the write through when no declared area is blocked', async () => {
      const { guard } = makeGuardWithAreas('full', ['products'], ['pos']);
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('blocks a shared endpoint when ANY declared area is blocked', async () => {
      const { guard } = makeGuardWithAreas(
        'full',
        ['products', 'pos'],
        ['pos'],
      );
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'Complete the payment to resume POS sales.',
      );
    });

    it('never blocks reads, even for a blocked area', async () => {
      const { guard } = makeGuardWithAreas(
        'read_only',
        ['products'],
        ['products'],
      );
      await expect(guard.canActivate(contextFor('GET'))).resolves.toBe(
        true,
      );
    });

    it('does not consult blocked areas for routes without a declared area', async () => {
      const { guard, entitlements } = makeGuardWithAreas('full', [], [
        'products',
      ]);
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
      expect(entitlements.getBlockedAreas).not.toHaveBeenCalled();
    });
  });

  describe('R-4 — orders / storefront_checkout can never be blocked', () => {
    it('ignores a stale registry that lists orders as blocked', async () => {
      const { guard } = makeGuardWithAreas('full', ['orders'], ['orders']);
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('ignores a stale registry that lists storefront_checkout as blocked', async () => {
      const { guard } = makeGuardWithAreas(
        'full',
        ['orders', 'storefront_checkout'],
        ['storefront_checkout'],
      );
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });
  });

  describe('R-14 — revenue writes are never blocked', () => {
    it('lets a revenue write through in a read-only workspace', async () => {
      const { guard } = makeGuard('read_only', false, { revenue: true });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('lets a revenue write through in a suspended workspace', async () => {
      const { guard } = makeGuard('suspended', false, { revenue: true });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('lets a revenue write through when the quota is exhausted', async () => {
      const { guard } = makeGuard('full', false, {
        revenue: true,
        quota: {
          included: 100,
          used: 120,
          graceOrders: 10,
          graceRemaining: 0,
          exhausted: true,
          postpaid: false,
          periodStart: null,
          periodEnd: null,
        },
      });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('blocks a revenue write only for a terminally closed tenant', async () => {
      const { guard } = makeGuard('suspended', false, {
        revenue: true,
        terminal: true,
      });
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'This workspace is suspended.',
      );
    });
  });

  describe('C2b — prepaid quota end', () => {
    const exhaustedQuota = {
      included: 100,
      used: 120,
      graceOrders: 10,
      graceRemaining: 0,
      exhausted: true,
      postpaid: false,
      periodStart: null,
      periodEnd: null,
    };

    it('blocks back-office writes immediately when the quota is exhausted', async () => {
      const { guard } = makeGuard('full', false, {
        quota: exhaustedQuota,
      });
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'Your plan quota has ended. Please clear the payment or contact the admin to continue using the workspace.',
      );
    });

    it('lets back-office writes through while quota remains', async () => {
      const { guard } = makeGuard('full', false, {
        quota: { ...exhaustedQuota, used: 50, exhausted: false },
      });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('never quota-blocks when there is no quota data', async () => {
      const { guard } = makeGuard('full', false, { quota: null });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('lets POS through while grace orders remain', async () => {
      const { guard } = makeGuardWithAreas('full', ['pos'], [], {
        revenue: true,
        quota: { ...exhaustedQuota, graceRemaining: 5 },
      });
      await expect(guard.canActivate(contextFor('POST'))).resolves.toBe(
        true,
      );
    });

    it('blocks POS once the grace orders are used up', async () => {
      const { guard } = makeGuardWithAreas('full', ['pos'], [], {
        revenue: true,
        quota: exhaustedQuota,
      });
      await expect(guard.canActivate(contextFor('POST'))).rejects.toThrow(
        'Your plan quota has ended and the POS grace orders are used up.',
      );
    });
  });

  describe('payment-pending (Boss 2026-12-14)', () => {
    it.each([
      ['GET', '/orders'],
      ['GET', '/products'],
      ['GET', '/inbox/conversations'],
      ['GET', '/pos/orders'],
      ['GET', '/dashboard'],
      ['POST', '/orders'],
      ['POST', '/products'],
      ['POST', '/pos/orders'],
      ['POST', '/inbox/conversations/1/messages'],
    ])('blocks %s %s reads and writes', async (method, path) => {
      const { guard } = makeGuard('payment_pending');
      await expect(guard.canActivate(contextFor(method, path))).rejects.toThrow(
        'Payment approval is pending',
      );
    });

    it('blocks @SkipSubscription external intake (webhooks/bridge/inbox)', async () => {
      const { guard } = makeGuard('payment_pending', true);
      await expect(
        guard.canActivate(contextFor('POST', '/webhooks/stores/woo')),
      ).rejects.toThrow('Payment approval is pending');
      await expect(
        guard.canActivate(contextFor('POST', '/store-bridge/v1/orders')),
      ).rejects.toThrow('Payment approval is pending');
      await expect(
        guard.canActivate(contextFor('POST', '/webhooks/inbox/meta')),
      ).rejects.toThrow('Payment approval is pending');
    });

    it.each([
      ['GET', '/auth/me'],
      ['POST', '/auth/login'],
      ['GET', '/entitlements/me'],
      ['GET', '/subscription'],
      ['GET', '/billing/invoices'],
      ['POST', '/billing/invoices/1/proof'],
      ['GET', '/settings/store'],
      ['PATCH', '/settings/store'],
      ['POST', '/media/upload'],
      ['GET', '/health'],
      ['GET', '/tenants/resolve'],
      ['POST', '/internal/tenants/registry'],
      ['GET', '/cache-purge/version'],
    ])('keeps %s %s open (login/status/basic setup/billing)', async (method, path) => {
      const { guard } = makeGuard('payment_pending', true);
      await expect(guard.canActivate(contextFor(method, path))).resolves.toBe(true);
    });
  });
});
