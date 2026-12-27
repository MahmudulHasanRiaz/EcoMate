import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useAuth } from '../auth';
import { readJson } from '../lib/api';
import { useLanguage } from '../lib/i18n';
import {
  markItemRead,
  normalizeNotificationItems,
  normalizeNotificationsState,
  unreadBadge,
  type NotificationItem,
  type NotificationsState,
} from '../lib/notifications';

/**
 * Header bell — renders ONLY when the backend reports
 * `supported:true` (today: honest supported:false, no
 * PlatformNotification table yet — absent = hidden, never a
 * fake badge or dead button). When supported: real unread
 * badge, one-click list, mark-all-read.
 */
export function NotificationsBell() {
  const { api } = useAuth();
  const { t } = useLanguage();
  const [state, setState] = useState<NotificationsState>({
    supported: false,
    unreadCount: null,
  });
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const payload = await api('/notifications/unread-count').then((r) =>
        readJson<unknown>(r),
      );
      setState(normalizeNotificationsState(payload));
    } catch {
      // Unknown stays hidden — never guess a badge.
      setState({ supported: false, unreadCount: null });
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (!state.supported) return null;
  const badge = unreadBadge(state);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (!next) return;
    try {
      const payload = await api('/notifications').then((r) =>
        readJson<unknown>(r),
      );
      setItems(normalizeNotificationItems(payload));
    } catch {
      setItems([]);
    }
  }

  async function markRead(item: NotificationItem) {
    if (item.readAt) return;
    try {
      await api(`/notifications/${encodeURIComponent(item.id)}/read`, {
        method: 'POST',
      }).then((r) => readJson(r));
      setItems((rows) =>
        markItemRead(rows, item.id, new Date().toISOString()),
      );
      await refresh();
    } catch {
      // Leave the badge as-is; a failed write must not fake read.
    }
  }

  async function markAllRead() {
    try {
      await api('/notifications/read-all', { method: 'POST' }).then((r) =>
        readJson(r),
      );
      const readAt = new Date().toISOString();
      setItems((rows) => rows.map((row) => ({ ...row, readAt })));
      await refresh();
    } catch {
      // Leave the badge as-is; a failed write must not fake read.
    }
  }

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        type="button"
        className="search-trigger"
        style={{ width: 36, padding: 0, justifyContent: 'center' }}
        aria-label={t('Notifications')}
        title={t('Notifications')}
        aria-expanded={open}
        onClick={() => void toggle()}
      >
        <Bell size={16} strokeWidth={2} aria-hidden="true" />
        {badge ? (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: -4,
              insetInlineEnd: -4,
              minWidth: 16,
              height: 16,
              padding: '0 4px',
              borderRadius: 999,
              background: 'var(--em-danger, #dc2626)',
              color: '#fff',
              fontSize: 10,
              lineHeight: '16px',
              textAlign: 'center',
            }}
          >
            {badge}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          role="menu"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            insetInlineEnd: 0,
            width: 320,
            maxWidth: '90vw',
            maxHeight: 400,
            overflowY: 'auto',
            background: 'var(--em-surface-raised)',
            border: '1px solid var(--em-border)',
            borderRadius: 6,
            boxShadow: 'var(--em-shadow-lg, 0 12px 32px rgb(0 0 0 / 0.18))',
            zIndex: 60,
            padding: 6,
          }}
        >
          {items.length === 0 ? (
            <p className="muted-note" style={{ margin: 8 }}>
              {t('Notifications')}
            </p>
          ) : (
            items.map((item) => {
              const row = (
                <>
                  <strong style={{ fontWeight: item.readAt ? 400 : 600 }}>
                    {item.title}
                  </strong>
                  {item.body ? <div className="muted-note">{item.body}</div> : null}
                </>
              );
              const style = {
                display: 'block',
                padding: '8px 10px',
                borderRadius: 4,
                color: 'inherit',
                textDecoration: 'none',
              } as const;
              return item.href ? (
                <a
                  key={item.id}
                  href={item.href}
                  style={style}
                  onClick={() => void markRead(item)}
                >
                  {row}
                </a>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  style={{
                    ...style,
                    width: '100%',
                    textAlign: 'start',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    font: 'inherit',
                  }}
                  onClick={() => void markRead(item)}
                >
                  {row}
                </button>
              );
            })
          )}
          {badge ? (
            <button
              type="button"
              className="button button--ghost button--sm"
              style={{ width: '100%' }}
              onClick={() => void markAllRead()}
            >
              {t('Mark all read')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
