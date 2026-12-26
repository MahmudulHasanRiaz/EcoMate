import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { authClient } from '../lib/better-auth-client';
import { baErrorMessage, type BaClientError } from '../lib/ba-auth-errors';
import { formatDateTime, formatStatus } from '../lib/format';
import { useLanguage } from '../lib/i18n';
import { userAvatarUrl, type MediaAsset } from '../lib/media';
import { profileMfaState } from '../lib/mfa';
import {
  canRevokeOtherSessions,
  normalizePlatformSessions,
  roleLabel,
  sessionDeviceLabel,
} from '../lib/users';
import { Avatar } from './avatar';
// Lazy: the media picker must not ride in the shell bundle for an
// avatar upload most operators never open.
const MediaPicker = lazy(() =>
  import('./media-picker').then((m) => ({ default: m.MediaPicker })),
);
import { ErrorNote, Loading, Modal, useToast } from './ui';
import type { PlatformSession, PlatformUser } from '../types';

/**
 * Profile + Change password + Shortcuts dialogs (centred modals from
 * the account menu, not pages).
 *
 * Profile is NOT a dead end (audit 2026-12-27): name edits inline
 * (Better Auth updateUser — the operator identity lives in BA; the
 * /auth/me shim is re-read after save and a name that did not stick
 * is reported, never faked), avatar via media library, change
 * password entry, 2FA state derived from the SAME policy derivation
 * as sign-in (profileMfaState — Required never reads Disabled/
 * optional) with a non-blocking setup/manage action to /account,
 * and own sessions/devices from GET /auth/me/sessions (absent =
 * hidden; current session marked, never revocable; revoke-others
 * via POST /auth/me/sessions/revoke-others). Last login renders
 * only when the backend
 * reports a real timestamp. No notifications prefs: no such API.
 */
