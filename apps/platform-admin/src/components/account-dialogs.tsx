import { lazy, Suspense, useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatDateTime, formatStatus } from '../lib/format';
import { userAvatarUrl, type MediaAsset } from '../lib/media';
import { roleLabel } from '../lib/users';
import { Avatar } from './avatar';
// Lazy: the media picker must not ride in the shell bundle for an
// avatar upload most operators never open.
const MediaPicker = lazy(() =>
  import('./media-picker').then((m) => ({ default: m.MediaPicker })),
);
import { ErrorNote, Modal, useToast } from './ui';
import type { PlatformUser } from '../types';

interface MfaStatus {
  enabled: boolean;
  required: boolean;
}

/**
 * Profile + Change password dialogs (live StackMate: centred ~480px
 * modals reached from the account menu, not pages).
 *
 * DECISION (apply round): the dialogs cover identity + password only.
 * MFA setup / verify / disable + recovery codes stay on the /account
 * page — the QR enrollment flow (scan + manual key + verify + one-time
 * recovery codes) is too large for a 480px dialog, and /account remains
 * the MFA management surface. The Profile dialog's 2FA row links there
 * ("Manage two-factor"), so MFA is one click away, never dropped.
 *
 * Name is READ-ONLY in the Profile dialog: PATCH /auth/me is avatar-only,
 * and the /account page shows the name read-only too. Adding name editing
 * is a separate backend decision, not part of this round.
 *
 * Avatar (StackMate M-23, ported): pick from the media library (or upload
 * new from the same place) or remove the custom photo. Avatar updates
 * PATCH immediately (separate from anything else in this dialog); Remove
 * clears back to Gravatar/initials.
 */
export function ProfileDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { api, session, refreshProfile } = useAuth();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [profile, setProfile] = useState<PlatformUser | null>(null);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Avatar: the media picker opens as a sibling dialog.
  const [pickerOpen, setPickerOpen] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError(null);
    setProfile(null);
    setMfaStatus(null);
    api('/auth/me')
      .then((r) => readJson<PlatformUser>(r))
      .then((nextProfile) => {
        if (cancelled) return;
        setProfile(nextProfile);
        setMfaStatus({
          enabled: nextProfile.mfaEnabled ?? false,
          required: nextProfile.mfaRequired ?? false,
        });
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, api]);

  // Avatar updates PATCH immediately: the picker hands back a media
  // asset; its id is sent and the API stores the asset's object key
  // (image-only). Remove clears it back to Gravatar/initials. The
  // session user is refreshed so the account menu updates at once.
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

  const user = profile ?? session?.user ?? null;

  return (
    <>
    <Modal open={open} title="Profile" onClose={onClose}>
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
        <p className="muted-note">
          Your photo — shown in the account menu and the users list.
          Without one, your Gravatar photo shows, or your initials.
        </p>
        <dl className="detail-list">
          <dt>Name</dt>
          <dd>{user.name}</dd>
          <dt>Email</dt>
          <dd>{user.email}</dd>
          <dt>Role</dt>
          <dd>{roleLabel(user.role)}</dd>
          {user.status ? (
            <>
              <dt>Status</dt>
              <dd>{formatStatus(user.status)}</dd>
            </>
          ) : null}
          <dt>Last login</dt>
          <dd>{formatDateTime(user.lastLoginAt)}</dd>
          <dt>Two-factor auth</dt>
          <dd>
            {mfaStatus ? (
              <>
                <span
                  className={`badge badge--${mfaStatus.enabled ? 'accent' : 'neutral'}`}
                >
                  {mfaStatus.enabled ? 'Enabled' : 'Disabled'}
                </span>{' '}
                {mfaStatus.enabled
                  ? ''
                  : mfaStatus.required
                    ? 'Required for superadmin accounts.'
                    : 'Optional for your role.'}
              </>
            ) : (
              'Loading…'
            )}
          </dd>
        </dl>
        </>
      ) : (
        <p className="muted-note">Loading profile…</p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="button"
          onClick={() => {
            onClose();
            void navigate({ to: '/account' });
          }}
        >
          Manage two-factor
        </button>
        <button type="button" className="button" onClick={onClose}>
          Close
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
      <p className="muted-note">
        At least 12 characters. Changing your password signs out all other
        sessions.
      </p>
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
