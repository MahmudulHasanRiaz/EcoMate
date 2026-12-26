import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useAuth } from '../auth';
import { readJson } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useLanguage } from '../lib/i18n';
import {
  normalizeNotifications,
  showNotificationsBell,
  type NotificationsState,
} from '../lib/notifications';

/**
 * Header notifications bell (config-truth): renders NOTHING until
 * GET /api/auth/me/notifications answers `supported: true` — absent,
 * unsupported, or failed all stay hidden, and the badge shows only a
 * real unread count. Text-less panel: title + time, unread dot.
 * Refetches on open so the list is never stale when looked at.
 */
export function NotificationsBell() {
  const { api } = useAuth();
  const { t } = useLanguage();
  const [state, setState] = useState<NotificationsState | null>(null);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api('/auth/me/notifications')
      .then((r) => readJson<unknown>(r))
      .then((payload) => setState(normalizeNotifications(payload)))
      .catch(() => {
        // Absent = hidden. A failed refetch keeps the last good state
        // only if the bell was already proven supported.
        setState((prev) => (prev?.supported ? prev : null));
      });
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open ]);

  if (!showNotificationsBell(state) || !state) return null;

  const unread = state.unreadCount;
  return (
    <div className="notif-bell" ref={wrapRef}>
      <button
        type="button"
        className="search-trigger notif-bell-btn"
        aria-label={
          unread > 0
            ? `${t('Notifications')} · ${unread} ${t('unread')}`
            : t('Notifications')
        }
        aria-expanded={open}
        aria-haspopup="true"
        data-tooltip={t('Notifications')}
        onClick={() => {
          setOpen((v) => !v);
          if (!open) load();
        }}
      >
        <Bell size={16} strokeWidth={2} aria-hidden="true" />
        {unread > 0 ? (
          <span className="notif-bell-badge" aria-hidden="true">
            {unread > 99 ? '99+' : unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="notif-panel" role="menu" aria-label={t('Notifications')}>
          <div className="notif-panel-head">
            <strong>{t('Notifications')}</strong>
            {unread > 0 ? (
              <span className="badge badge--accent">
                {unread} {t('unread')}
              </span>
            ) : null}
          </div>
          {state.items.length === 0 ? (
            <p className="notif-empty">{t('No notifications')}</p>
          ) : (
            <ul className="notif-list">
              {state.items.map((item) => {
                const row = (
                  <>
                    <span
                      className={`notif-dot${item.read ? ' notif-dot--read' : ''}`}
                      aria-hidden="true"
                    />
                    <span className="notif-row-main">
                      <span className="notif-row-title">{item.title}</span>
                      {item.body ? (
                        <span className="notif-row-body">{item.body}</span>
                      ) : null}
                      {item.createdAt ? (
                        <time className="notif-row-time">
                          {formatDateTime(item.createdAt)}
                        </time>
                      ) : null}
                    </span>
                  </>
                );
                return (
                  <li key={item.id}>
                    {item.href ? (
                      <a
                        className="notif-row"
                        href={item.href}
                        onClick={() => setOpen(false)}
                      >
                        {row}
                      </a>
                    ) : (
                      <span className="notif-row">{row}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
