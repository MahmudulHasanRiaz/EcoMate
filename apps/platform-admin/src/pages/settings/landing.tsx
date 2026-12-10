import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxDisclosure,
  SxNote,
  SxPanel,
  SxSteps,
  SxToggle,
} from './settings-ui';

/**
 * Landing settings (Batch 1, items 2 + 5): the default locale a
 * first-time visitor sees and the search-engine indexing flag. The
 * indexing toggle is a kill-switch: off = the landing serves noindex
 * meta + robots disallow-all + an empty sitemap. When the
 * SEO_INDEXING_ENABLED env var is set it wins over this toggle, and the
 * section says so instead of letting the toggle look effective.
 */
export function LandingSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api } = useAuth();
  const [defaultLocale, setDefaultLocale] = useState<'en' | 'bn'>('en');
  const [seoIndexingEnabled, setSeoIndexingEnabled] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!settings) return;
    setDefaultLocale(settings.landing.defaultLocale);
    setSeoIndexingEnabled(settings.landing.seoIndexingEnabled);
  }, [settings]);

  if (!settings) return null;

  const envWins = settings.landing.seoIndexingSource === 'env';

  async function saveLanding() {
    setBusy(true);
    onError('');
    try {
      await api('/settings/landing', {
        method: 'PATCH',
        body: JSON.stringify({
          defaultLocale,
          seoIndexingEnabled,
        }),
      }).then((r) => readJson(r));
      onSaved('Landing settings saved.');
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
          <h2>Landing</h2>
          <p>Default language and search indexing.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">
            {defaultLocale === 'en' ? 'English' : 'Bangla'} first
          </SxChip>
          <SxChip tone={seoIndexingEnabled ? 'ready' : 'off'}>
            Indexing {seoIndexingEnabled ? 'on' : 'off'}
          </SxChip>
          {envWins ? <SxChip tone="incomplete">Env controlled</SxChip> : null}
        </span>
      </div>

      <SxPanel
        glyph={defaultLocale === 'en' ? 'EN' : 'BN'}
        title="Default locale"
        subtitle="First-time visitors only"
        tone="info"
        statusLabel={defaultLocale === 'en' ? 'English' : 'Bangla'}
      >
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Default locale</span>
            <select
              value={defaultLocale}
              onChange={(event) =>
                setDefaultLocale(event.target.value as 'en' | 'bn')
              }
              aria-label="Default locale"
            >
              <option value="en">English</option>
              <option value="bn">Bangla</option>
            </select>
          </label>
        </div>
        <SxNote tone="off">
          Visitors who already picked a language keep their choice.
        </SxNote>
      </SxPanel>

      <SxPanel
        glyph="SEO"
        title="Search indexing"
        subtitle="Allow search engines to index"
        tone={seoIndexingEnabled ? 'ready' : 'off'}
        statusLabel={envWins ? 'Env controlled' : undefined}
        toggle={
          <SxToggle
            checked={seoIndexingEnabled}
            onChange={setSeoIndexingEnabled}
            label="Allow search engines to index the landing"
            disabled={envWins}
          />
        }
      >
        {envWins ? (
          <SxNote tone="incomplete">
            SEO_INDEXING_ENABLED is set — this toggle is read-only.
          </SxNote>
        ) : !seoIndexingEnabled ? (
          <SxNote tone="off">
            Hidden from search engines — keep off on staging.
          </SxNote>
        ) : null}
        <SxDisclosure title="How indexing control works">
          <SxSteps
            steps={[
              'Off serves noindex meta, robots disallow-all and an empty sitemap.',
              'If SEO_INDEXING_ENABLED is set, it wins and this toggle is read-only.',
              'Unset that variable in the stack env to manage indexing here.',
            ]}
          />
        </SxDisclosure>
      </SxPanel>

      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          disabled={busy}
          onClick={() => void saveLanding()}
        >
          {busy ? 'Saving…' : 'Save landing settings'}
        </button>
      </div>
    </section>
  );
}
