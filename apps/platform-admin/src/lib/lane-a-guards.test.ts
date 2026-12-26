import { describe, expect, it } from 'vitest';
import {
  actorLabel,
  asNullableNumber,
  asNumber,
  humanizeKey,
  listFrom,
  normalizePage,
  shortId,
} from './lane-a-guards';

describe('lane-a guards: malformed payloads never throw', () => {
  it('coerces numbers and numeric strings, rejects junk', () => {
    expect(asNumber('12.5')).toBe(12.5);
    expect(asNumber(null)).toBe(0);
    expect(asNumber({})).toBe(0);
    expect(asNumber(Number.NaN, 7)).toBe(7);
    expect(asNullableNumber('')).toBeNull();
    expect(asNullableNumber(undefined)).toBeNull();
    expect(asNullableNumber('42')).toBe(42);
  });

  it('unwraps every list envelope and drops non-object rows', () => {
    expect(listFrom([{ id: 1 }, null, 'x', 3])).toEqual([{ id: 1 }]);
    expect(listFrom({ items: [{ id: 2 }] })).toEqual([{ id: 2 }]);
    expect(listFrom({ conversations: [{ id: 3 }] }, ['conversations'])).toEqual([
      { id: 3 },
    ]);
    expect(listFrom(null)).toEqual([]);
    expect(listFrom('Internal server error')).toEqual([]);
    expect(listFrom({ data: 'nope' })).toEqual([]);
  });

  it('normalizePage derives meta when the envelope is missing', () => {
    const bare = normalizePage([{ id: 'a' }, { id: 'b' }], (row) => row.id);
    expect(bare.data).toEqual(['a', 'b']);
    expect(bare.meta).toEqual({ page: 1, limit: 2, total: 2, totalPages: 1 });

    const items = normalizePage(
      { items: [{ id: 'a' }], total: 41 },
      (row) => row.id,
    );
    expect(items.meta.total).toBe(41);
    expect(items.meta.totalPages).toBeGreaterThan(1);

    const wrapped = normalizePage(
      { data: { data: [{ id: 'x' }], meta: { page: 2, limit: 10, total: 11, totalPages: 2 } } },
      (row) => row.id,
    );
    expect(wrapped.data).toEqual(['x']);
    expect(wrapped.meta).toEqual({ page: 2, limit: 10, total: 11, totalPages: 2 });

    expect(normalizePage(null, (row) => row.id).data).toEqual([]);
    expect(normalizePage(undefined, (row) => row.id).meta.total).toBe(0);
    expect(normalizePage({ data: null, meta: null }, (r) => r).meta.page).toBe(1);
  });

  it('humanizes raw keys instead of leaking them', () => {
    expect(humanizeKey('users.create')).toBe('Users · Create');
    expect(humanizeKey('gateway_bkash')).toBe('Gateway Bkash');
    expect(humanizeKey('PlatformUser')).toBe('Platform User');
    expect(humanizeKey('PAST_DUE')).toBe('Past Due');
    expect(humanizeKey('tenant.sms_balance_updated')).toBe(
      'Tenant · SMS Balance Updated',
    );
    expect(humanizeKey(null)).toBe('Unknown');
    expect(humanizeKey('')).toBe('Unknown');
    expect(humanizeKey(undefined, '—')).toBe('—');
  });

  it('shortens UUIDs and labels actors by name first', () => {
    const uuid = '3f9a1c2e-1111-4222-8333-444455556666';
    expect(shortId(uuid)).toBe('3f9a1c2e…');
    expect(shortId(null)).toBe('—');
    expect(actorLabel({ name: 'Boss', id: uuid })).toBe('Boss');
    expect(actorLabel({ email: 'a@b.c', id: uuid })).toBe('a@b.c');
    expect(actorLabel({ id: uuid })).toBe('3f9a1c2e…');
    expect(actorLabel({})).toBe('System');
    expect(actorLabel({ actorType: 'system' })).toBe('System');
  });
});
