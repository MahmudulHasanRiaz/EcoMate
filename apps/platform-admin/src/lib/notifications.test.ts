import { describe, expect, it } from 'vitest';
import {
  normalizeNotifications,
  showNotificationsBell,
} from './notifications';

describe('notifications bell gating (absent = hidden)', () => {
  it('supported:false renders nothing', () => {
    const state = normalizeNotifications({
      supported: false,
      unreadCount: 5,
      notifications: [{ id: '1', title: 'X' }],
    });
    expect(state.supported).toBe(false);
    expect(showNotificationsBell(state)).toBe(false);
  });

  it('missing flag / malformed payload renders nothing', () => {
    for (const payload of [null, undefined, {}, { notifications: [] }, 'x', 42]) {
      expect(showNotificationsBell(normalizeNotifications(payload))).toBe(false);
    }
    expect(showNotificationsBell(null)).toBe(false);
    expect(showNotificationsBell(undefined)).toBe(false);
  });

  it('supported:true shows bell with server unread count', () => {
    const state = normalizeNotifications({
      supported: true,
      unreadCount: 3,
      notifications: [
        { id: 'a', title: 'Invoice paid', createdAt: '2026-12-27T00:00:00Z' },
        { id: 'b', title: 'Tenant suspended', read: true },
      ],
    });
    expect(showNotificationsBell(state)).toBe(true);
    expect(state.unreadCount).toBe(3);
    expect(state.items).toHaveLength(2);
    expect(state.items[1].read).toBe(true);
  });

  it('unread falls back to counting unread items, never invented', () => {
    const state = normalizeNotifications({
      supported: true,
      items: [
        { title: 'One' },
        { title: 'Two', readAt: '2026-12-27T01:00:00Z' },
        { title: 'Three', isRead: false },
      ],
    });
    expect(state.unreadCount).toBe(2);
  });

  it('supported with zero unread: bell shows, badge count is 0', () => {
    const state = normalizeNotifications({ supported: true, notifications: [] });
    expect(showNotificationsBell(state)).toBe(true);
    expect(state.unreadCount).toBe(0);
    expect(state.items).toEqual([]);
  });

  it('drops title-less rows and non-internal links', () => {
    const state = normalizeNotifications({
      supported: true,
      notifications: [
        { id: 'x' },
        { id: 'y', title: 'Ext', href: 'https://evil.example/phish' },
        { id: 'z', title: 'Proto-relative', href: '//evil.example' },
        { id: 'w', title: 'Internal', href: '/billing' },
      ],
    });
    expect(state.items.map((i) => i.id)).toEqual(['y', 'z', 'w']);
    expect(state.items[0].href).toBeNull();
    expect(state.items[1].href).toBeNull();
    expect(state.items[2].href).toBe('/billing');
  });
});
