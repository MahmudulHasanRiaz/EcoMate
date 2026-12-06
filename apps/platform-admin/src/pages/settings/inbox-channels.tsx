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
      { [channel]: cleared[channel] },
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