export function ProfileDialog({
  open,
  onClose,
  onChangePassword,
}: {
  open: boolean;
  onClose: () => void;
  onChangePassword?: () => void;
}) {
  const { api, session, refreshProfile } = useAuth();
  const { pushToast } = useToast();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const [profile, setProfile] = useState<PlatformUser | null>(null);
  const [sessions, setSessions] = useState<PlatformSession[] | null>(null);
  const [revokeId, setRevokeId] = useState<string | null>(null);
  const [revokeOthersArmed, setRevokeOthersArmed] = useState(false);
  const [revokeOthersBusy, setRevokeOthersBusy] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [nameSaving, setNameSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    // Repeat opens keep the previous paint (no Loading flash) while
    // /auth/me refetches in the background.
    setRevokeId(null);
    setRevokeOthersArmed(false);
    api('/auth/me')
      .then((r) => readJson<PlatformUser>(r))
      .then((nextProfile) => {
        if (cancelled) return;
        setProfile(nextProfile);
        setNameDraft(nextProfile.name);
        // Own sessions/devices: the self endpoint, not the admin
        // /users/:id/sessions route. Shown only when it answers;
        // any failure hides the section (absent = hidden).
        api('/auth/me/sessions')
          .then((r) => readJson<unknown>(r))
          .then((payload) => {
            if (!cancelled) setSessions(normalizePlatformSessions(payload));
          })
          .catch(() => undefined);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, api]);

  const setAvatar = async (asset: MediaAsset | null) => {
    setAvatarSaving(true);
    setError(null);
    try {
      const updated = await api('/auth/me', {
        method: 'PATCH',
        body: JSON.stringify({ avatarAssetId: asset ? asset.id : null }),
      }).then((r) => readJson<PlatformUser>(r));
      setProfile(updated);
      await refreshProfile().catch((err) => {
        pushToast(
          `Avatar saved, but your profile could not be refreshed: ${errorMessage(err)}`,
          'error',
        );
      });
      pushToast(
        asset ? 'Avatar updated.' : 'Avatar removed. Showing your Gravatar photo or initials instead.',
        'success',
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAvatarSaving(false);
    }
  };

  const saveName = async () => {
    const name = nameDraft.trim();
    if (!name || !profile || name === profile.name) return;
    setNameSaving(true);
    setError(null);
    try {
      const { error: baError } = await authClient.updateUser({ name });
      if (baError) {
        throw new Error(baErrorMessage(baError as BaClientError, 'Could not save your name.'));
      }
      const next = await api('/auth/me').then((r) => readJson<PlatformUser>(r));
      setProfile(next);
      setNameDraft(next.name);
      await refreshProfile().catch(() => undefined);
      if (next.name !== name) {
        setError('Name was not saved by the server. Your profile still shows the old name.');
      } else {
        pushToast('Name updated.', 'success');
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setNameSaving(false);
    }
  };

  const revokeSession = async (sessionId: string) => {
    if (!profile) return;
    setError(null);
    try {
      await api(`/users/${profile.id}/sessions/${sessionId}`, {
        method: 'DELETE',
      }).then((r) => readJson(r));
      setSessions((rows) => rows?.filter((row) => row.id !== sessionId) ?? rows);
      setRevokeId(null);
      pushToast('Session revoked. The device is signed out.', 'success');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const revokeOtherSessions = async () => {
    setError(null);
    setRevokeOthersBusy(true);
    try {
      await api('/auth/me/sessions/revoke-others', { method: 'POST' }).then(
        (r) => readJson(r),
      );
      // Keep only the current session locally; refetch for truth.
      setSessions((rows) =>
        rows ? rows.filter((row) => row.current && !row.revoked) : rows,
      );
      setRevokeOthersArmed(false);
      pushToast('Other sessions revoked. Those devices are signed out.', 'success');
      api('/auth/me/sessions')
        .then((r) => readJson<unknown>(r))
        .then((payload) => setSessions(normalizePlatformSessions(payload)))
        .catch(() => undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRevokeOthersBusy(false);
    }
  };

  const user = profile ?? session?.user ?? null;
  const mfa = profile ? profileMfaState(profile) : null;
  const lastLogin =
    user?.lastLoginAt && !Number.isNaN(new Date(user.lastLoginAt).getTime())
      ? formatDateTime(user.lastLoginAt)
      : null;

  return (
    <>
    <Modal open={open} title={t('Profile')} onClose={onClose}>
      {error ? <ErrorNote message={error} /> : null}
      {user ? (
        <>
        <div className="profile-avatar-row">
          <Avatar
            name={user.name}
            email={user.email}
            avatarUrl={userAvatarUrl(user)}
            size="lg"
          />
          <button
            type="button"
            className="button"
            disabled={avatarSaving}
            onClick={() => setPickerOpen(true)}
          >
            {avatarSaving ? 'Saving…' : 'Choose from library'}
          </button>
          {user.avatarKey ? (
            <button
              type="button"
              className="button button--ghost"
              disabled={avatarSaving}
              onClick={() => void setAvatar(null)}
            >
              Remove
            </button>
          ) : null}
        </div>
        <dl className="detail-list">
          <dt>{t('Name')}</dt>
          <dd>
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                aria-label={t('Name')}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                disabled={!profile || nameSaving}
                style={{ minWidth: 180 }}
              />
              <button
                type="button"
                className="button button--sm"
                disabled={!profile || nameSaving || !nameDraft.trim() || nameDraft.trim() === profile.name}
                onClick={() => void saveName()}
              >
                {nameSaving ? 'Saving…' : t('Save')}
              </button>
            </span>
          </dd>
          <dt>Email</dt>
          <dd>{user.email}</dd>
          <dt>{t('Role')}</dt>
          <dd>{roleLabel(user.role)}</dd>
          {user.status ? (
            <>
              <dt>Status</dt>
              <dd>{formatStatus(user.status)}</dd>
            </>
          ) : null}
          {lastLogin ? (
            <>
              <dt>Last login</dt>
              <dd>{lastLogin}</dd>
            </>
          ) : null}
          <dt>Two-factor auth</dt>
          <dd>
            {mfa ? (
              <>
                <span className={`badge badge--${mfa.tone}`}>{t(mfa.badge)}</span>{' '}
                {mfa.note ? <span>{mfa.note}</span> : null}
              </>
            ) : (
              'Loading…'
            )}
          </dd>
        </dl>
        {sessions && sessions.length > 0 ? (
          <>
            <h3>{t('Sessions & devices')}</h3>
            {canRevokeOtherSessions(sessions) ? (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginBottom: 4 }}>
                {revokeOthersArmed ? (
                  <>
                    <button
                      type="button"
                      className="button button--sm button--danger"
                      disabled={revokeOthersBusy}
                      onClick={() => void revokeOtherSessions()}
                    >
                      {t('Revoke other sessions')}
                    </button>
                    <button type="button" className="button button--sm button--ghost" onClick={() => setRevokeOthersArmed(false)}>
                      {t('Cancel')}
                    </button>
                  </>
                ) : (
                  <button type="button" className="button button--sm button--ghost" onClick={() => setRevokeOthersArmed(true)}>
                    {t('Revoke other sessions')}
                  </button>
                )}
              </div>
            ) : null}
            <ul className="detail-list" style={{ listStyle: 'none', padding: 0 }}>
              {sessions.filter((row) => !row.revoked).map((row) => (
                <li key={row.id} style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', padding: '4px 0' }}>
                  <span>
                    {row.userAgent ? sessionDeviceLabel(row.userAgent) : t('Unknown device')}
                    {row.current ? (
                      <>
                        {' '}
                        <span className="badge badge--accent">{t('This device')}</span>
                      </>
                    ) : null}
                    {row.ipAddress ? ` · ${row.ipAddress}` : ''}
                    {row.lastUsedAt ? ` · ${formatDateTime(row.lastUsedAt)}` : ''}
                  </span>
                  {row.current ? null : revokeId === row.id ? (
                    <span style={{ display: 'inline-flex', gap: 6 }}>
                      <button type="button" className="button button--sm button--danger" onClick={() => void revokeSession(row.id)}>
                        {t('Revoke')}
                      </button>
                      <button type="button" className="button button--sm button--ghost" onClick={() => setRevokeId(null)}>
                        {t('Cancel')}
                      </button>
                    </span>
                  ) : (
                    <button type="button" className="button button--sm button--ghost" onClick={() => setRevokeId(row.id)}>
                      {t('Revoke')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        </>
      ) : (
        <Loading label="Loading profile…" />
      )}
      <div className="dialog-actions">
        {mfa?.action ? (
          <button
            type="button"
            className={mfa.action === 'setup' ? 'button button--accent' : 'button'}
            onClick={() => {
              onClose();
              void navigate({ to: '/account', hash: 'two-factor' });
            }}
          >
            {mfa.action === 'setup' ? t('Set up two-factor') : t('Manage two-factor')}
          </button>
        ) : null}
        {onChangePassword ? (
          <button type="button" className="button" onClick={onChangePassword}>
            {t('Change password')}
          </button>
        ) : null}
        <button type="button" className="button" onClick={onClose}>
          {t('Close')}
        </button>
      </div>
    </Modal>
    {pickerOpen ? (
      <Suspense fallback={null}>
        <MediaPicker
          open={pickerOpen}
      onClose={() => setPickerOpen(false)}
      onSelect={(asset) => {
        setPickerOpen(false);
        void setAvatar(asset);
      }}
      kinds={['image']}
          title="Choose avatar from media library"
        />
      </Suspense>
    ) : null}
    </>
  );
}

const SHORTCUTS: { keys: string; label: string }[] = [
  { keys: '⌘K / Ctrl+K', label: 'Search the console' },
  { keys: 'C', label: 'Command actions' },
  { keys: '↑ ↓', label: 'Move in menus and results' },
  { keys: 'Enter', label: 'Open the selected item' },
  { keys: 'Esc', label: 'Close menu or dialog' },
];

export function ShortcutsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  return (
    <Modal open={open} title={t('Keyboard shortcuts')} onClose={onClose}>
      <dl className="detail-list">
        {SHORTCUTS.map((row) => (
          <span key={row.keys} style={{ display: 'contents' }}>
            <dt><kbd>{row.keys}</kbd></dt>
            <dd>{t(row.label)}</dd>
          </span>
        ))}
      </dl>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>
          {t('Close')}
        </button>
      </div>
    </Modal>
  );
}

export function ChangePasswordDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { api } = useAuth();
  const { pushToast } = useToast();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Fresh fields on every open.
  useEffect(() => {
    if (!open) return;
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError(null);
    setBusy(false);
  }, [open ]);

  async function changePassword(event: React.FormEvent) {
    event.preventDefault();
    if (newPassword !== confirmPassword) {
      setError('The new passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      }).then((r) => readJson(r));
      pushToast(
        'Password changed. All other sessions were signed out.',
        'success',
      );
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title="Change password" onClose={onClose}>
      <p className="muted-note">12+ characters · other sessions sign out</p>
      {error ? <ErrorNote message={error} /> : null}
      <form className="inline-form" onSubmit={changePassword}>
        <label>
          Current password
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            required
            autoComplete="current-password"
          />
        </label>
        <label>
          New password
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            minLength={12}
            required
            autoComplete="new-password"
          />
        </label>
        <label>
          Confirm new password
          <input
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            minLength={12}
            required
            autoComplete="new-password"
          />
        </label>
        <div className="form-actions dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="button button--accent"
            disabled={
              busy ||
              currentPassword === '' ||
              newPassword.length < 12 ||
              newPassword !== confirmPassword
            }
            title={
              newPassword !== '' && newPassword !== confirmPassword
                ? 'The new passwords do not match.'
                : undefined
            }
          >
            {busy ? 'Changing…' : 'Change password'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
