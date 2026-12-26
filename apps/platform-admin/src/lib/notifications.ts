import { asRecord } from './lane-a-guards';

/**
 * Console notifications contract (GET /notifications/unread-count).
 * Backend is honest `supported:false` until the
 * PlatformNotification DDL lands through the real migrator —
 * the bell renders only on `supported:true`, so absence stays
 * hidden and a badge can never be faked. `unreadCount:null`
 * means unknown, never "all read".
 */
export interface NotificationsState {
  supported: boolean;
  unreadCount: number | null;
}

export function normalizeNotificationsState(
  payload: unknown,
): NotificationsState {
  const row = asRecord(payload);
  const count = row.unreadCount;
  return {
    supported: row.supported === true,
    unreadCount:
      typeof count === 'number' && Number.isFinite(count) && count >= 0
        ? Math.floor(count)
        : null,
  };
}

/** Badge text, or null when no badge should render. */
export function unreadBadge(state: NotificationsState): string | null {
  if (!state.supported || !state.unreadCount) return null;
  return state.unreadCount > 99 ? '99+' : String(state.unreadCount);
}
