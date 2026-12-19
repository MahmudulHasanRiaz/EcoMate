import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ConfirmDialog } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxCopyRow,
  SxDisclosure,
  SxLabel,
  SxMissing,
  SxNote,
  SxPanel,
  SxSteps,
  SxToggle,
  type SxTone,
} from './settings-ui';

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
  // Clearing stored credentials is destructive and one click used to
  // do it with no confirm — route it through a danger ConfirmDialog.
  const [pendingClear, setPendingClear] = useState<
    'meta' | 'google' | 'tiktok' | null
  >(null);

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
            <SxNote tone="incomplete">
              The platform API has not reported the marketing attribution apps yet.
            </SxNote>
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
    return patch(
      { [provider]: cleared[provider] },
      'Provider credentials cleared. That provider connect is off.',
    );
  }

  const savedPlaceholder = (saved: boolean, paste: string) =>
    saved ? 'Saved — leave blank to keep it' : paste;

  const metaPieces = [
    { label: 'App ID', done: Boolean(meta.appId.trim() || apps.meta.hasAppId) },
    { label: 'App secret', done: Boolean(meta.appSecret.trim() || apps.meta.hasAppSecret) },
  ];
  const googlePieces = [
    { label: 'Client ID', done: Boolean(google.clientId.trim() || apps.google.hasClientId) },
    { label: 'Client secret', done: Boolean(google.clientSecret.trim() || apps.google.hasClientSecret) },
    { label: 'Ads developer token', done: Boolean(google.developerToken.trim() || apps.google.hasDeveloperToken) },
  ];
  const tiktokPieces = [
    { label: 'App ID', done: Boolean(tiktok.appId.trim() || apps.tiktok.hasAppId) },
    { label: 'App secret', done: Boolean(tiktok.appSecret.trim() || apps.tiktok.hasAppSecret) },
  ];
  const toneOf = (configured: boolean, enabled: boolean): SxTone =>
    configured ? 'ready' : enabled ? 'incomplete' : 'off';
  const missingOf = (pieces: { label: string; done: boolean }[]) =>
    pieces.filter((piece) => !piece.done).map((piece) => piece.label);
  const doneOf = (pieces: { label: string; done: boolean }[]) =>
    pieces.filter((piece) => piece.done).length;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Marketing attribution</h2>
          <p>One shared app per provider — tenants just approve their ad account.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">Separate from Inbox channels</SxChip>
          <SxChip>Write access required</SxChip>
        </span>
      </div>
      <SxNote>
        Each provider is independent — disabled or incomplete stays hidden in the tenant UI.
      </SxNote>

      <SxDisclosure
        title="Redirect URIs to register"
        count={3}
        tone={apps.urls.publicApiBaseUrlConfigured ? undefined : 'incomplete'}
      >
        {!apps.urls.publicApiBaseUrlConfigured ? (
          <SxNote tone="incomplete">
            PUBLIC_API_BASE_URL is not an https URL on platform-api — paths only until it is set (same value as the backend).
          </SxNote>
        ) : null}
        <SxCopyRow label="Meta redirect URI" value={apps.urls.oauthCallbacks.meta} />
        <SxCopyRow label="Google redirect URI" value={apps.urls.oauthCallbacks.google} />
        <SxCopyRow label="TikTok redirect URI" value={apps.urls.oauthCallbacks.tiktok} />
        <SxSteps
          steps={[
            'Register the exact URI — Meta app → Facebook Login → Valid OAuth Redirect URIs; Google Cloud → OAuth client → Authorized redirect URIs; TikTok Marketing API app → redirect URL.',
            <>
              Request write access, not read-only — Meta <code>ads_management</code> +{' '}
              <code>ads_read</code>, Google{' '}
              <code>https://www.googleapis.com/auth/adwords</code> (reporting + mutate),
              TikTok campaign create/edit permissions.
            </>,
            'Complete each provider app review / approval — write scopes mean stricter review; a read-only approval is not enough.',
            'Save and enable the provider below.',
          ]}
        />
        <SxNote>Readiness here is configuration only — provider approval stays external, no fake test.</SxNote>
      </SxDisclosure>

      <div aria-label="Provider readiness">
        <SxPanel
          glyph="M"
          title="Meta"
          subtitle="Ad accounts · write access"
          tone={toneOf(apps.meta.configured, meta.enabled)}
          statusLabel={apps.meta.configured ? 'Configured' : undefined}
          segments={{ done: doneOf(metaPieces), total: metaPieces.length }}
          toggle={
            <SxToggle
              checked={meta.enabled}
              onChange={(enabled) => setMeta((c) => ({ ...c, enabled }))}
              label="Enable Meta ad-account connect"
              disabled={!isSuperadmin}
            />
          }
        >
          {meta.enabled && !apps.meta.configured ? (
            <SxMissing items={missingOf(metaPieces)} />
          ) : null}
          <span className="sx-chips">
            <SxChip tone="info">
              <code>ads_management</code> · write
            </SxChip>
            <SxChip tone="info">
              <code>ads_read</code>
            </SxChip>
          </span>
          <div className="domain-config-grid">
            <label className="inline-field">
              <SxLabel saved={apps.meta.hasAppId}>App ID</SxLabel>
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
              <SxLabel saved={apps.meta.hasAppSecret}>App secret</SxLabel>
              <input
                type="password"
                value={meta.appSecret}
                onChange={(e) => setMeta((c) => ({ ...c, appSecret: e.target.value }))}
                placeholder={savedPlaceholder(apps.meta.hasAppSecret, 'Paste the Meta app secret')}
                aria-label="Meta app secret"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
          </div>
          <SxNote>
            Advanced Access required before tenants outside the app&apos;s own roles can connect.
          </SxNote>
          {apps.meta.hasAppId || apps.meta.hasAppSecret ? (
            <div className="progress-actions">
              <button
                type="button"
                className="button"
                onClick={() => setPendingClear('meta')}
                disabled={busy || !isSuperadmin}
              >
                Clear Meta credentials
              </button>
            </div>
          ) : null}
        </SxPanel>

        <SxPanel
          glyph="G"
          title="Google"
          subtitle="Google Ads · developer token required"
          tone={toneOf(apps.google.configured, google.enabled)}
          statusLabel={apps.google.configured ? 'Configured' : undefined}
          segments={{ done: doneOf(googlePieces), total: googlePieces.length }}
          toggle={
            <SxToggle
              checked={google.enabled}
              onChange={(enabled) => setGoogle((c) => ({ ...c, enabled }))}
              label="Enable Google ad-account connect"
              disabled={!isSuperadmin}
            />
          }
        >
          {google.enabled && !apps.google.configured ? (
            <SxMissing items={missingOf(googlePieces)} />
          ) : null}
          <span className="sx-chips">
            <SxChip tone="info">
              <code>adwords</code> scope · sensitive
            </SxChip>
            <SxChip>Standard access for scale</SxChip>
          </span>
          <div className="domain-config-grid">
            <label className="inline-field">
              <SxLabel saved={apps.google.hasClientId}>Client ID</SxLabel>
              <input
                value={google.clientId}
                onChange={(e) => setGoogle((c) => ({ ...c, clientId: e.target.value }))}
                placeholder={savedPlaceholder(apps.google.hasClientId, 'Paste the Google OAuth client ID')}
                aria-label="Google client ID"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
            <label className="inline-field">
              <SxLabel saved={apps.google.hasClientSecret}>Client secret</SxLabel>
              <input
                type="password"
                value={google.clientSecret}
                onChange={(e) => setGoogle((c) => ({ ...c, clientSecret: e.target.value }))}
                placeholder={savedPlaceholder(apps.google.hasClientSecret, 'Paste the Google OAuth client secret')}
                aria-label="Google client secret"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
            <label className="inline-field">
              <SxLabel saved={apps.google.hasDeveloperToken}>Ads developer token</SxLabel>
              <input
                type="password"
                value={google.developerToken}
                onChange={(e) => setGoogle((c) => ({ ...c, developerToken: e.target.value }))}
                placeholder={savedPlaceholder(apps.google.hasDeveloperToken, 'Paste the Google Ads developer token')}
                aria-label="Google Ads developer token"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
            <label className="inline-field">
              <SxLabel saved={apps.google.hasLoginCustomerId}>Login customer ID (optional)</SxLabel>
              <input
                value={google.loginCustomerId}
                onChange={(e) => setGoogle((c) => ({ ...c, loginCustomerId: e.target.value }))}
                placeholder={savedPlaceholder(apps.google.hasLoginCustomerId, '123-456-7890')}
                aria-label="Google login customer ID"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
          </div>
          <SxNote>
            Login customer ID only when tenant ad accounts are accessed through your manager (MCC) account.
          </SxNote>
          <SxDisclosure title="Google review & access levels">
            <SxSteps
              steps={[
                <>
                  The <code>adwords</code> scope is sensitive — OAuth consent verification applies.
                </>,
                'The developer token goes on every Google Ads API request, so Google counts as configured only with it.',
                'Token access level (test / basic / standard) limits production mutate volume — campaign management at scale needs standard access approval.',
              ]}
            />
          </SxDisclosure>
          {apps.google.hasClientId || apps.google.hasClientSecret ? (
            <div className="progress-actions">
              <button
                type="button"
                className="button"
                onClick={() => setPendingClear('google')}
                disabled={busy || !isSuperadmin}
              >
                Clear Google credentials
              </button>
            </div>
          ) : null}
        </SxPanel>

        <SxPanel
          glyph="T"
          title="TikTok"
          subtitle="Marketing API · write access"
          tone={toneOf(apps.tiktok.configured, tiktok.enabled)}
          statusLabel={apps.tiktok.configured ? 'Configured' : undefined}
          segments={{ done: doneOf(tiktokPieces), total: tiktokPieces.length }}
          toggle={
            <SxToggle
              checked={tiktok.enabled}
              onChange={(enabled) => setTiktok((c) => ({ ...c, enabled }))}
              label="Enable TikTok ad-account connect"
              disabled={!isSuperadmin}
            />
          }
        >
          {tiktok.enabled && !apps.tiktok.configured ? (
            <SxMissing items={missingOf(tiktokPieces)} />
          ) : null}
          <span className="sx-chips">
            <SxChip tone="info">Campaign / ad-group / ad · write</SxChip>
            <SxChip tone="info">Reporting</SxChip>
          </span>
          <div className="domain-config-grid">
            <label className="inline-field">
              <SxLabel saved={apps.tiktok.hasAppId}>App ID</SxLabel>
              <input
                value={tiktok.appId}
                onChange={(e) => setTiktok((c) => ({ ...c, appId: e.target.value }))}
                placeholder={savedPlaceholder(apps.tiktok.hasAppId, 'Paste the TikTok Marketing API app ID')}
                aria-label="TikTok app ID"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
            <label className="inline-field">
              <SxLabel saved={apps.tiktok.hasAppSecret}>App secret</SxLabel>
              <input
                type="password"
                value={tiktok.appSecret}
                onChange={(e) => setTiktok((c) => ({ ...c, appSecret: e.target.value }))}
                placeholder={savedPlaceholder(apps.tiktok.hasAppSecret, 'Paste the TikTok Marketing API secret')}
                aria-label="TikTok app secret"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
          </div>
          <SxNote>
            Must pass TikTok app review for production advertiser access — reporting alone is not enough.
          </SxNote>
          {apps.tiktok.hasAppId || apps.tiktok.hasAppSecret ? (
            <div className="progress-actions">
              <button
                type="button"
                className="button"
                onClick={() => setPendingClear('tiktok')}
                disabled={busy || !isSuperadmin}
              >
                Clear TikTok credentials
              </button>
            </div>
          ) : null}
        </SxPanel>
      </div>

      {!isSuperadmin ? (
        <SxNote tone="off">
          Only a superadmin can change marketing attribution settings.
        </SxNote>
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
      <ConfirmDialog
        open={pendingClear !== null}
        title={`Clear ${pendingClear === 'meta' ? 'Meta' : pendingClear === 'google' ? 'Google' : 'TikTok'} credentials?`}
        body={`The stored ${pendingClear === 'meta' ? 'Meta' : pendingClear === 'google' ? 'Google' : 'TikTok'} credentials will be deleted and cannot be recovered. That provider connect stays off until new credentials are saved.`}
        confirmLabel="Clear credentials"
        danger
        busy={busy}
        onConfirm={async () => {
          if (!pendingClear) return;
          await clearProvider(pendingClear);
          setPendingClear(null);
        }}
        onClose={() => setPendingClear(null)}
      />
    </section>
  );
}
