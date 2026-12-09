import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';

interface MetaForm {
  enabled: boolean;
  appId: string;
  appSecret: string;
}

interface GoogleForm {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  developerToken: string;
  loginCustomerId: string;
}

interface TikTokForm {
  enabled: boolean;
  appId: string;
  appSecret: string;
}

function CopyUrl({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="inline-field">
      <span>{label}</span>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code style={{ wordBreak: 'break-all', flex: 1 }}>{value}</code>
        <button
          type="button"
          className="button"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/**
 * Marketing Attribution platform apps — the shared Meta / Google /
 * TikTok apps tenants connect their ad accounts through. Each
 * provider is independent: enable and configure any subset; a
 * provider that is disabled or incomplete is unavailable in the
 * tenant UI. Ids and secrets are send-only: a blank field keeps the
 * stored value (never rendered back, same as the inbox channel apps).
 * These are separate apps from Inbox channels — ad-account access is
 * a different provider review from messaging.
 */
export function MarketingAttributionSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [meta, setMeta] = useState<MetaForm>({
    enabled: false,
    appId: '',
    appSecret: '',
  });
  const [google, setGoogle] = useState<GoogleForm>({
    enabled: false,
    clientId: '',
    clientSecret: '',
    developerToken: '',
    loginCustomerId: '',
  });
  const [tiktok, setTiktok] = useState<TikTokForm>({
    enabled: false,
    appId: '',
    appSecret: '',
  });
  const [busy, setBusy] = useState(false);

  const apps = settings?.marketingAttributionApps;

  useEffect(() => {
    if (!apps) return;
    setMeta({ enabled: apps.meta.enabled, appId: '', appSecret: '' });
    setGoogle({
      enabled: apps.google.enabled,
      clientId: '',
      clientSecret: '',
      developerToken: '',
      loginCustomerId: '',
    });
    setTiktok({ enabled: apps.tiktok.enabled, appId: '', appSecret: '' });
  }, [apps]);

  if (!apps) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Marketing attribution</h2>
            <p className="muted-note">
              The platform API has not reported the marketing attribution
              apps yet.
            </p>
          </div>
        </div>
      </section>
    );
  }

  async function patch(body: Record<string, unknown>, message: string) {
    if (!isSuperadmin) return;
    setBusy(true);
    onError('');
    try {
      await api('/settings/marketing-attribution-apps', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      onSaved(message);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const saved = apps;
    if (!saved) return;
    for (const [label, value] of [
      ['Meta app secret', meta.appSecret],
      ['Google client secret', google.clientSecret],
      ['Google Ads developer token', google.developerToken],
      ['TikTok app secret', tiktok.appSecret],
    ] as const) {
      if (value.trim() && value.trim().length < 8) {
        onError(`${label} must be at least 8 characters.`);
        return;
      }
    }
    const loginCustomerId = google.loginCustomerId.trim();
    if (loginCustomerId && !/^\d{3}-?\d{3}-?\d{4}$/.test(loginCustomerId)) {
      onError('Google login customer ID must look like 123-456-7890.');
      return;
    }
    if (
      meta.enabled &&
      !(
        (meta.appId.trim() || saved.meta.hasAppId) &&
        (meta.appSecret.trim() || saved.meta.hasAppSecret)
      )
    ) {
      onError(
        'Meta is enabled but incomplete: fill app ID and app secret (blank keeps a saved value).',
      );
      return;
    }
    if (
      google.enabled &&
      !(
        (google.clientId.trim() || saved.google.hasClientId) &&
        (google.clientSecret.trim() || saved.google.hasClientSecret) &&
        (google.developerToken.trim() || saved.google.hasDeveloperToken)
      )
    ) {
      onError(
        'Google is enabled but incomplete: fill client ID, client secret and Ads developer token (blank keeps a saved value).',
      );
      return;
    }
    if (
      tiktok.enabled &&
      !(
        (tiktok.appId.trim() || saved.tiktok.hasAppId) &&
        (tiktok.appSecret.trim() || saved.tiktok.hasAppSecret)
      )
    ) {
      onError(
        'TikTok is enabled but incomplete: fill app ID and app secret (blank keeps a saved value).',
      );
      return;
    }
    const metaBody: Record<string, unknown> = { enabled: meta.enabled };
    if (meta.appId.trim()) metaBody.appId = meta.appId.trim();
    if (meta.appSecret.trim()) metaBody.appSecret = meta.appSecret.trim();
    const googleBody: Record<string, unknown> = { enabled: google.enabled };
    if (google.clientId.trim()) googleBody.clientId = google.clientId.trim();
    if (google.clientSecret.trim())
      googleBody.clientSecret = google.clientSecret.trim();
    if (google.developerToken.trim())
      googleBody.developerToken = google.developerToken.trim();
    if (loginCustomerId) googleBody.loginCustomerId = loginCustomerId;
    const tiktokBody: Record<string, unknown> = { enabled: tiktok.enabled };
    if (tiktok.appId.trim()) tiktokBody.appId = tiktok.appId.trim();
    if (tiktok.appSecret.trim())
      tiktokBody.appSecret = tiktok.appSecret.trim();
    void patch(
      { meta: metaBody, google: googleBody, tiktok: tiktokBody },
      'Marketing attribution app settings saved.',
    );
  }

  function clearProvider(provider: 'meta' | 'google' | 'tiktok') {
    const cleared: Record<string, Record<string, unknown>> = {
      meta: { enabled: false, appId: '', appSecret: '' },
      google: {
        enabled: false,
        clientId: '',
        clientSecret: '',
        developerToken: '',
        loginCustomerId: '',
      },
      tiktok: { enabled: false, appId: '', appSecret: '' },
    };
    void patch(
      { [provider]: cleared[provider] },
      'Provider credentials cleared. That provider connect is off.',
    );
  }

  const savedPlaceholder = (saved: boolean, paste: string) =>
    saved ? 'Saved — leave blank to keep it' : paste;

  const providers = [
    { label: 'Meta', view: apps.meta },
    { label: 'Google', view: apps.google },
    { label: 'TikTok', view: apps.tiktok },
  ] as const;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Marketing attribution</h2>
          <p>
            The shared apps tenants connect Meta, Google and TikTok ad
            accounts through. Each provider is independent — enable any
            subset; a disabled or incomplete provider does not appear in
            the tenant UI. Tenants only approve on the provider; they
            never enter these credentials. Separate from Inbox channels:
            ad-account access needs its own provider app review.
          </p>
        </div>
      </div>

      <div className="domain-config-grid" aria-label="Provider readiness">
        {providers.map(({ label, view }) => (
          <div key={label} className="inline-field">
            <span>
              {label}: {view.configured ? 'Configured' : 'Not configured'}
            </span>
            <p className="muted-note">
              {view.configured
                ? 'Available for tenant ad-account connect. Provider app review/approval is still external.'
                : `Missing: ${view.missing.join(', ')}`}
            </p>
          </div>
        ))}
      </div>

      <div>
        <h3 className="subsection-title">Redirect URIs to register</h3>
        {!apps.urls.publicApiBaseUrlConfigured ? (
          <p className="muted-note">
            PUBLIC_API_BASE_URL is not configured as an https URL on
            platform-api, so only paths are shown. Set it (same value as
            the backend) to get exact copyable URIs.
          </p>
        ) : null}
        <div className="domain-config-grid">
          <CopyUrl
            label="Meta redirect URI"
            value={apps.urls.oauthCallbacks.meta}
          />
          <CopyUrl
            label="Google redirect URI"
            value={apps.urls.oauthCallbacks.google}
          />
          <CopyUrl
            label="TikTok redirect URI"
            value={apps.urls.oauthCallbacks.tiktok}
          />
        </div>
        <p className="muted-note">
          Register the exact URI in each provider console (Meta app →
          Facebook Login → Valid OAuth Redirect URIs; Google Cloud →
          OAuth client → Authorized redirect URIs; TikTok Marketing API
          app → redirect URL), complete that provider&apos;s app
          review/approval, then save and enable here. Campaign
          management needs WRITE access, not read-only: request Meta{' '}
          <code>ads_management</code> + <code>ads_read</code> (the scopes
          the connect flow asks for), the Google Ads scope{' '}
          <code>https://www.googleapis.com/auth/adwords</code> (one scope
          covers reporting and mutate), and TikTok Marketing API campaign
          create/edit permissions. Write scopes mean stricter app review
          on every provider — a read-only approval is not enough. This
          page reports configuration readiness only; it does not fake a
          provider test or approval.
        </p>
      </div>

      <div className="card-head">
        <div>
          <h3 className="subsection-title">Meta</h3>
        </div>
        <span
          className={`badge badge--${apps.meta.configured ? 'accent' : 'neutral'}`}
        >
          {apps.meta.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
      <p className="muted-note">
        App review must approve <code>ads_management</code> (write) and{' '}
        <code>ads_read</code> — those are the scopes the connect flow
        requests. Advanced Access is required before tenants outside
        the app&apos;s own roles can connect.
      </p>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={meta.enabled}
            onChange={(event) =>
              setMeta((c) => ({ ...c, enabled: event.target.checked }))
            }
            disabled={!isSuperadmin}
          />
          Enable Meta ad-account connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>App ID</span>
          <input
            value={meta.appId}
            onChange={(e) => setMeta((c) => ({ ...c, appId: e.target.value }))}
            placeholder={savedPlaceholder(apps.meta.hasAppId, 'Paste the Meta app ID')}
            aria-label="Meta app ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>App secret</span>
          <input
            type="password"
            value={meta.appSecret}
            onChange={(e) =>
              setMeta((c) => ({ ...c, appSecret: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.meta.hasAppSecret,
              'Paste the Meta app secret',
            )}
            aria-label="Meta app secret"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {apps.meta.hasAppId || apps.meta.hasAppSecret ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearProvider('meta')}
            disabled={busy || !isSuperadmin}
          >
            Clear Meta credentials
          </button>
        </div>
      ) : null}

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">Google</h3>
        </div>
        <span
          className={`badge badge--${apps.google.configured ? 'accent' : 'neutral'}`}
        >
          {apps.google.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
      <p className="muted-note">
        The Google Ads API needs the developer token on every request, so
        Google counts as configured only with it. The login customer ID
        is optional — set it only when tenant ad accounts are accessed
        through your manager (MCC) account. The{' '}
        <code>adwords</code> scope is a sensitive scope (OAuth consent
        verification), and the developer token&apos;s access level
        (test / basic / standard) limits production mutate volume —
        campaign management at scale needs standard access approval.
      </p>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={google.enabled}
            onChange={(event) =>
              setGoogle((c) => ({ ...c, enabled: event.target.checked }))
            }
            disabled={!isSuperadmin}
          />
          Enable Google ad-account connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Client ID</span>
          <input
            value={google.clientId}
            onChange={(e) =>
              setGoogle((c) => ({ ...c, clientId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.google.hasClientId,
              'Paste the Google OAuth client ID',
            )}
            aria-label="Google client ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Client secret</span>
          <input
            type="password"
            value={google.clientSecret}
            onChange={(e) =>
              setGoogle((c) => ({ ...c, clientSecret: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.google.hasClientSecret,
              'Paste the Google OAuth client secret',
            )}
            aria-label="Google client secret"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Ads developer token</span>
          <input
            type="password"
            value={google.developerToken}
            onChange={(e) =>
              setGoogle((c) => ({ ...c, developerToken: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.google.hasDeveloperToken,
              'Paste the Google Ads developer token',
            )}
            aria-label="Google Ads developer token"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Login customer ID (optional)</span>
          <input
            value={google.loginCustomerId}
            onChange={(e) =>
              setGoogle((c) => ({ ...c, loginCustomerId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.google.hasLoginCustomerId,
              '123-456-7890',
            )}
            aria-label="Google login customer ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {apps.google.hasClientId || apps.google.hasClientSecret ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearProvider('google')}
            disabled={busy || !isSuperadmin}
          >
            Clear Google credentials
          </button>
        </div>
      ) : null}

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">TikTok</h3>
        </div>
        <span
          className={`badge badge--${apps.tiktok.configured ? 'accent' : 'neutral'}`}
        >
          {apps.tiktok.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
      <p className="muted-note">
        The Marketing API app needs campaign/ad-group/ad create-and-edit
        (write) permissions plus reporting — not reporting alone — and
        must pass TikTok app review for production advertiser access.
      </p>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={tiktok.enabled}
            onChange={(event) =>
              setTiktok((c) => ({ ...c, enabled: event.target.checked }))
            }
            disabled={!isSuperadmin}
          />
          Enable TikTok ad-account connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>App ID</span>
          <input
            value={tiktok.appId}
            onChange={(e) =>
              setTiktok((c) => ({ ...c, appId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.tiktok.hasAppId,
              'Paste the TikTok Marketing API app ID',
            )}
            aria-label="TikTok app ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>App secret</span>
          <input
            type="password"
            value={tiktok.appSecret}
            onChange={(e) =>
              setTiktok((c) => ({ ...c, appSecret: e.target.value }))
            }
            placeholder={savedPlaceholder(
              apps.tiktok.hasAppSecret,
              'Paste the TikTok Marketing API secret',
            )}
            aria-label="TikTok app secret"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {apps.tiktok.hasAppId || apps.tiktok.hasAppSecret ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearProvider('tiktok')}
            disabled={busy || !isSuperadmin}
          >
            Clear TikTok credentials
          </button>
        </div>
      ) : null}

      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can change marketing attribution settings.
        </p>
      ) : null}
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={save}
          disabled={busy || !isSuperadmin}
        >
          {busy ? 'Saving…' : 'Save marketing attribution settings'}
        </button>
      </div>
    </section>
  );
}
