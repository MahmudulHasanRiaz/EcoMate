import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import {
  PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS,
  PLATFORM_MEDIA_RETENTION_MAX_MONTHS,
  PLATFORM_MEDIA_RETENTION_MIN_MONTHS,
  parsePlatformRetentionInput,
} from '../../lib/retention';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxDisclosure, SxNote, SxPanel, SxSteps } from './settings-ui';

/**
 * Media retention (Slice 3): how long the platform's own media is kept.
 *
 * Platform-owned media (the console media library) is retained in whole
 * months and deleted by the hourly `media-retention` job once older than
 * the cutoff. Assets the live site still references (published landing
 * content, case studies, blog posts, reviews, branding, avatars) are
 * never deleted by the job.
 *
 * Tenant media (Unified Inbox attachments) is NOT set here: it resolves
 * per tenant — tenant override (Tenant → Media retention) > plan
 * `limits.mediaRetentionDays` (Plans → version → Media retention) >
 * 30-day default — and the tenant backend expires it.
 */
export function RetentionSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [months, setMonths] = useState(
    String(PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS),
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setMonths(
      String(
        settings.retention?.platformMediaRetentionMonths ??
          PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS,
      ),
    );
  }, [settings]);

  if (!settings) return null;

  const stored = settings.retention !== undefined;

  async function save() {
    const parsed = parsePlatformRetentionInput(months);
    if (!parsed.ok) {
      onError(parsed.error);
      return;
    }
    setBusy(true);
    onError('');
    try {
      await api('/settings/retention', {
        method: 'PATCH',
        body: JSON.stringify({
          platformMediaRetentionMonths: parsed.months,
        }),
      }).then((r) => readJson(r));
      onSaved('Media retention saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Media retention</h2>
          <p>Platform media library lifetime.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">{months || '—'} months</SxChip>
          <SxChip tone={stored ? 'ready' : 'off'}>
            {stored
              ? 'Stored value'
              : `Default ${PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS} months`}
          </SxChip>
          <SxChip>Tenant media set elsewhere</SxChip>
        </span>
      </div>

      <SxPanel
        glyph="R"
        title="Platform media"
        subtitle="Hourly cleanup after cutoff"
        tone={stored ? 'ready' : 'info'}
        statusLabel={stored ? 'Stored' : 'Default'}
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Platform media retention (months)</span>
            <input
              type="number"
              min={PLATFORM_MEDIA_RETENTION_MIN_MONTHS}
              max={PLATFORM_MEDIA_RETENTION_MAX_MONTHS}
              value={months}
              onChange={(event) => setMonths(event.target.value)}
              aria-label="Platform media retention in months"
            />
          </label>
        </div>
        <SxNote tone={stored ? 'ready' : 'off'}>
          {stored
            ? 'Stored value in effect — referenced files are never deleted.'
            : `No stored value — platform default of ${PLATFORM_MEDIA_RETENTION_DEFAULT_MONTHS} months applies.`}
        </SxNote>
        <SxDisclosure title="What gets deleted, what does not">
          <SxSteps
            steps={[
              'The hourly cleanup job deletes unreferenced library files older than the cutoff.',
              'Files the live site still uses are never deleted.',
              'Tenant inbox media is not set here: 30 days by default, extended per tenant or per plan.',
            ]}
          />
        </SxDisclosure>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void save()}
            disabled={busy}
          >
            {busy ? 'Saving…' : 'Save media retention'}
          </button>
        </div>
      </SxPanel>
    </section>
  );
}
