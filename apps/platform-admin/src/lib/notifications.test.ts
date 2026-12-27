import { describe, expect, it } from 'vitest';
import {
  markItemRead,
  normalizeNotificationItems,
  normalizeNotificationsState,
  unreadBadge,
} from './notifications';

describe('console notifications state', () => {
  it('unsupported backend hides the bell and never badges', () => {
    const state = normalizeNotificationsState({
      supported: false,
      data: [],
      unreadCount: null,
    });
    expect(state).toEqual({ supported: false, unreadCount: null });
    expect(unreadBadge(state)).toBeNull();
  });

  it('supported with a real count badges, capped at 99+', () => {
    expect(
      unreadBadge(normalizeNotificationsState({ supported: true, unreadCount: 3 })),
    ).toBe('3');
    expect(
      unreadBadge(
        normalizeNotificationsState({ supported: true, unreadCount: 250 }),
      ),
    ).toBe('99+');
    expect(
      unreadBadge(normalizeNotificationsState({ supported: true, unreadCount: 0 })),
    ).toBeNull();
  });

  it('garbage payloads stay unsupported with unknown count', () => {
    expect(normalizeNotificationsState(null)).toEqual({
      supported: false,
      unreadCount: null,
    });
    expect(
      normalizeNotificationsState({ supported: true, unreadCount: '3' }),
    ).toEqual({ supported: true, unreadCount: null });
    // Negative / NaN counts are unknown, never a badge.
    expect(
      normalizeNotificationsState({ supported: true, unreadCount: -2 })
        .unreadCount,
    ).toBeNull();
    expect(
      unreadBadge(
        normalizeNotificationsState({ supported: true, unreadCount: NaN }),
      ),
    ).toBeNull();
  });

  it('items only from a supported payload, malformed rows dropped', () => {
    expect(
      normalizeNotificationItems({
        supported: false,
        data: [{ id: '1', title: 'x' }],
      }),
    ).toEqual([]);
    expect(normalizeNotificationItems(null)).toEqual([]);
    expect(
      normalizeNotificationItems({
        supported: true,
        data: [
          { id: '1', title: 'Signup', href: '/tenants/1', readAt: null },
          { id: 2, title: 'bad id' },
          { title: 'no id' },
          'garbage',
        ],
      }),
    ).toEqual([
      { id: '1', title: 'Signup', body: null, href: '/tenants/1', readAt: null },
    ]);
  });

  it('markItemRead touches only the unread target row', () => {
    const items = [
      { id: '1', title: 'a', readAt: null },
      { id: '2', title: 'b', readAt: '2026-12-27T00:00:00Z' },
    ];
    const next = markItemRead(items, '1', '2026-12-27T01:00:00Z');
    expect(next[0].readAt).toBe('2026-12-27T01:00:00Z');
    expect(next[1]).toBe(items[1]);
    // Already-read rows keep their original timestamp.
    expect(markItemRead(next, '2', '2026-12-27T02:00:00Z')[1].readAt).toBe(
      '2026-12-27T00:00:00Z',
    );
  });
});
