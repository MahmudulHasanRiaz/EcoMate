import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { resolveScanIdentifier } from '../scanner-resolver';
import {
  ScannerDrizzleRepository,
  selectScannerReads,
} from '../scanner-drizzle.repository';

/**
 * Packet12-C dual-path tests, 'scanner.reads': flag selection,
 * resolver on Drizzle handle (resolve-only), tenant predicate,
 * exact preview shape. Execute paths omit the handle (Prisma).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant } as any, withTenant, query };
}

const REGISTERED = {
  'scanner.reads': {
    owner: 'drizzle-migration',
    description: 'Scanner read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the scanner Prisma read path at L3.',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'scanner.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const orderRow = {
  id: 'ord-1',
  displayId: 'ORD-260101-0001',
  kind: 'SALE',
  total: '1500.50',
  customerFirstName: 'A',
  customerLastName: 'B',
  customerPhone: '01',
  guestName: null,
  guestPhone: null,
  status__id: 'st-1',
  status__name: 'Confirmed',
  status__nextStatuses: ['st-2'],
};

describe('scanner.reads selection', () => {
  it('always selects SQL repo (flags retired); without repo -> throws', async () => {
    const { database } = makeDatabase();
    await inTenant(async () => {
      const repo = new ScannerDrizzleRepository(database);
      expect(selectScannerReads(makeFlags({}), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
      expect(() => selectScannerReads(enabled(), undefined)).toThrow(
        /scanner\.reads.*not wired/,
      );
    });
  });
});

describe('resolveScanIdentifier on Drizzle handle', () => {
  it('order-number branch: preview shape, Prisma untouched', async () => {
    const prisma: any = {
      orderStatus: { findMany: jest.fn() },
      order: { findFirst: jest.fn() },
      dispatch: { findMany: jest.fn() },
    };
    const { database, query } = makeDatabase([
      [
        { id: 'st-1', name: 'Confirmed' },
        { id: 'st-2', name: 'Packed' },
      ],
      [orderRow],
      [
        {
          id: 'item-1',
          orderId: 'ord-1',
          quantity: 2,
          productId: 'prod-1',
          variantId: 'var-1',
          price: '750.25',
        },
      ],
      [{ id: 'prod-1', name: 'Panjabi', sku: 'P-1', images: ['a.jpg'] }],
      [
        {
          id: 'var-1',
          sku: 'SKU-1',
          image: null,
          images: [],
          productId: 'prod-1',
        },
      ],
      [
        {
          variantId: 'var-1',
          value: 'Red',
          hexCode: null,
          attributeName: 'Color',
        },
      ],
      [
        {
          id: 'dsp-1',
          courier: 'STEADFAST',
          consignmentId: 'SF1',
          trackingCode: null,
          status: 'DISPATCHED',
          orderId: 'ord-1',
        },
      ],
    ]);
    const handle = {
      repository: new ScannerDrizzleRepository(database),
      tenantId: TENANT_ID,
    };
    const outcome = await resolveScanIdentifier(
      prisma,
      'ord-260101-0001',
      handle,
    );
    expect(outcome.status).toBe('resolved');
    expect(outcome.order?.displayId).toBe('ORD-260101-0001');
    expect(outcome.order?.allowedStatuses).toEqual([
      { id: 'st-2', name: 'Packed' },
    ]);
    expect(outcome.order?.orderTotal).toBe(1500.5);
    expect(outcome.order?.items?.[0]).toMatchObject({
      name: 'Panjabi',
      sku: 'SKU-1',
      variantLabel: 'Color: Red',
      quantity: 2,
      price: 750.25,
    });
    // Dispatch preview facts: Prisma include had no order -> Guest/0.
    expect(outcome.dispatches[0]).toMatchObject({
      id: 'dsp-1',
      orderDisplayId: '',
      customerName: 'Guest',
      orderTotal: 0,
    });
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]?.[0]).toBe(TENANT_ID);
    }
  });

  it('dispatch branch: core >= 6 adds contains param, escaped', async () => {
    const { database, query } = makeDatabase([
      [
        {
          id: 'dsp-1',
          courier: 'STEADFAST',
          consignmentId: 'SF-123456',
          trackingCode: null,
          status: 'DISPATCHED',
          orderId: 'ord-1',
          order__id: 'ord-1',
          order__displayId: 'ORD-260101-0001',
          order__kind: 'SALE',
          order__total: '100.00',
          order__customerFirstName: 'A',
          order__customerLastName: null,
          order__customerPhone: '01',
          order__guestName: null,
          order__guestPhone: null,
          order__status__id: 'st-1',
          order__status__name: 'Confirmed',
          order__status__nextStatuses: [],
        },
      ],
      [],
    ]);
    const repo = new ScannerDrizzleRepository(database);
    const rows = await repo.dispatchCandidates(TENANT_ID, 'SF-123456', 'SF123456');
    expect(rows[0].order.displayId).toBe('ORD-260101-0001');
    expect(query.mock.calls[0][1]).toEqual([
      TENANT_ID,
      'SF-123456',
      '%SF123456%',
    ]);
    expect(query.mock.calls[0][0]).toContain('LIMIT 20');
  });

  it('dispatch branch: short core omits contains', async () => {
    const { database, query } = makeDatabase([[]]);
    const repo = new ScannerDrizzleRepository(database);
    await repo.dispatchCandidates(TENANT_ID, 'SF1', 'SF1');
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'SF1']);
    expect(query.mock.calls[0][0]).not.toContain('$3');
  });
});
