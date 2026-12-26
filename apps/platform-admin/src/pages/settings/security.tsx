import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import {
  DEFAULT_PLATFORM_MFA_POLICY,
  normalizePlatformMfaPolicy,
  type MfaPolicy,
  type PlatformMfaPolicySettings,
  type TenantForcePolicy,
} from '../../lib/mfa';
import type { SettingsSectionProps } from './sections';
import { SxNote, SxPanel, SxSaveButton } from './settings-ui';

const PLATFORM_ROLES = [
  { key: 'SUPERADMIN', label: 'Superadmin' },
  { key: 'BILLING', label: 'Billing' },
  { key: 'SUPPORT', label: 'Support' },
  { key: 'READONLY', label: 'Read-only' },
] as const;

const POLICY_OPTIONS: { value: MfaPolicy; label: string }[] = [
  { value: 'required', label: 'Required' },
  { value: 'optional', label: 'Optional' },
  { value: 'disabled', label: 'Disabled' },
];

/**
 * Settings → Security (Auth group): MFA policy per platform role,
 * the tenant force for owner/admin, and the enrolment grace window.
 * SUPERADMIN-only — the registry hides the section entirely for other
 * roles (never a locked/read-only rendering), and this component
 * renders nothing for them as a second layer.
 */
export function SecuritySection({ onSaved, onError }: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [form, setForm] = useState<PlatformMfaPolicySettings>(
    DEFAULT_PLATFORM_MFA_POLICY,
  );
  const [loaded, setLoaded] = useState(false);
  const [savedForm, setSavedForm] = useState<PlatformMfaPolicySettings | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isSuperadmin) return;
    let cancelled = false;
    api('/settings/mfa-policy')
      .then((r) => readJson<unknown>(r))
      .then((body) => {
        if (cancelled) return;
        const normalized = normalizePlatformMfaPolicy(body);
        setForm(normalized);
        setSavedForm(normalized);
        setLoaded(true);
      })
      .catch((err) => {
        if (!cancelled) onError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
    // Load once; onError identity is not stable in the shell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, isSuperadmin]);

  if (!isSuperadmin) return null;

  async function save() {
    setBusy(true);
    onError('');
    try {
      const body = await api('/settings/mfa-policy', {
        method: 'PATCH',
        body: JSON.stringify(form),
      }).then((r) => readJson<unknown>(r));
      const normalized = normalizePlatformMfaPolicy(body ?? form);
      setForm(normalized);
      setSavedForm(normalized);
      setLoaded(true);
      onSaved('Security settings saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const policySelect = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    inherit = false,
  ) => (
    <label className="inline-field" key={label}>
      <span>{label}</span>
      <select
        value={value}
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
      >
        {inherit ? <option value="inherit">Inherit tenant policy</option> : null}
        {POLICY_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Security</h2>
          <p>Two-factor authentication policy.</p>
        </div>
      </div>
      <SxPanel
        glyph="S"
        title="Console roles"
        subtitle="MFA policy per platform role"
        tone="info"
        statusLabel={loaded ? 'Loaded' : 'Loading…'}
      >
        <div className="domain-config-grid">
          {PLATFORM_ROLES.map((role) =>
            policySelect(role.label, form.platform[role.key], (value) =>
              setForm((current) => ({
                ...current,
                platform: {
                  ...current.platform,
                  [role.key]: value as MfaPolicy,
                },
              })),
            ),
          )}
        </div>
        <SxNote tone="off">
          Required prompts enrolment at sign-in with no skip. Optional
          prompts with a skip. Disabled hides enrolment.
        </SxNote>
      </SxPanel>
      <SxPanel
        glyph="T"
        title="Tenant owners and admins"
        subtitle="Platform force over tenant policy"
        tone="info"
        statusLabel="Tenant force"
      >
        <div className="domain-config-grid">
          {policySelect(
            'Tenant owner',
            form.tenantForce.owner,
            (value) =>
              setForm((current) => ({
                ...current,
                tenantForce: {
                  ...current.tenantForce,
                  owner: value as TenantForcePolicy,
                },
              })),
            true,
          )}
          {policySelect(
            'Tenant admin',
            form.tenantForce.admin,
            (value) =>
              setForm((current) => ({
                ...current,
                tenantForce: {
                  ...current.tenantForce,
                  admin: value as TenantForcePolicy,
                },
              })),
            true,
          )}
          <label className="inline-field">
            <span>Grace days</span>
            <input
              type="number"
              min="0"
              max="90"
              value={form.graceDays}
              aria-label="Grace days"
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  graceDays: Math.max(
                    0,
                    Math.floor(Number(event.target.value) || 0),
                  ),
                }))
              }
            />
          </label>
        </div>
        <SxNote tone="off">
          Inherit leaves the tenant policy in charge. Grace days delay a
          required enrolment prompt after the policy starts applying.
        </SxNote>
        <SxSaveButton
          label="Save security settings"
          busy={busy}
          dirty={
            loaded &&
            savedForm !== null &&
            JSON.stringify(form) !== JSON.stringify(savedForm)
          }
          disabled={!loaded}
          onClick={() => void save()}
        />
      </SxPanel>
    </section>
  );
}
