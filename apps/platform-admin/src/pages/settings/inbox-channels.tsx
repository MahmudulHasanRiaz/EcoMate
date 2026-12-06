import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';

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
            <p className="muted-note">
              The platform API has not reported the inbox channel apps
              yet.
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
    void patch(
      channel === 'meta'
        ? { meta: cleared.meta, whatsapp: { enabled: false } }
        : { [channel]: cleared[channel] },
      'Channel credentials cleared. That channel connect is off.',
    );
  }

  const savedPlaceholder = (saved: boolean, paste: string) =>
    saved ? 'Saved — leave blank to keep it' : paste;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Inbox channels</h2>
          <p>
            The shared channel apps tenants connect Messenger, Instagram,
            WhatsApp and TikTok through — one platform configuration.
            Tenants only approve on the provider; they never enter these
            credentials. Website live chat needs no app here, but a
            tenant can activate it only with the Storefront feature.
          </p>
        </div>
      </div>

      {inbox.channels ? (
        <div className="domain-config-grid" aria-label="Channel readiness">
          {(
            [
              ['Messenger', inbox.channels.messenger],
              ['Instagram', inbox.channels.instagram],
              ['WhatsApp', inbox.channels.whatsapp],
              ['TikTok', inbox.channels.tiktok],
            ] as const
          ).map(([label, readiness]) => (
            <div key={label} className="inline-field">
              <span>
                {label}: {readiness.configured ? 'Configured' : 'Not configured'}
              </span>
              <p className="muted-note">
                {readiness.configured
                  ? 'Ready for tenant connect testing. Provider app review/approval is still external.'
                  : `Missing: ${readiness.missing.join(', ')}`}
              </p>
            </div>
          ))}
        </div>
      ) : null}
      {inbox.urls ? (
        <div>
          <h3 className="subsection-title">Provider callback &amp; webhook URLs</h3>
          {!inbox.urls.publicApiBaseUrlConfigured ? (
            <p className="muted-note">
              PUBLIC_API_BASE_URL is not configured as an https URL on
              platform-api, so only paths are shown. Set it (same value
              as the backend) to get exact copyable URLs.
            </p>
          ) : null}
          <div className="domain-config-grid">
            <CopyUrl label="Messenger OAuth callback" value={inbox.urls.oauthCallbacks.messenger} />
            <CopyUrl label="Instagram OAuth callback" value={inbox.urls.oauthCallbacks.instagram} />
            <CopyUrl label="WhatsApp OAuth callback" value={inbox.urls.oauthCallbacks.whatsapp} />
            <CopyUrl label="TikTok OAuth callback" value={inbox.urls.oauthCallbacks.tiktok} />
            <CopyUrl label="Meta webhook (Messenger/Instagram)" value={inbox.urls.webhooks.meta} />
            <CopyUrl label="WhatsApp webhook" value={inbox.urls.webhooks.whatsapp} />
            <CopyUrl label="TikTok webhook" value={inbox.urls.webhooks.tiktok} />
          </div>
          <p className="muted-note">
            Setup: create the provider app, register the exact callback
            URL above, configure the webhook URL with the verify token
            (Meta/WhatsApp), select the messaging products/permissions
            and webhook fields, complete provider review/approval and
            test accounts, then save and enable here and test a tenant
            connect. This page reports configuration readiness only; it
            does not fake a provider test or approval.
          </p>
        </div>
      ) : null}

      <div className="card-head">
        <div>
          <h3 className="subsection-title">Meta (Messenger &amp; Instagram)</h3>
        </div>
        <span
          className={`badge badge--${inbox.meta.configured ? 'accent' : 'neutral'}`}
        >
          {inbox.meta.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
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
          Enable Meta channel connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>App ID</span>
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
          <span>App secret</span>
          <input
            type="password"
            value={meta.appSecret}
            onChange={(e) =>
              setMeta((c) => ({ ...c, appSecret: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.meta.hasAppSecret,
              'Paste the Meta app secret',
            )}
            aria-label="Meta app secret"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Login configuration ID</span>
          <input
            value={meta.configId}
            onChange={(e) =>
              setMeta((c) => ({ ...c, configId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.meta.hasConfigId,
              'Paste the Facebook Login configuration ID',
            )}
            aria-label="Meta login configuration ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Webhook verify token</span>
          <input
            type="password"
            value={meta.verifyToken}
            onChange={(e) =>
              setMeta((c) => ({ ...c, verifyToken: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.meta.hasVerifyToken,
              'Paste the webhook verify token',
            )}
            aria-label="Meta webhook verify token"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Graph API version</span>
          <input
            value={meta.graphVersion}
            onChange={(e) =>
              setMeta((c) => ({ ...c, graphVersion: e.target.value }))
            }
            placeholder="v21.0"
            aria-label="Meta Graph API version"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {inbox.meta.hasAppId || inbox.meta.hasAppSecret ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearChannel('meta')}
            disabled={busy || !isSuperadmin}
          >
            Clear Meta credentials
          </button>
        </div>
      ) : null}

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">WhatsApp</h3>
        </div>
        <span
          className={`badge badge--${inbox.whatsapp.configured ? 'accent' : 'neutral'}`}
        >
          {inbox.whatsapp.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
      <p className="muted-note">
        Embedded Signup runs on the Meta app above; only its
        configuration ID is separate.
      </p>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={whatsapp.enabled}
            onChange={(event) =>
              setWhatsapp((c) => ({ ...c, enabled: event.target.checked }))
            }
            disabled={!isSuperadmin}
          />
          Enable WhatsApp channel connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Embedded Signup configuration ID</span>
          <input
            value={whatsapp.configId}
            onChange={(e) =>
              setWhatsapp((c) => ({ ...c, configId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.whatsapp.hasConfigId,
              'Paste the WhatsApp configuration ID',
            )}
            aria-label="WhatsApp configuration ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {inbox.whatsapp.hasConfigId ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearChannel('whatsapp')}
            disabled={busy || !isSuperadmin}
          >
            Clear WhatsApp credentials
          </button>
        </div>
      ) : null}

      <div className="section-divider" aria-hidden="true" />
      <div className="card-head">
        <div>
          <h3 className="subsection-title">TikTok</h3>
        </div>
        <span
          className={`badge badge--${inbox.tiktok.configured ? 'accent' : 'neutral'}`}
        >
          {inbox.tiktok.configured ? 'Configured' : 'Not configured'}
        </span>
      </div>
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
          Enable TikTok channel connect
        </label>
      </div>
      <div className="domain-config-grid">
        <label className="inline-field">
          <span>Client ID</span>
          <input
            value={tiktok.clientId}
            onChange={(e) =>
              setTiktok((c) => ({ ...c, clientId: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.tiktok.hasClientId,
              'Paste the TikTok client ID',
            )}
            aria-label="TikTok client ID"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Client secret</span>
          <input
            type="password"
            value={tiktok.clientSecret}
            onChange={(e) =>
              setTiktok((c) => ({ ...c, clientSecret: e.target.value }))
            }
            placeholder={savedPlaceholder(
              inbox.tiktok.hasClientSecret,
              'Paste the TikTok client secret',
            )}
            aria-label="TikTok client secret"
            autoComplete="new-password"
            disabled={!isSuperadmin}
          />
        </label>
        <label className="inline-field">
          <span>Authorization URL</span>
          <input
            value={tiktok.authUrl}
            onChange={(e) =>
              setTiktok((c) => ({ ...c, authUrl: e.target.value }))
            }
            placeholder="https://…"
            aria-label="TikTok authorization URL"
            autoComplete="off"
            disabled={!isSuperadmin}
          />
        </label>
      </div>
      {inbox.tiktok.hasClientId || inbox.tiktok.hasClientSecret ? (
        <div className="progress-actions">
          <button
            type="button"
            className="button"
            onClick={() => clearChannel('tiktok')}
            disabled={busy || !isSuperadmin}
          >
            Clear TikTok credentials
          </button>
        </div>
      ) : null}

      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can change inbox channel settings.
        </p>
      ) : null}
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
    </section>
  );
}
