import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import {
  canPublish, type PublishInput, type TemplateRelease,
} from '../../lib/template-releases';
import type { SettingsSectionProps } from './sections';
import { SxChip, SxPanel } from './settings-ui';

/**
 * TemplateRelease publish (T3/S6): deployed catalog versions
 * only — an undeployed version never appears here, so it can
 * never be published. Publish needs a passing budget report
 * reference within the manifest caps (no report, no button;
 * the server re-validates). Deprecated leaves the tenant
 * gallery for new applies; websites on it keep running.
 * Text-less: labels and chips only.
 */
export function TemplateReleasesSection({
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [templates, setTemplates] = useState<TemplateRelease[] | null>(null);
  const [inputs, setInputs] = useState<Record<string, PublishInput>>({});
  const [busy, setBusy] = useState('');

  useEffect(() => {
    api('/template-releases')
      .then((r) => readJson<{ templates: TemplateRelease[] }>(r))
      .then((v) => setTemplates(v.templates))
      .catch((err) => onError(errorMessage(err)));
    // Loads once; publish/deprecate refresh from the response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const inputFor = (t: TemplateRelease): PublishInput =>
    inputs[`${t.templateId}@${t.version}`] ?? {
      budgetReportRef: t.budgetReportRef ?? '',
      deltaJsKiBGzip: t.deltaJsKiBGzip?.toString() ?? '',
      deltaCssKiBGzip: t.deltaCssKiBGzip?.toString() ?? '',
    };

  const setInput = (t: TemplateRelease, patch: Partial<PublishInput>) =>
    setInputs((prev) => ({
      ...prev,
      [`${t.templateId}@${t.version}`]: { ...inputFor(t), ...patch },
    }));

  async function act(t: TemplateRelease, action: 'publish' | 'deprecate') {
    const key = `${t.templateId}@${t.version}`;
    setBusy(key);
    onError('');
    try {
      const input = inputFor(t);
      const v = await api(`/template-releases/${action}`, {
        method: 'POST',
        body: JSON.stringify({
          templateId: t.templateId,
          version: t.version,
          ...(action === 'publish'
            ? {
                budgetReportRef: input.budgetReportRef.trim(),
                deltaJsKiBGzip: Number(input.deltaJsKiBGzip),
                deltaCssKiBGzip: Number(input.deltaCssKiBGzip),
              }
            : {}),
        }),
      }).then((r) => readJson<{ templates: TemplateRelease[] }>(r));
      setTemplates(v.templates);
      onSaved(
        action === 'publish'
          ? 'Template release published.'
          : 'Template release deprecated.',
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  const statusChip = (t: TemplateRelease) => (
    <SxChip
      tone={t.status === 'PUBLISHED' ? 'ready' : t.status === 'DEPRECATED' ? 'off' : 'incomplete'}
    >
      {t.status === 'PUBLISHED'
        ? 'Published'
        : t.status === 'DEPRECATED'
          ? 'Deprecated'
          : 'Draft'}
    </SxChip>
  );

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Template releases</h2>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">
            {(templates ?? []).filter((t) => t.status === 'PUBLISHED').length}
            {' / '}
            {(templates ?? []).length} Published
          </SxChip>
        </span>
      </div>

      {(templates ?? []).map((t) => {
        const input = inputFor(t);
        const key = `${t.templateId}@${t.version}`;
        return (
          <SxPanel
            key={key}
            glyph={t.name.en.slice(0, 1)}
            title={`${t.name.en} ${t.version}`}
            tone={t.status === 'PUBLISHED' ? 'info' : 'incomplete'}
            statusLabel={t.status === 'PUBLISHED' ? 'Published' : t.status === 'DEPRECATED' ? 'Deprecated' : 'Draft'}
          >
            <span className="sx-chips">
              {statusChip(t)}
              <SxChip tone="info">
                JS ≤ {t.budgetCapsKiBGzip.deltaJs} KiB · CSS ≤{' '}
                {t.budgetCapsKiBGzip.deltaCss} KiB
              </SxChip>
              {t.publishedAt && <SxChip tone="info">{t.publishedAt}</SxChip>}
            </span>
            <div className="domain-config-grid">
              <label className="inline-field">
                <span>Budget report reference</span>
                <input
                  value={input.budgetReportRef}
                  onChange={(e) => setInput(t, { budgetReportRef: e.target.value })}
                  aria-label="Budget report reference"
                />
              </label>
              <label className="inline-field">
                <span>Delta JS KiB gzip</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={input.deltaJsKiBGzip}
                  onChange={(e) => setInput(t, { deltaJsKiBGzip: e.target.value })}
                  aria-label="Delta JS KiB gzip"
                />
              </label>
              <label className="inline-field">
                <span>Delta CSS KiB gzip</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={input.deltaCssKiBGzip}
                  onChange={(e) => setInput(t, { deltaCssKiBGzip: e.target.value })}
                  aria-label="Delta CSS KiB gzip"
                />
              </label>
            </div>
            <div className="progress-actions">
              {canPublish(t, input) && t.status !== 'PUBLISHED' && (
                <button
                  type="button"
                  className="button button--accent"
                  onClick={() => void act(t, 'publish')}
                  disabled={busy === key}
                >
                  {busy === key ? 'Publishing…' : 'Publish'}
                </button>
              )}
              {t.status === 'PUBLISHED' && (
                <button
                  type="button"
                  className="button"
                  onClick={() => void act(t, 'deprecate')}
                  disabled={busy === key}
                >
                  {busy === key ? 'Deprecating…' : 'Deprecate'}
                </button>
              )}
            </div>
          </SxPanel>
        );
      })}
    </section>
  );
}
