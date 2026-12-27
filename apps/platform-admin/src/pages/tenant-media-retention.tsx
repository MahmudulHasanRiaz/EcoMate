import { useEffect, useState } from 'react';
import { useAuth } from '../auth';
import { plainActionError, readJson } from '../lib/api';
import {
  MEDIA_RETENTION_MAX_DAYS,
  MEDIA_RETENTION_MIN_DAYS,
  effectiveMediaRetentionDays,
  parseMediaRetentionInput,
} from '../lib/retention';
import type { Tenant } from '../types';
import { ConfirmDialog, InfoTip } from '../components/ui';

/**
 * Media retention card for the tenant detail page (Slice 3): the
 * per-tenant override for how long this tenant's inbox media/file
 * content is kept. Empty = inherit (plan `limits.mediaRetentionDays`,
 * else the 30-day default). A set value must extend retention
 * (30–3650 days) — it can never shorten it below the default.
 *
 * Only the attachment is ever expired: the message row, its text, and
 * its delivery status stay intact (the backend records expiry as
 * `mediaStatus: EXPIRED`). The override takes effect on the backend's
 * next cleanup run — no refresh push is needed.
 */
export function TenantMediaRetentionCard({
  tenant,
  onChanged,
}: {
  tenant: Tenant;
  onChanged: () => void;
}) {
  const { api } = useAuth();
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmShorten, setConfirmShorten] = useState<number | null>(null);

  const planVersion =
    tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
  const planDays =
    typeof planVersion?.limits?.mediaRetentionDays === 'number'
      ? (planVersion.limits.mediaRetentionDays as number)
      : null;
  const effective = effectiveMediaRetentionDays({
    tenantOverrideDays: tenant.mediaRetentionDays ?? null,
    planDays,
  });

  useEffect(() => {
    setDays(
      tenant.mediaRetentionDays === null ||
        tenant.mediaRetentionDays === undefined
        ? ''
        : String(tenant.mediaRetentionDays),
    );
  }, [tenant.mediaRetentionDays]);

  async function save() {
    const parsed = parseMediaRetentionInput(days);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/tenants/${tenant.id}/media-retention`, {
        method: 'PATCH',
        body: JSON.stringify({ mediaRetentionDays: parsed.days }),
      }).then((r) => readJson(r));
      setNotice(
        parsed.days === null
          ? 'Override cleared — the tenant now inherits the plan / 30-day default.'
          : `Media retention override saved: ${parsed.days} days.`,
      );
      onChanged();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>
            Media retention
            <InfoTip text="How long this tenant's inbox media (photos, videos, voice messages) is kept. The message text is never deleted — only the media file expires." />
          </h2>
        </div>
      </div>
      {error ? <p className="muted-note">{error}</p> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Retention override (days)</span>
          <input
            type="number"
            min={MEDIA_RETENTION_MIN_DAYS}
            max={MEDIA_RETENTION_MAX_DAYS}
            value={days}
            placeholder="Inherit"
            onChange={(event) => setDays(event.target.value)}
            aria-label="Media retention override in days"
          />
        </label>
      </div>
      <p className="muted-note">
        Effective retention: {effective.days} days (
        {effective.source === 'tenant-override'
          ? 'this override'
          : effective.source === 'plan'
            ? `plan allows ${planDays} days`
            : '30-day platform default'}
        ). Leave empty to inherit.
      </p>
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={() => {
            const parsed = parseMediaRetentionInput(days);
            if (!parsed.ok) {
              setError(parsed.error);
              return;
            }
            const nextEffective = effectiveMediaRetentionDays({
              tenantOverrideDays: parsed.days,
              planDays,
            }).days;
            // Shortening retention can expire media sooner — confirm.
            if (nextEffective < effective.days) {
              setConfirmShorten(nextEffective);
              return;
            }
            void save();
          }}
          disabled={busy || days.trim() === (tenant.mediaRetentionDays == null ? '' : String(tenant.mediaRetentionDays))}
          title={
            days.trim() === (tenant.mediaRetentionDays == null ? '' : String(tenant.mediaRetentionDays))
              ? 'No changes to save yet'
              : undefined
          }
        >
          {busy ? 'Saving…' : 'Save media retention'}
        </button>
      </div>
      {confirmShorten !== null ? (
        <ConfirmDialog
          open
          title="Shorten media retention?"
          body={`Retention drops from ${effective.days} to ${confirmShorten} days. Media older than ${confirmShorten} days expires on the next cleanup run; message text stays.`}
          confirmLabel="Shorten retention"
          danger
          busy={busy}
          onConfirm={() => {
            setConfirmShorten(null);
            void save();
          }}
          onClose={() => setConfirmShorten(null)}
        />
      ) : null}
    </section>
  );
}
