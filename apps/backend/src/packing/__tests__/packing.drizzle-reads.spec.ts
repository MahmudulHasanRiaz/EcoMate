import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  PackingDrizzleRepository,
  escapeLikePattern,
  selectPackingReads,
} from '../packing-drizzle.repository';
import { PackingService } from '../packing.service';

/**
 * Packet12-C dual-path tests, 'packing.reads' (pos pattern):
 * flag selection, SQL tenant predicate/params, ILIKE escaping,
 * deep queue assembly. Fakes only — golden proof owed/stated.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');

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
  'packing.reads': {
    owner: 'drizzle-migration',
    description: 'Packing read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the packing Prisma read path at L3.',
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'packing.reads' });
const disabled = () => makeFlags({});
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('packing.reads selection', () => {
  it('flag off -> null (Prisma path)', async () => {
    const { database } = makeDatabase();
    await inTenant(async () => {
      expect(
        selectPackingReads(disabled(), new PackingDrizzleRepository(database)),
      ).toBeNull();
    });
  });
  it('flag on without repository -> throws, no silent fallback', async () => {
    await inTenant(async () => {
      expect(() => selectPackingReads(enabled(), undefined)).toThrow(
        /packing\.reads.*not wired/,
      );
    });
  });
  it('escapes ILIKE wildcards', () => {
    expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
  });
});

describe('PackingDrizzleRepository.queue', () => {
  it('assembles deep queue shape with tenant predicate + escaped search', async () => {
    const { database, query } = makeDatabase([
      [
        { id: 'st-conf', name: 'Confirmed' },
        { id: 'st-hold', name: 'Packing Hold' },
      ],
      [{ total: 1 }],
      [
        {
          id: 'ord-1',
          displayId: 'ORD-260101-0001',
          customerId: null,
          customerFirstName: 'A',
          customerLastName: 'B',
          customerPhone: '01',
          guestName: null,
          guestPhone: null,
          createdAt: CREATED,
          status__id: 'st-conf',
          status__name: 'Confirmed',
          status__color: '#111',
          lock__id: 'lock-1',
          lock__packerId: 'user-1',
          lock__startedAt: CREATED,
          lock__expiresAt: null,
          packer__id: 'user-1',
          packer__firstName: 'P',
          packer__lastName: 'Q',
        },
      ],
      [
        {
          id: 'item-1',
          orderId: 'ord-1',
          productId: 'prod-1',
          variantId: 'var-1',
          quantity: 2,
          isManual: false,
          manualName: null,
        },
      ],
      [{ id: 'prod-1', name: 'Panjabi', images: ['a.jpg'] }],
      [
        {
          id: 'var-1',
          productId: 'prod-1',
          sku: 'SKU-1',
          image: 'v.jpg',
          images: [],
        },
      ],
      [
        {
          variantId: 'var-1',
          value: 'Red',
          hexCode: '#f00',
          attributeName: 'Color',
        },
      ],
    ]);
    const repo = new PackingDrizzleRepository(database);
    const result = await repo.queue(TENANT_ID, 'a%b', 100);
    expect(result?.total).toBe(1);
    const order = result!.orders[0];
    expect(order.status.name).toBe('Confirmed');
    expect(order.packingLock.packer.firstName).toBe('P');
    expect(order.items[0].product.variants[0].attributeValues[0]).toEqual({
      attributeValue: {
        value: 'Red',
        hexCode: '#f00',
        attribute: { name: 'Color' },
      },
    });
    expect(order.items[0].variant.sku).toBe('SKU-1');
    expect(order.items[0].variant.product).toEqual({
      id: 'prod-1',
      name: 'Panjabi',
      images: ['a.jpg'],
    });
    for (const call of query.mock.calls) {
      expect(call[0]).toContain('tenant_id = $1');
      expect(call[1]?.[0]).toBe(TENANT_ID);
    }
    const countCall = query.mock.calls[1];
    expect(countCall[0]).toContain("ILIKE $3 ESCAPE '\\'");
    expect(countCall[1]?.[2]).toBe('%a\\%b%');
  });

  it('missing status -> null (service throws its exact message)', async () => {
    const { database } = makeDatabase([[{ id: 'x', name: 'Confirmed' }]]);
    const repo = new PackingDrizzleRepository(database);
    await expect(repo.queue(TENANT_ID, undefined, 100)).resolves.toBeNull();
  });
});

describe('PackingDrizzleRepository stats/history/check', () => {
  it('stats counts with assigned filter param', async () => {
    const { database, query } = makeDatabase([
      [
        { id: 'p', name: 'Packed' },
        { id: 'h', name: 'Packing Hold' },
        { id: 'c', name: 'Confirmed' },
      ],
      [{ packed: 3, held: 1, pending: 7 }],
    ]);
    const repo = new PackingDrizzleRepository(database);
    await expect(
      repo.stats(TENANT_ID, 'packer-1', CREATED),
    ).resolves.toEqual({ packed: 3, held: 1, pending: 7 });
    expect(query.mock.calls[1][1]).toEqual([
      TENANT_ID,
      'p',
      'h',
      'c',
      CREATED.toISOString(),
      'packer-1',
    ]);
  });

  it('checkOrderStatus exact-id first, escaped displayId', async () => {
    const { database, query } = makeDatabase([
      [{ id: 'ord-1', displayId: 'ORD-1', statusName: 'Packed' }],
    ]);
    const repo = new PackingDrizzleRepository(database);
    await expect(repo.checkOrderStatus(TENANT_ID, 'ORD_1')).resolves.toEqual({
      id: 'ord-1',
      displayId: 'ORD-1',
      status: { name: 'Packed' },
    });
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'ORD_1', 'ORD\\_1']);
  });
});

describe('PackingService dual path', () => {
  it('flag on: getStats uses Drizzle, Prisma untouched', async () => {
    const prisma: any = { orderStatus: { findFirst: jest.fn() } };
    const { database } = makeDatabase([
      [
        { id: 'p', name: 'Packed' },
        { id: 'h', name: 'Packing Hold' },
        { id: 'c', name: 'Confirmed' },
      ],
      [{ packed: 1, held: 2, pending: 3 }],
    ]);
    const service = new PackingService(prisma, {} as any, database, enabled());
    await inTenant(async () => {
      await expect(service.getStats()).resolves.toEqual({
        packed: 1,
        held: 2,
        pending: 3,
      });
    });
    expect(prisma.orderStatus.findFirst).not.toHaveBeenCalled();
  });
});
