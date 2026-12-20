import type { PlatformTx } from '../database';
import {
  addOnById,
  attachedTenantRows,
  listAddOns,
  subscriptionAddOnRows,
  subscriptionIdForTenant,
  tenantExists,
} from './add-ons.drizzle';

/** Fake-tx spec for add-ons reads (pricing.reads). */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

function rawAddOn(prefix = ''): Record<string, unknown> {
  return {
    [`${prefix}id`]: 'addon-1',
    [`${prefix}slug`]: 'inbox',
    [`${prefix}name`]: 'Unified Inbox',
    [`${prefix}description`]: null,
    [`${prefix}price`]: '1499.00',
    [`${prefix}currency`]: 'BDT',
    [`${prefix}interval`]: 'MONTHLY',
    [`${prefix}intervalDays`]: null,
    [`${prefix}features`]: ['unified_inbox'],
    [`${prefix}limits`]: {},
    [`${prefix}isActive`]: true,
    [`${prefix}isPublic`]: true,
    [`${prefix}sortOrder`]: 1,
    [`${prefix}metering`]: null,
    [`${prefix}createdAt`]: '2026-12-17 10:30:00.000',
    [`${prefix}updatedAt`]: '2026-12-17 10:30:00.000',
  };
}

describe('add-ons drizzle reads', () => {
  it('listAddOns: _count shape, Decimal price, active filter toggle', async () => {
    const { tx, calls } = fakeTx([
      [{ ...rawAddOn(), _count_subscriptions: '7' }],
      [],
    ]);
    const rows = await listAddOns(tx, false);
    expect(calls[0].text).toContain('WHERE a."isActive" = true');
    expect(rows[0]._count).toEqual({ subscriptions: 7 });
    expect(rows[0].price.toString()).toBe('1499');
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    await listAddOns(tx, true);
    expect(calls[1].text).not.toContain('WHERE a."isActive"');
  });

  it('addOnById / tenantExists / subscriptionIdForTenant null shapes', async () => {
    const { tx } = fakeTx([[rawAddOn()], [], [{ id: 's1' }], []]);
    await expect(addOnById(tx, 'addon-1')).resolves.toMatchObject({
      slug: 'inbox',
    });
    await expect(tenantExists(tx, 't1')).resolves.toBeNull();
    await expect(subscriptionIdForTenant(tx, 't1')).resolves.toEqual({
      id: 's1',
    });
    await expect(addOnById(tx, 'nope')).resolves.toBeNull();
  });

  it('attachedTenantRows binds now as wall time twice via one param', async () => {
    const { tx, calls } = fakeTx([
      [{ tenant_id: 't1', tenant_name: 'Acme', tenant_slug: 'acme' }],
    ]);
    const now = new Date('2026-12-17T10:00:00.000Z');
    await expect(attachedTenantRows(tx, 'addon-1', now)).resolves.toEqual([
      { subscription: { tenant: { id: 't1', name: 'Acme', slug: 'acme' } } },
    ]);
    expect(calls[0].params).toEqual(['addon-1', '2026-12-17T10:00:00.000']);
  });

  it('subscriptionAddOnRows maps row + nested addOn, null dates', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 'sa1',
          subscriptionId: 's1',
          addOnId: 'addon-1',
          startedAt: '2026-12-01 00:00:00.000',
          endedAt: null,
          trialGranted: false,
          quantity: 2,
          confirmedAt: null,
          ...rawAddOn('addOn_'),
        },
      ],
    ]);
    const rows = await subscriptionAddOnRows(tx, 's1');
    expect(rows[0].startedAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(rows[0].endedAt).toBeNull();
    expect(rows[0].quantity).toBe(2);
    expect(rows[0].addOn.slug).toBe('inbox');
    expect(Number(rows[0].addOn.price)).toBe(1499);
  });
});
