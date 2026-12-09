import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';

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

  const badge = (on: boolean) => (
    <span className={`badge badge--${on ? 'accent' : 'neutral'}`}>
      {on ? 'Configured' : 'Not configured'}
    </span>
  );

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Tracking</h2>
          <p>
            EcoMate&apos;s own analytics and ad tags on the landing page
            and this console. A platform with no ID saved loads nothing
            and sends nothing.
          </p>
        </div>
      </div>

      <div className="card-head">
        <div>
          <h3 className="subsection-title">Google Analytics 4</h3>
          <p className="muted-note">
            Browser tag plus server Measurement Protocol for signups the
            browser tag misses.
          </p>
        </div>
        {badge(config.ga4.configured)}
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Measurement ID</span>
          <input
            value={ga4Id}
            onChange={(e) => setGa4Id(e.target.value)}
            placeholder="G-XXXXXXXXXX"
            aria-label="GA4 measurement ID"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>API secret (server events)</span>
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
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={ga4Enabled}
            onChange={(e) => setGa4Enabled(e.target.checked)}
            disabled={!isSuperadmin}
          />
          Enabled
        </label>
        {config.ga4.hasApiSecret ? (
          <label>
            <input
              type="checkbox"
              checked={clearSecret}
              onChange={(e) => setClearSecret(e.target.checked)}
              disabled={!isSuperadmin}
            />
            Clear the saved secret
          </label>
        ) : null}
      </div>

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">Microsoft Clarity</h3>
          <p className="muted-note">Heatmaps and session recordings.</p>
        </div>
        {badge(config.clarity.configured)}
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Project ID</span>
          <input
            value={clarityId}
            onChange={(e) => setClarityId(e.target.value)}
            placeholder="e.g. ab12cd34ef"
            aria-label="Clarity project ID"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={clarityEnabled}
            onChange={(e) => setClarityEnabled(e.target.checked)}
            disabled={!isSuperadmin}
          />
          Enabled
        </label>
      </div>

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">Google Ads</h3>
          <p className="muted-note">
            Conversion tag. Labels come from each conversion action in
            Google Ads.
          </p>
        </div>
        {badge(config.googleAds.configured)}
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Conversion ID</span>
          <input
            value={adsId}
            onChange={(e) => setAdsId(e.target.value)}
            placeholder="AW-123456789"
            aria-label="Google Ads conversion ID"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Signup conversion label</span>
          <input
            value={adsSignupLabel}
            onChange={(e) => setAdsSignupLabel(e.target.value)}
            aria-label="Google Ads signup conversion label"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Lead conversion label</span>
          <input
            value={adsLeadLabel}
            onChange={(e) => setAdsLeadLabel(e.target.value)}
            aria-label="Google Ads lead conversion label"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={adsEnabled}
            onChange={(e) => setAdsEnabled(e.target.checked)}
            disabled={!isSuperadmin}
          />
          Enabled
        </label>
      </div>

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">Meta and TikTok</h3>
          <p className="muted-note">
            Browser pixel plus server events, using the pixel and token
            from{' '}
            <Link to="/settings/$sectionId" params={{ sectionId: 'ad-tracking' }}>
              Ad tracking
            </Link>{' '}
            — entered once, used for leads and signups.
          </p>
        </div>
      </div>
      <p className="muted-note">
        Meta: {config.meta.pixelId ? `pixel ${config.meta.pixelId}` : 'no pixel saved'}
        {config.meta.pixelId
          ? config.meta.hasToken
            ? ', server token saved'
            : ', no server token (browser only)'
          : ''}
        {config.meta.enabled ? '' : ' — disabled'}
        <br />
        TikTok:{' '}
        {config.tiktok.pixelId ? `pixel ${config.tiktok.pixelId}` : 'no pixel saved'}
        {config.tiktok.pixelId
          ? config.tiktok.hasToken
            ? ', server token saved'
            : ', no server token (browser only)'
          : ''}
        {config.tiktok.enabled ? '' : ' — disabled'}
      </p>

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">Consent banner</h3>
          <p className="muted-note">
            When on, landing page visitors see a consent banner and no
            tracking script loads until they accept. Default off.
          </p>
        </div>
      </div>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={consentRequired}
            onChange={(e) => setConsentRequired(e.target.checked)}
            disabled={!isSuperadmin}
          />
          Require consent on the landing page
        </label>
      </div>

      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can change tracking settings.
        </p>
      ) : null}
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
