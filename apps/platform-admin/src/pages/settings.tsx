import { Navigate, useNavigate, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth';
import { AppShell } from '../components/app-shell';
import { ConfirmDialog, ErrorNote, PageHeader, ReadOnlyNotice, Skeleton } from '../components/ui';
import { shouldWarnOnNavigate } from '../lib/settings-dirty';
import { errorMessage, readJson } from '../lib/api';
import type { PaymentMethod, PlatformSettings } from '../types';
import {
  DEFAULT_SETTINGS_SECTION,
  getSettingsSection,
} from './settings/sections';
import { SettingsNav, SettingsTabs } from './settings/settings-nav';

/**
 * Settings page shell (StackMate SettingsShell pattern). The sections
 * live in the registry (./settings/sections.ts) — one row + one component
 * file per section, no router edit needed. This shell owns the shared
 * data (/settings + /billing/methods), the notice/error banners, and the
 * reload that follows a save; each section owns its form state and its
 * save calls.
 *
 * The old single-page settings had 6 real sections (payment methods,
 * SMTP, trial defaults, tax, branding, maintenance) — all six are in the
 * registry. The old page's seventh block was a Domains LINK CARD, not a
 * setting; Domains is a top-level nav item, so the card was dropped.
 */
export function SettingsPage() {
  const { sectionId } = useParams({ from: '/settings/$sectionId' });
  const navigate = useNavigate();
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [settings, setSettings] = useState<PlatformSettings | null>(null);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // Unsaved-changes guard (cycle-10): dirty is visible, Discard resets
  // the section from saved settings, and leaving asks first.
  const [dirty, setDirty] = useState(false);
  const [discardNonce, setDiscardNonce] = useState(0);
  const [pendingHref, setPendingHref] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    // Billing methods are only needed by the payment-methods section;
    // do not fetch them for every section/save.
    const [settingsResult, methodsResult] = await Promise.allSettled([
      api('/settings').then((r) => readJson<PlatformSettings>(r)),
      sectionId === 'payment-methods'
        ? api('/billing/methods').then((r) => readJson<PaymentMethod[]>(r))
        : Promise.resolve(null),
    ]);
    if (settingsResult.status === 'fulfilled') {
      setSettings(settingsResult.value);
    } else {
      setError(errorMessage(settingsResult.reason));
    }
    if (methodsResult.status === 'fulfilled' && methodsResult.value) {
      setMethods(methodsResult.value);
    } else if (methodsResult.status === 'rejected') {
      setError(
        `Payment methods could not be loaded: ${errorMessage(methodsResult.reason)}`,
      );
    }
    setBusy(false);
  }, [api, sectionId]);

  useEffect(() => {
    void load();
  }, [load, refresh]);

  // A notice/error from one section must not follow the operator into
  // the next section.
  useEffect(() => {
    setNotice(null);
    setError(null);
  }, [sectionId]);

  // Dirty-only save: sections own their form state, so the shell
  // watches for edits and keeps Save buttons disabled until something
  // actually changed (re-saving unchanged settings also reloaded both
  // endpoints). Buttons already disabled by a section (busy, role,
  // unchanged driver) stay disabled — we only ever disable, and only
  // re-enable buttons we disabled.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dirtyRef = useRef(false);
  useEffect(() => {
    dirtyRef.current = false;
    setDirty(false);
    const root = contentRef.current;
    if (!root) return;
    const apply = () => {
      root.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
        if (!/^save\b/i.test(button.textContent?.trim() ?? '')) return;
        if (!dirtyRef.current && !button.disabled) {
          button.disabled = true;
          button.dataset.dirtyGuard = '1';
        } else if (dirtyRef.current && button.dataset.dirtyGuard === '1') {
          button.disabled = false;
          delete button.dataset.dirtyGuard;
        }
      });
    };
    const onEdit = () => {
      dirtyRef.current = true;
      setDirty(true);
      apply();
    };
    // A plain click (opening a picker, expanding a card, pressing a
    // non-Save button) is not an edit. Only toggle-style controls that
    // change state on click count; text/select edits arrive via
    // input/change above.
    const onToggleClick = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          '.sx-toggle, [role="switch"], input[type="checkbox"], input[type="radio"]',
        )
      ) {
        onEdit();
      }
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(root, { childList: true, subtree: true });
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
    root.addEventListener('click', onToggleClick);
    return () => {
      observer.disconnect();
      root.removeEventListener('input', onEdit);
      root.removeEventListener('change', onEdit);
      root.removeEventListener('click', onToggleClick);
    };
  }, [sectionId, refresh, settings, discardNonce]);

  // Intercept in-console link clicks while dirty (settings nav, main
  // nav, back link). ConfirmDialog, never a native dialog.
  useEffect(() => {
    if (!dirty) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey) return;
      const anchor = (event.target as HTMLElement | null)?.closest('a');
      const href = anchor?.getAttribute('href');
      if (
        shouldWarnOnNavigate({
          dirty: true,
          currentPath: window.location.pathname,
          targetHref: href,
          origin: window.location.origin,
        })
      ) {
        event.preventDefault();
        event.stopPropagation();
        setPendingHref(href ?? null);
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    document.addEventListener('click', onClick, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [dirty]);

  const discard = () => {
    dirtyRef.current = false;
    setDirty(false);
    setNotice(null);
    setError(null);
    setDiscardNonce((n) => n + 1);
    setRefresh((n) => n + 1);
  };

  const section = getSettingsSection(sectionId);
  if (section?.superadminOnly && !isSuperadmin) {
    return (
      <Navigate
        to="/settings/$sectionId"
        params={{ sectionId: DEFAULT_SETTINGS_SECTION.id }}
      />
    );
  }
  if (!section) {
    return (
      <Navigate
        to="/settings/$sectionId"
        params={{ sectionId: DEFAULT_SETTINGS_SECTION.id }}
      />
    );
  }

  const Section = section.component;

  return (
    <AppShell secondaryNav={<SettingsNav activeId={section.id} />}>
      <PageHeader
        eyebrow="Settings"
        title="Platform settings"
      />

      {error ? (
        <ErrorNote message={error} onRetry={() => setRefresh((n) => n + 1)} />
      ) : null}
      {!isSuperadmin ? (
        <ReadOnlyNotice text="Read-only for your role — only a superadmin can change platform settings." />
      ) : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}
      {settings?.maintenance.enabled ? (
        <div className="notice notice--error" role="alert">
          Maintenance mode is ON — writes are blocked except settings and
          auth.
          {settings.maintenance.message
            ? ` ${settings.maintenance.message}`
            : ''}
        </div>
      ) : null}
      {!settings && (busy || !error) ? <Skeleton /> : null}

      <SettingsTabs activeId={section.id} />

      {dirty ? (
        <div className="unsaved-bar" role="status">
          <span className="unsaved-dot" aria-hidden="true" />
          <span>Unsaved changes</span>
          <button
            type="button"
            className="button button--sm button--ghost"
            onClick={discard}
          >
            Discard
          </button>
        </div>
      ) : null}

      <div className="settings-content" ref={contentRef}>
        <fieldset className="readonly-fieldset" disabled={!isSuperadmin}>
          <Section
            key={`${section.id}:${discardNonce}`}
            settings={settings}
            methods={methods}
            onSaved={(message) => {
              setNotice(message);
              dirtyRef.current = false;
              setDirty(false);
              setRefresh((value) => value + 1);
            }}
            onError={(message) => setError(message || null)}
          />
        </fieldset>
      </div>
      <ConfirmDialog
        open={pendingHref !== null}
        title="Leave without saving?"
        body="This section has unsaved changes. Leaving discards them."
        confirmLabel="Leave"
        cancelLabel="Stay"
        danger
        onConfirm={() => {
          const href = pendingHref;
          setPendingHref(null);
          dirtyRef.current = false;
          setDirty(false);
          if (href) {
            const url = new URL(href, window.location.origin);
            void navigate({
              to: url.pathname,
              search: Object.fromEntries(url.searchParams),
            });
          }
        }}
        onClose={() => setPendingHref(null)}
      />
    </AppShell>
  );
}
