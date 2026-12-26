import { describe, expect, it } from 'vitest';
import {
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
  });
});
