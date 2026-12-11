import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxLabel,
  SxMissing,
  SxNote,
  SxPanel,
  SxToggle,
  type SxTone,
} from './settings-ui';

/**
 * Tracking settings: EcoMate's own GA4 / Clarity / Google Ads tags for
 * the SaaS landing page and this console. Meta and TikTok reuse the
 * pixel + token from Settings → Ad tracking (entered once, shown here
 * read-only). Nothing loads or sends until an ID is saved here; the
 * GA4 api_secret is stored encrypted and never returned (blank = keep
 * the saved secret, clear checkbox removes it).
 */
interface OwnTracking {
  ga4: {
    measurementId: string;
    hasApiSecret: boolean;
    configured: boolean;
    serverConfigured: boolean;
    enabled: boolean;
  };
  clarity: { projectId: string; configured: boolean; enabled: boolean };
  googleAds: {
    conversionId: string;
    signupLabel: string;
    leadLabel: string;
    configured: boolean;
    enabled: boolean;
  };
  consentRequired: boolean;
  meta: { pixelId: string; hasToken: boolean; enabled: boolean };
  tiktok: { pixelId: string; hasToken: boolean; enabled: boolean };
}

const toneOf = (configured: boolean, enabled: boolean): SxTone =>
  configured ? 'ready' : enabled ? 'incomplete' : 'off';

