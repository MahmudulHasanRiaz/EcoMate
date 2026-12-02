import {
  FORBIDDEN_BLOCKING_AREAS,
  resolveBlockedAreas,
  resolveBlockingConfig,
  sanitizeBlockedAreas,
} from './blocking';
import { BlockingConfig } from './pricing-document';

const PLAN_CONFIG: BlockingConfig = {
  mode: 'grace_then_block',
  blockedAreas: ['products', 'pos'],
};

describe('resolveBlockingConfig', () => {
  it('tenant override wins over plan config', () => {
    expect(
      resolveBlockingConfig({
        planBlocking: PLAN_CONFIG,
        override: { mode: 'block_immediately', blockedAreas: ['products'] },
      }),
    ).toEqual({ mode: 'block_immediately', blockedAreas: ['products'] });
  });

  it('plan config wins when there is no override', () => {
    expect(
      resolveBlockingConfig({ planBlocking: PLAN_CONFIG, override: null }),
    ).toEqual(PLAN_CONFIG);
  });

  it('defaults to grace_then_block with no areas', () => {
    expect(
      resolveBlockingConfig({ planBlocking: null, override: null }),
    ).toEqual({ mode: 'grace_then_block', blockedAreas: [] });
  });

  it('drops unknown areas from an override', () => {
    expect(
      resolveBlockingConfig({
        planBlocking: null,
        override: {
          mode: 'block_immediately',
          blockedAreas: ['products', 'teleport'],
        },
      }),
    ).toEqual({ mode: 'block_immediately', blockedAreas: ['products'] });
  });
});

describe('R-4 — orders / storefront_checkout can never be blocked areas', () => {
  it('FORBIDDEN_BLOCKING_AREAS names exactly the two revenue areas', () => {
    expect([...FORBIDDEN_BLOCKING_AREAS]).toEqual([
      'orders',
      'storefront_checkout',
    ]);
  });

  it('sanitizeBlockedAreas strips forbidden + unknown areas, keeps the rest', () => {
    expect(
      sanitizeBlockedAreas([
        'orders',
        'pos',
        'storefront_checkout',
        'products',
        'teleport',
      ]),
    ).toEqual(['pos', 'products']);
  });

  it('resolveBlockingConfig strips forbidden areas from a plan config', () => {
    expect(
      resolveBlockingConfig({
        planBlocking: {
          mode: 'block_immediately',
          blockedAreas: ['orders', 'storefront_checkout', 'pos'],
        },
        override: null,
      }),
    ).toEqual({ mode: 'block_immediately', blockedAreas: ['pos'] });
  });

  it('resolveBlockingConfig strips forbidden areas from an override too', () => {
    expect(
      resolveBlockingConfig({
        planBlocking: null,
        override: {
          mode: 'block_immediately',
          blockedAreas: ['orders', 'admin_writes'],
        },
      }),
    ).toEqual({ mode: 'block_immediately', blockedAreas: ['admin_writes'] });
  });

  it('resolveBlockedAreas never returns a forbidden area, even when the config lists one', () => {
    const now = new Date('2026-11-18T12:00:00.000Z');
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: new Date('2026-11-17T12:00:00.000Z'),
        config: {
          mode: 'block_immediately',
          blockedAreas: ['orders', 'storefront_checkout', 'pos'],
        },
        now,
      }),
    ).toEqual(['pos']);
  });
});

describe('resolveBlockedAreas', () => {
  const now = new Date('2026-11-18T12:00:00.000Z');
  const pastGrace = new Date('2026-11-17T12:00:00.000Z');
  const inGrace = new Date('2026-11-19T12:00:00.000Z');

  it('blocks nothing for an ACTIVE tenant', () => {
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'ACTIVE',
        tenantStatus: 'ACTIVE',
        graceEndsAt: pastGrace,
        config: { mode: 'block_immediately', blockedAreas: ['products'] },
        now,
      }),
    ).toEqual([]);
  });

  it('block_immediately blocks the moment the tenant is PAST_DUE', () => {
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: inGrace,
        config: { mode: 'block_immediately', blockedAreas: ['products', 'pos'] },
        now,
      }),
    ).toEqual(['products', 'pos']);
  });

  it('grace_then_block blocks only after graceEndsAt', () => {
    const config: BlockingConfig = {
      mode: 'grace_then_block',
      blockedAreas: ['products'],
    };
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: inGrace,
        config,
        now,
      }),
    ).toEqual([]);
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: pastGrace,
        config,
        now,
      }),
    ).toEqual(['products']);
  });

  it('PAST_DUE with no graceEndsAt has no grace window — blocked', () => {
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: null,
        config: {
          mode: 'grace_then_block',
          blockedAreas: ['products'],
        } as BlockingConfig,
        now,
      }),
    ).toEqual(['products']);
  });

  it('blocks nothing when the config lists no areas', () => {
    expect(
      resolveBlockedAreas({
        subscriptionStatus: 'PAST_DUE',
        tenantStatus: 'PAST_DUE',
        graceEndsAt: pastGrace,
        config: { mode: 'block_immediately', blockedAreas: [] },
        now,
      }),
    ).toEqual([]);
  });
});
