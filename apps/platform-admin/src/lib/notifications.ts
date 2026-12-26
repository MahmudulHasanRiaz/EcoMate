/**
 * Header notifications bell — config-truth (Boss: absent = hidden).
 * The bell renders ONLY when GET /api/auth/me/notifications answers
 * `supported: true`. `supported: false`, a missing flag, a malformed
 * payload, or a failed request all mean: render nothing, no fake
 * badge. Unread count is the server's count when sent, else counted
 * from the items themselves — never invented.
 */
export interface ConsoleNotification {
  id: string;
  title: string;
  body: string | null;
  createdAt: string | null;
  read: boolean;
  /** Internal console path only (starts with '/'); anything else null. */
  href: string | null;
}

export interface NotificationsState {
  supported: boolean;
  unreadCount: number;
  items: ConsoleNotification[];
}

export const NOTIFICATIONS_UNSUPPORTED: NotificationsState = {
  supported: false,
  unreadCount: 0,
  items: [],
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function normalizeNotifications(payload: unknown): NotificationsState {
  const body = asRecord(payload);
  if (body.supported !== true) return NOTIFICATIONS_UNSUPPORTED;
  const rawItems = Array.isArray(body.notifications)
    ? body.notifications
    : Array.isArray(body.items)
      ? body.items
      : [];
  const items: ConsoleNotification[] = rawItems
    .map((raw, index) => {
      const row = asRecord(raw);
      const title = asString(row.title) ?? asString(row.message);
      if (!title) return null;
      const href = asString(row.href) ?? asString(row.url) ?? asString(row.path);
      return {
        id: asString(row.id) ?? `notification-${index}`,
        title,
        body: asString(row.body) ?? asString(row.detail),
        createdAt: asString(row.createdAt) ?? asString(row.at),
        read:
          row.read === true ||
          row.isRead === true ||
          asString(row.readAt) !== null,
        // Only same-console paths are linkable; an external or
        // protocol-relative URL from the payload is dropped, not followed.
        href: href && href.startsWith('/') && !href.startsWith('//') ? href : null,
      };
    })
    .filter((item): item is ConsoleNotification => item !== null);
  const serverUnread = Number(body.unreadCount ?? body.unread);
  const unreadCount =
    Number.isFinite(serverUnread) && serverUnread >= 0
      ? Math.floor(serverUnread)
      : items.filter((item) => !item.read).length;
  return { supported: true, unreadCount, items };
}

/** Bell visibility: the one gate every render path must pass. */
export function showNotificationsBell(
  state: NotificationsState | null | undefined,
): boolean {
  return state?.supported === true;
}