export function TrackingSection({ onSaved, onError }: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [config, setConfig] = useState<OwnTracking | null>(null);
  const [ga4Id, setGa4Id] = useState('');
  const [ga4Secret, setGa4Secret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [ga4Enabled, setGa4Enabled] = useState(true);
  const [clarityId, setClarityId] = useState('');
  const [clarityEnabled, setClarityEnabled] = useState(true);
  const [adsId, setAdsId] = useState('');
  const [adsSignupLabel, setAdsSignupLabel] = useState('');
  const [adsLeadLabel, setAdsLeadLabel] = useState('');
  const [adsEnabled, setAdsEnabled] = useState(true);
  const [consentRequired, setConsentRequired] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api('/settings/own-tracking')
      .then((r) => readJson<OwnTracking>(r))
      .then((data) => {
        if (cancelled) return;
        setConfig(data);
        setGa4Id(data.ga4.measurementId);
        setGa4Enabled(data.ga4.enabled);
        setClarityId(data.clarity.projectId);
        setClarityEnabled(data.clarity.enabled);
        setAdsId(data.googleAds.conversionId);
        setAdsSignupLabel(data.googleAds.signupLabel);
        setAdsLeadLabel(data.googleAds.leadLabel);
        setAdsEnabled(data.googleAds.enabled);
        setConsentRequired(data.consentRequired === true);
      })
      .catch((err: unknown) => {
        if (!cancelled) onError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
    // Load once on mount; onError is a stable shell callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!config) return null;

  async function save() {
    if (!isSuperadmin) return;
    setBusy(true);
    onError('');
    try {
      const body: Record<string, unknown> = {
        ga4MeasurementId: ga4Id.trim(),
        ga4Enabled,
        clarityProjectId: clarityId.trim(),
        clarityEnabled,
        googleAdsConversionId: adsId.trim(),
        googleAdsSignupLabel: adsSignupLabel.trim(),
        googleAdsLeadLabel: adsLeadLabel.trim(),
        googleAdsEnabled: adsEnabled,
        consentRequired,
      };
      if (clearSecret) body.ga4ApiSecret = '';
      else if (ga4Secret) body.ga4ApiSecret = ga4Secret;
      const next = await api('/settings/own-tracking', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson<OwnTracking>(r));
      setConfig(next);
      setGa4Secret('');
      setClearSecret(false);
      onSaved('Tracking settings saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const ga4Pieces = [
    { label: 'Measurement ID', done: Boolean(ga4Id.trim()) },
    {
      label: 'API secret',
      done: Boolean(ga4Secret || (config.ga4.hasApiSecret && !clearSecret)),
    },
  ];
  const clarityPieces = [
    { label: 'Project ID', done: Boolean(clarityId.trim()) },
  ];
  const adsPieces = [
    { label: 'Conversion ID', done: Boolean(adsId.trim()) },
    { label: 'Signup label', done: Boolean(adsSignupLabel.trim()) },
    { label: 'Lead label', done: Boolean(adsLeadLabel.trim()) },
  ];
  const missingOf = (pieces: { label: string; done: boolean }[]) =>
    pieces.filter((piece) => !piece.done).map((piece) => piece.label);

  const sharedTone: SxTone =
    config.meta.pixelId && config.tiktok.pixelId
      ? 'ready'
      : config.meta.pixelId || config.tiktok.pixelId
        ? 'incomplete'
        : 'off';

  const sharedChips = (
    label: string,
    shared: { pixelId: string; hasToken: boolean; enabled: boolean },
  ) => (
    <span className="sx-chips">
      <SxChip tone={shared.pixelId ? 'ready' : 'incomplete'}>
        {shared.pixelId ? `${label} · pixel ${shared.pixelId}` : `${label} · no pixel`}
      </SxChip>
      {shared.pixelId ? (
        <SxChip tone={shared.hasToken ? 'ready' : 'info'}>
          {shared.hasToken ? 'Server token saved' : 'Browser only'}
        </SxChip>
      ) : null}
      {!shared.enabled ? <SxChip tone="off">Disabled</SxChip> : null}
    </span>
  );

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Tracking</h2>
          <p>
            EcoMate&apos;s own tags on the landing page and console — no
            ID saved, nothing loads.
          </p>
        </div>
      </div>

      <SxPanel
        glyph="G4"
        title="Google Analytics 4"
        subtitle="Browser tag + server events"
        tone={toneOf(config.ga4.configured, ga4Enabled)}
        statusLabel={
          config.ga4.configured
            ? config.ga4.serverConfigured
              ? 'Browser + server'
              : 'Browser only'
            : undefined
        }
        segments={{
          done: ga4Pieces.filter((piece) => piece.done).length,
          total: ga4Pieces.length,
        }}
        toggle={
          <SxToggle
            checked={ga4Enabled}
            onChange={setGa4Enabled}
            label="Enable Google Analytics 4"
            disabled={!isSuperadmin}
          />
        }
      >
        {ga4Enabled && !ga4Id.trim() ? (
          <SxMissing items={['Measurement ID']} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={Boolean(config.ga4.measurementId)}>
              Measurement ID
            </SxLabel>
            <input
              value={ga4Id}
              onChange={(e) => setGa4Id(e.target.value)}
              placeholder="G-XXXXXXXXXX"
              aria-label="GA4 measurement ID"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={config.ga4.hasApiSecret}>
              API secret (server events)
            </SxLabel>
            <input
              type="password"
              value={ga4Secret}
              onChange={(e) => setGa4Secret(e.target.value)}
              placeholder={
                config.ga4.hasApiSecret
                  ? 'Secret saved — leave blank to keep it'
                  : 'No secret saved'
              }
              aria-label="GA4 API secret"
              name="ga4-api-secret"
              autoComplete="new-password"
              disabled={!isSuperadmin || clearSecret}
            />
          </label>
        </div>
        {config.ga4.hasApiSecret ? (
          <div className="domain-flags">
            <label>
              <input
                type="checkbox"
                checked={clearSecret}
                onChange={(e) => setClearSecret(e.target.checked)}
                disabled={!isSuperadmin}
              />
              Clear the saved secret
            </label>
          </div>
        ) : null}
      </SxPanel>

      <SxPanel
        glyph="Cl"
        title="Microsoft Clarity"
        subtitle="Heatmaps and session recordings"
        tone={toneOf(config.clarity.configured, clarityEnabled)}
        statusLabel={config.clarity.configured ? 'Configured' : undefined}
        segments={{
          done: clarityPieces.filter((piece) => piece.done).length,
          total: clarityPieces.length,
        }}
        toggle={
          <SxToggle
            checked={clarityEnabled}
            onChange={setClarityEnabled}
            label="Enable Microsoft Clarity"
            disabled={!isSuperadmin}
          />
        }
      >
        {clarityEnabled && !config.clarity.configured ? (
          <SxMissing items={missingOf(clarityPieces)} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={Boolean(config.clarity.projectId)}>
              Project ID
            </SxLabel>
            <input
              value={clarityId}
              onChange={(e) => setClarityId(e.target.value)}
              placeholder="e.g. ab12cd34ef"
              aria-label="Clarity project ID"
              disabled={!isSuperadmin}
            />
          </label>
        </div>
      </SxPanel>

      <SxPanel
        glyph="Ad"
        title="Google Ads"
        subtitle="Conversion tag — labels from each conversion action"
        tone={toneOf(config.googleAds.configured, adsEnabled)}
        statusLabel={config.googleAds.configured ? 'Configured' : undefined}
        segments={{
          done: adsPieces.filter((piece) => piece.done).length,
          total: adsPieces.length,
        }}
        toggle={
          <SxToggle
            checked={adsEnabled}
            onChange={setAdsEnabled}
            label="Enable Google Ads"
            disabled={!isSuperadmin}
          />
        }
      >
        {adsEnabled && missingOf(adsPieces).length > 0 ? (
          <SxMissing items={missingOf(adsPieces)} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={Boolean(config.googleAds.conversionId)}>
              Conversion ID
            </SxLabel>
            <input
              value={adsId}
              onChange={(e) => setAdsId(e.target.value)}
              placeholder="AW-123456789"
              aria-label="Google Ads conversion ID"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(config.googleAds.signupLabel)}>
              Signup conversion label
            </SxLabel>
            <input
              value={adsSignupLabel}
              onChange={(e) => setAdsSignupLabel(e.target.value)}
              aria-label="Google Ads signup conversion label"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(config.googleAds.leadLabel)}>
              Lead conversion label
            </SxLabel>
            <input
              value={adsLeadLabel}
              onChange={(e) => setAdsLeadLabel(e.target.value)}
              aria-label="Google Ads lead conversion label"
              disabled={!isSuperadmin}
            />
          </label>
        </div>
      </SxPanel>

      <SxPanel
        glyph="MT"
        title="Meta and TikTok"
        subtitle="Browser pixel + server events · leads and signups"
        tone={sharedTone}
        statusLabel="From Ad tracking"
      >
        {sharedChips('Meta', config.meta)}
        {sharedChips('TikTok', config.tiktok)}
        <SxNote>
          Pixel and token live in{' '}
          <Link to="/settings/$sectionId" params={{ sectionId: 'ad-tracking' }}>
            Ad tracking
          </Link>{' '}
          — entered once, read-only here.
        </SxNote>
      </SxPanel>

      <SxPanel
        glyph="✓"
        title="Consent banner"
        subtitle="Landing page · nothing loads until visitor accepts"
        tone={consentRequired ? 'info' : 'off'}
        statusLabel={consentRequired ? 'On' : 'Off'}
        toggle={
          <SxToggle
            checked={consentRequired}
            onChange={setConsentRequired}
            label="Require consent on the landing page"
            disabled={!isSuperadmin}
          />
        }
      />

      {!isSuperadmin ? <SxNote tone="off">Superadmin only.</SxNote> : null}
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={() => void save()}
          disabled={busy || !isSuperadmin}
        >
          {busy ? 'Saving…' : 'Save tracking settings'}
        </button>
      </div>
    </section>
  );
}
