import {
  choosePhysicalWarehouseExact,
  computeCouponPercentageExact,
  OrdersCreateDrizzleRepository,
  selectOrdersCreate,
} from '../orders-create-drizzle.repository';
import { money } from '../../common/finance/money';
import { CLOSURE_REGISTRY } from '../../database/flags/closure-flags.registry';
import { runWithTenant } from '../../tenancy/tenant-context';

/**
 * Packet26-D unit pins: selection fail-to-Prisma / enabled-unwired
 * throws, registry requires chain, exact coupon percentage maths
 * (packet25-D §5), warehouse choice. Whole-tx behaviour is
 * golden-proven in packet26d-orders-create.golden.spec.ts.
 */
describe('orders.create selection (packet26-D)', () => {
  const repo = new OrdersCreateDrizzleRepository({
    withTenant: jest.fn(),
  } as never);
  const flags = (enabled: boolean) =>
    ({ isClosureEnabled: jest.fn(() => enabled) }) as never;

  it('unwired flags = Prisma (null)', () => {
    expect(selectOrdersCreate(undefined, repo)).toBeNull();
  });

  it('flag off = Prisma (null)', () => {
    expect(selectOrdersCreate(flags(false), repo)).toBeNull();
  });

  it('enabled but unwired repository throws, never silent Prisma', () => {
    runWithTenant({ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'a' }, () => {
      expect(() => selectOrdersCreate(flags(true), undefined)).toThrow(
        /orders\.create.*not wired/,
      );
    });
  });

  it('enabled + wired selects with tenant from context', () => {
    runWithTenant({ tenantId: '11111111-1111-4111-8111-111111111111', slug: 'a' }, () => {
      const selected = selectOrdersCreate(flags(true), repo);
      expect(selected?.repository).toBe(repo);
      expect(selected?.tenantId).toBe(
        '11111111-1111-4111-8111-111111111111',
      );
    });
  });

  it('registry requires discounts.evaluate + tracking.capture', () => {
    expect(CLOSURE_REGISTRY['orders.create'].requires).toEqual([
      'discounts.evaluate',
      'tracking.capture',
    ]);
    expect(CLOSURE_REGISTRY['orders.create'].packetId).toBe('packet26');
  });
});

describe('computeCouponPercentageExact', () => {
  it('plain percentage exact, no float detour', () => {
    const { percent, monetary } = computeCouponPercentageExact(
      money('10'),
      null,
      money('199.99'),
    );
    expect(percent.toString()).toBe('10');
    expect(monetary.toString()).toBe('19.999');
  });

  it('clamps percent to 100 without cap', () => {
    const { percent, monetary } = computeCouponPercentageExact(
      money('150'),
      null,
      money('80'),
    );
    expect(percent.toString()).toBe('100');
    expect(monetary.toString()).toBe('80');
  });

  it('cap binds monetary; stored percent = cap/base*100 exact', () => {
    const { percent, monetary } = computeCouponPercentageExact(
      money('50'),
      money('30'),
      money('200'),
    );
    expect(percent.toString()).toBe('15');
    expect(monetary.toString()).toBe('30');
  });

  it('cap above percentage amount does not bind', () => {
    const { percent, monetary } = computeCouponPercentageExact(
      money('10'),
      money('500'),
      money('200'),
    );
    expect(percent.toString()).toBe('10');
    expect(monetary.toString()).toBe('20');
  });

  it('zero base + cap: stored percent raw, monetary 0 (float Infinity pin)', () => {
    const { percent, monetary } = computeCouponPercentageExact(
      money('25'),
      money('30'),
      money('0'),
    );
    expect(percent.toString()).toBe('25');
    expect(monetary.toString()).toBe('0');
  });

  it('1.005-class: 50% of 2.01 exact 1.005 (rounds HALF_UP 1.01 at persist)', () => {
    const { monetary } = computeCouponPercentageExact(
      money('50'),
      null,
      money('2.01'),
    );
    expect(monetary.toString()).toBe('1.005');
  });
});

describe('choosePhysicalWarehouseExact', () => {
  it('preferred warehouse first when it covers', () => {
    const map = new Map([
      ['wh-a', 5],
      ['wh-b', 5],
    ]);
    expect(choosePhysicalWarehouseExact(map, 'wh-b', 3)).toBe('wh-b');
  });

  it('falls to first covering warehouse; null when none covers', () => {
    const map = new Map([
      ['wh-a', 1],
      ['wh-b', 5],
    ]);
    expect(choosePhysicalWarehouseExact(map, 'wh-a', 3)).toBe('wh-b');
    expect(choosePhysicalWarehouseExact(map, 'wh-a', 9)).toBeNull();
  });
});
