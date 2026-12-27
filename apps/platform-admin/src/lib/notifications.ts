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

export interface NotificationItem {
  id: string;
  title: string;
  body?: string | null;
  href?: string | null;
  readAt?: string | null;
}

/**
 * List payload → renderable items. Only a `supported:true`
 * payload yields items; anything else (unsupported, garbage,
 * rows without id/title) yields [] — never invented rows.
 */
export function normalizeNotificationItems(
  payload: unknown,
): NotificationItem[] {
  const row = asRecord(payload);
  if (row.supported !== true || !Array.isArray(row.data)) return [];
  const items: NotificationItem[] = [];
  for (const entry of row.data) {
    const item = asRecord(entry);
    if (typeof item.id !== 'string' || typeof item.title !== 'string') {
      continue;
    }
    items.push({
      id: item.id,
      title: item.title,
      body: typeof item.body === 'string' ? item.body : null,
      href: typeof item.href === 'string' ? item.href : null,
      readAt: typeof item.readAt === 'string' ? item.readAt : null,
    });
  }
  return items;
}

/** Mark one item read locally (after the POST succeeds). */
export function markItemRead(
  items: NotificationItem[],
  id: string,
  readAt: string,
): NotificationItem[] {
  return items.map((item) =>
    item.id === id && !item.readAt ? { ...item, readAt } : item,
  );
}

/** Badge text, or null when no badge should render. */
export function unreadBadge(state: NotificationsState): string | null {
  if (!state.supported || !state.unreadCount) return null;
  return state.unreadCount > 99 ? '99+' : String(state.unreadCount);
}
