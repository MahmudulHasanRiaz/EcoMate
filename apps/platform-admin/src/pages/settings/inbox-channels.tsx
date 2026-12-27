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
  SxReadiness,
  SxSteps,
  SxToggle,
  type SxTone,
} from './settings-ui';

interface MetaForm {
  enabled: boolean;
  appId: string;
  appSecret: string;
  configId: string;
  verifyToken: string;
  graphVersion: string;
}

interface WhatsAppForm {
  enabled: boolean;
  configId: string;
}

interface TikTokForm {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  authUrl: string;
}

/**
 * Unified Inbox channel apps — the shared Meta / WhatsApp / TikTok
 * apps tenants connect their accounts through. Ids and secrets are
 * send-only: a blank field keeps the stored value (never rendered
 * back, same as the OAuth client secrets). Only the non-secret
 * graphVersion / authUrl are shown and edited in place.
 */
export function InboxChannelsSection({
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
    configId: '',
    verifyToken: '',
    graphVersion: '',
  });
  const [whatsapp, setWhatsapp] = useState<WhatsAppForm>({
    enabled: false,
    configId: '',
  });
  const [tiktok, setTiktok] = useState<TikTokForm>({
    enabled: false,
    clientId: '',
    clientSecret: '',
    authUrl: '',
  });
  const [busy, setBusy] = useState(false);
  // Clearing stored credentials is destructive and one click used to
  // do it with no confirm — route it through a danger ConfirmDialog.
  const [pendingClear, setPendingClear] = useState<
    'meta' | 'whatsapp' | 'tiktok' | null
  >(null);

  const inbox = settings?.inboxChannelApps;

  useEffect(() => {
    if (!inbox) return;
    setMeta({
      enabled: inbox.meta.enabled,
      appId: '',
      appSecret: '',
      configId: '',
      verifyToken: '',
      graphVersion: inbox.meta.graphVersion ?? '',
    });
    setWhatsapp({ enabled: inbox.whatsapp.enabled, configId: '' });
    setTiktok({
      enabled: inbox.tiktok.enabled,
      clientId: '',
      clientSecret: '',
      authUrl: inbox.tiktok.authUrl ?? '',
    });
  }, [inbox]);

  if (!inbox) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Inbox channels</h2>
            <SxNote tone="incomplete">Waiting for the platform API…</SxNote>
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
      await api('/settings/inbox-channel-apps', {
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
    const saved = inbox;
    if (!saved) return;
    const graph = meta.graphVersion.trim();
    if (graph && !/^v\d+\.\d+$/.test(graph)) {
      onError('Graph API version must look like v21.0.');
      return;
    }
    const auth = tiktok.authUrl.trim();
    if (auth) {
      let ok = false;
      try { ok = new URL(auth).protocol === 'https:'; } catch { ok = false; }
      if (!ok) { onError('TikTok authorization URL must be an https URL.'); return; }
    }
    for (const [label, value] of [
      ['Meta app secret', meta.appSecret],
      ['Webhook verify token', meta.verifyToken],
      ['TikTok client secret', tiktok.clientSecret],
    ] as const) {
      if (value.trim() && value.trim().length < 8) {
        onError(`${label} must be at least 8 characters.`);
        return;
      }
    }
    const metaComplete =
      (meta.appId.trim() || saved.meta.hasAppId) &&
      (meta.appSecret.trim() || saved.meta.hasAppSecret) &&
      (meta.configId.trim() || saved.meta.hasConfigId) &&
      (meta.verifyToken.trim() || saved.meta.hasVerifyToken) &&
      graph;
    if (meta.enabled && !metaComplete) {
      onError('Meta is enabled but incomplete: fill app ID, app secret, login configuration ID, verify token and Graph API version (blank keeps a saved value).');
      return;
    }
    if (whatsapp.enabled && !(meta.enabled && metaComplete && (whatsapp.configId.trim() || saved.whatsapp.hasConfigId))) {
      onError('WhatsApp needs a complete enabled Meta app plus its Embedded Signup configuration ID.');
      return;
    }
    if (tiktok.enabled && !((tiktok.clientId.trim() || saved.tiktok.hasClientId) && (tiktok.clientSecret.trim() || saved.tiktok.hasClientSecret) && auth)) {
      onError('TikTok is enabled but incomplete: fill client ID, client secret and authorization URL.');
      return;
    }
    const metaBody: Record<string, unknown> = {
      enabled: meta.enabled,
      graphVersion: meta.graphVersion.trim(),
    };
    if (meta.appId.trim()) metaBody.appId = meta.appId.trim();
    if (meta.appSecret.trim()) metaBody.appSecret = meta.appSecret.trim();
    if (meta.configId.trim()) metaBody.configId = meta.configId.trim();
    if (meta.verifyToken.trim())
      metaBody.verifyToken = meta.verifyToken.trim();
    const whatsappBody: Record<string, unknown> = {
      enabled: whatsapp.enabled,
    };
    if (whatsapp.configId.trim())
      whatsappBody.configId = whatsapp.configId.trim();
    const tiktokBody: Record<string, unknown> = {
      enabled: tiktok.enabled,
      authUrl: tiktok.authUrl.trim(),
    };
    if (tiktok.clientId.trim()) tiktokBody.clientId = tiktok.clientId.trim();
    if (tiktok.clientSecret.trim())
      tiktokBody.clientSecret = tiktok.clientSecret.trim();
    void patch(
      { meta: metaBody, whatsapp: whatsappBody, tiktok: tiktokBody },
      'Inbox channel settings saved.',
    );
  }

  function clearChannel(channel: 'meta' | 'whatsapp' | 'tiktok') {
    const cleared: Record<string, Record<string, unknown>> = {
      meta: {
        enabled: false,
        appId: '',
        appSecret: '',
        configId: '',
        verifyToken: '',
        graphVersion: '',
      },
      whatsapp: { enabled: false, configId: '' },
      tiktok: {
        enabled: false,
        clientId: '',
        clientSecret: '',
        authUrl: '',
      },
    };
    return patch(
      channel === 'meta'
        ? { meta: cleared.meta, whatsapp: { enabled: false } }
        : { [channel]: cleared[channel] },
      'Channel credentials cleared. That channel connect is off.',
    );
  }

  const savedPlaceholder = (saved: boolean, paste: string) =>
    saved ? 'Saved — leave blank to keep it' : paste;

  const metaPieces = [
    { label: 'App ID', done: Boolean(meta.appId.trim() || inbox.meta.hasAppId) },
    { label: 'App secret', done: Boolean(meta.appSecret.trim() || inbox.meta.hasAppSecret) },
    { label: 'Login configuration ID', done: Boolean(meta.configId.trim() || inbox.meta.hasConfigId) },
    { label: 'Verify token', done: Boolean(meta.verifyToken.trim() || inbox.meta.hasVerifyToken) },
    { label: 'Graph API version', done: Boolean(meta.graphVersion.trim()) },
  ];
  const tiktokPieces = [
    { label: 'Client ID', done: Boolean(tiktok.clientId.trim() || inbox.tiktok.hasClientId) },
    { label: 'Client secret', done: Boolean(tiktok.clientSecret.trim() || inbox.tiktok.hasClientSecret) },
    { label: 'Authorization URL', done: Boolean(tiktok.authUrl.trim()) },
  ];
  const whatsappDone = Boolean(whatsapp.configId.trim() || inbox.whatsapp.hasConfigId);
  const toneOf = (configured: boolean, enabled: boolean): SxTone =>
    configured ? 'ready' : enabled ? 'incomplete' : 'off';
  const missingOf = (pieces: { label: string; done: boolean }[]) =>
    pieces.filter((p) => !p.done).map((p) => p.label);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Inbox channels</h2>
          <p>One shared app per provider — tenants just approve.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone="info">Messenger</SxChip>
          <SxChip tone="info">Instagram</SxChip>
          <SxChip tone="info">WhatsApp</SxChip>
          <SxChip tone="info">TikTok</SxChip>
          <SxChip>Website chat · EcoMate Website, no app</SxChip>
        </span>
      </div>

      {inbox.channels ? (
        <SxReadiness
          items={[
            { label: 'Messenger', ready: inbox.channels.messenger.configured, missing: inbox.channels.messenger.missing },
            { label: 'Instagram', ready: inbox.channels.instagram.configured, missing: inbox.channels.instagram.missing },
            { label: 'WhatsApp', ready: inbox.channels.whatsapp.configured, missing: inbox.channels.whatsapp.missing },
            { label: 'TikTok', ready: inbox.channels.tiktok.configured, missing: inbox.channels.tiktok.missing },
          ]}
        />
      ) : null}

      {inbox.urls ? (
        <SxDisclosure
          title="Provider callback & webhook URLs"
          count={7}
          tone={inbox.urls.publicApiBaseUrlConfigured ? undefined : 'incomplete'}
        >
          {!inbox.urls.publicApiBaseUrlConfigured ? (
            <SxNote tone="incomplete">
              PUBLIC_API_BASE_URL is not an https URL on platform-api — paths only until it is set.
            </SxNote>
          ) : null}
          <SxCopyRow label="Messenger OAuth callback" value={inbox.urls.oauthCallbacks.messenger} />
          <SxCopyRow label="Instagram OAuth callback" value={inbox.urls.oauthCallbacks.instagram} />
          <SxCopyRow label="WhatsApp OAuth callback" value={inbox.urls.oauthCallbacks.whatsapp} />
          <SxCopyRow label="TikTok OAuth callback" value={inbox.urls.oauthCallbacks.tiktok} />
          <SxCopyRow label="Meta webhook" value={inbox.urls.webhooks.meta} />
          <SxCopyRow label="WhatsApp webhook" value={inbox.urls.webhooks.whatsapp} />
          <SxCopyRow label="TikTok webhook" value={inbox.urls.webhooks.tiktok} />
          <SxSteps
            steps={[
              'Create the provider app and register the exact callback URL.',
              'Configure the webhook URL with the verify token (Meta / WhatsApp).',
              'Select the messaging products, permissions and webhook fields.',
              'Complete provider review / approval and test accounts.',
              'Save and enable here, then test a tenant connect.',
            ]}
          />
          <SxNote>Readiness here is configuration only — provider approval stays external.</SxNote>
        </SxDisclosure>
      ) : null}

      <SxPanel
        glyph="M"
        title="Meta"
        subtitle="Messenger & Instagram"
        tone={toneOf(inbox.meta.configured, meta.enabled)}
        statusLabel={inbox.meta.configured ? 'Configured' : undefined}
        segments={{ done: metaPieces.filter((p) => p.done).length, total: metaPieces.length }}
        toggle={
          <SxToggle
            checked={meta.enabled}
            onChange={(enabled) => setMeta((c) => ({ ...c, enabled }))}
            label="Enable Meta channel connect"
            disabled={!isSuperadmin}
          />
        }
      >
        {meta.enabled && !inbox.meta.configured ? (
          <SxMissing items={missingOf(metaPieces)} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={inbox.meta.hasAppId}>App ID</SxLabel>
            <input
              value={meta.appId}
              onChange={(e) => setMeta((c) => ({ ...c, appId: e.target.value }))}
              placeholder={savedPlaceholder(inbox.meta.hasAppId, 'Paste the Meta app ID')}
              aria-label="Meta app ID"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={inbox.meta.hasAppSecret}>App secret</SxLabel>
            <input
              type="password"
              value={meta.appSecret}
              onChange={(e) => setMeta((c) => ({ ...c, appSecret: e.target.value }))}
              placeholder={savedPlaceholder(inbox.meta.hasAppSecret, 'Paste the Meta app secret')}
              aria-label="Meta app secret"
              autoComplete="new-password"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={inbox.meta.hasConfigId}>Login configuration ID</SxLabel>
            <input
              value={meta.configId}
              onChange={(e) => setMeta((c) => ({ ...c, configId: e.target.value }))}
              placeholder={savedPlaceholder(inbox.meta.hasConfigId, 'Paste the Facebook Login configuration ID')}
              aria-label="Meta login configuration ID"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={inbox.meta.hasVerifyToken}>Webhook verify token</SxLabel>
            <input
              type="password"
              value={meta.verifyToken}
              onChange={(e) => setMeta((c) => ({ ...c, verifyToken: e.target.value }))}
              placeholder={savedPlaceholder(inbox.meta.hasVerifyToken, 'Paste the webhook verify token')}
              aria-label="Meta webhook verify token"
              autoComplete="new-password"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(inbox.meta.graphVersion)}>Graph API version</SxLabel>
            <input
              value={meta.graphVersion}
              onChange={(e) => setMeta((c) => ({ ...c, graphVersion: e.target.value }))}
              placeholder="v21.0"
              aria-label="Meta Graph API version"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
        </div>
        {inbox.meta.hasAppId || inbox.meta.hasAppSecret ? (
          <div className="progress-actions">
            <button type="button" className="button" onClick={() => setPendingClear('meta')} disabled={busy || !isSuperadmin}>
              Clear Meta credentials
            </button>
          </div>
        ) : null}
      </SxPanel>

      <SxPanel
        glyph="W"
        title="WhatsApp"
        subtitle="Embedded Signup on the Meta app"
        tone={toneOf(inbox.whatsapp.configured, whatsapp.enabled)}
        statusLabel={inbox.whatsapp.configured ? 'Configured' : undefined}
        segments={{ done: whatsappDone ? 1 : 0, total: 1 }}
        toggle={
          <SxToggle
            checked={whatsapp.enabled}
            onChange={(enabled) => setWhatsapp((c) => ({ ...c, enabled }))}
            label="Enable WhatsApp channel connect"
            disabled={!isSuperadmin}
          />
        }
      >
        {whatsapp.enabled && !whatsappDone ? (
          <SxMissing items={['Embedded Signup configuration ID']} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={inbox.whatsapp.hasConfigId}>Embedded Signup configuration ID</SxLabel>
            <input
              value={whatsapp.configId}
              onChange={(e) => setWhatsapp((c) => ({ ...c, configId: e.target.value }))}
              placeholder={savedPlaceholder(inbox.whatsapp.hasConfigId, 'Paste the WhatsApp configuration ID')}
              aria-label="WhatsApp configuration ID"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
        </div>
        {inbox.whatsapp.hasConfigId ? (
          <div className="progress-actions">
            <button type="button" className="button" onClick={() => setPendingClear('whatsapp')} disabled={busy || !isSuperadmin}>
              Clear WhatsApp credentials
            </button>
          </div>
        ) : null}
      </SxPanel>

      <SxPanel
        glyph="T"
        title="TikTok"
        subtitle="Direct messages"
        tone={toneOf(inbox.tiktok.configured, tiktok.enabled)}
        statusLabel={inbox.tiktok.configured ? 'Configured' : undefined}
        segments={{ done: tiktokPieces.filter((p) => p.done).length, total: tiktokPieces.length }}
        toggle={
          <SxToggle
            checked={tiktok.enabled}
            onChange={(enabled) => setTiktok((c) => ({ ...c, enabled }))}
            label="Enable TikTok channel connect"
            disabled={!isSuperadmin}
          />
        }
      >
        {tiktok.enabled && !inbox.tiktok.configured ? (
          <SxMissing items={missingOf(tiktokPieces)} />
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={inbox.tiktok.hasClientId}>Client ID</SxLabel>
            <input
              value={tiktok.clientId}
              onChange={(e) => setTiktok((c) => ({ ...c, clientId: e.target.value }))}
              placeholder={savedPlaceholder(inbox.tiktok.hasClientId, 'Paste the TikTok client ID')}
              aria-label="TikTok client ID"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={inbox.tiktok.hasClientSecret}>Client secret</SxLabel>
            <input
              type="password"
              value={tiktok.clientSecret}
              onChange={(e) => setTiktok((c) => ({ ...c, clientSecret: e.target.value }))}
              placeholder={savedPlaceholder(inbox.tiktok.hasClientSecret, 'Paste the TikTok client secret')}
              aria-label="TikTok client secret"
              autoComplete="new-password"
              disabled={!isSuperadmin}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(inbox.tiktok.authUrl)}>Authorization URL</SxLabel>
            <input
              value={tiktok.authUrl}
              onChange={(e) => setTiktok((c) => ({ ...c, authUrl: e.target.value }))}
              placeholder="https://…"
              aria-label="TikTok authorization URL"
              autoComplete="off"
              disabled={!isSuperadmin}
            />
          </label>
        </div>
        {inbox.tiktok.hasClientId || inbox.tiktok.hasClientSecret ? (
          <div className="progress-actions">
            <button type="button" className="button" onClick={() => setPendingClear('tiktok')} disabled={busy || !isSuperadmin}>
              Clear TikTok credentials
            </button>
          </div>
        ) : null}
      </SxPanel>

      {!isSuperadmin ? <SxNote tone="off">Superadmin only.</SxNote> : null}
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={save}
          disabled={busy || !isSuperadmin}
        >
          {busy ? 'Saving…' : 'Save inbox channel settings'}
        </button>
      </div>
      <ConfirmDialog
        open={pendingClear !== null}
        title={`Clear ${pendingClear === 'meta' ? 'Meta' : pendingClear === 'whatsapp' ? 'WhatsApp' : 'TikTok'} credentials?`}
        body={
          pendingClear === 'meta'
            ? 'The stored Meta app credentials will be deleted and cannot be recovered. Messenger, Instagram and WhatsApp connect stay off until new credentials are saved.'
            : `The stored ${pendingClear === 'whatsapp' ? 'WhatsApp' : 'TikTok'} credentials will be deleted and cannot be recovered. That channel connect stays off until new credentials are saved.`
        }
        confirmLabel="Clear credentials"
        danger
        busy={busy}
        onConfirm={async () => {
          if (!pendingClear) return;
          await clearChannel(pendingClear);
          setPendingClear(null);
        }}
        onClose={() => setPendingClear(null)}
      />
    </section>
  );
}
