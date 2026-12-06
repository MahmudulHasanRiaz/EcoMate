import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import type { OAuthSettingsPublic } from '../../types';

type OAuthProviderId = 'google' | 'github' | 'facebook';

const PROVIDERS: {
  id: OAuthProviderId;
  label: string;
  hint: string;
}[] = [
  {
    id: 'google',
    label: 'Google',
    hint: 'Register the redirect URI below in Google Cloud Console → APIs & Services → Credentials, under the OAuth client’s Authorized redirect URIs.',
  },
  {
    id: 'github',
    label: 'GitHub',
    hint: 'Register the redirect URI below in the GitHub App settings (or OAuth App settings) as the Authorization callback URL.',
  },
  {
    id: 'facebook',
    label: 'Facebook',
    hint: 'Register the redirect URI below in the Facebook App settings → Facebook Login → Valid OAuth Redirect URIs.',
  },
];

interface ProviderForm {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
}

type OAuthForm = Record<OAuthProviderId, ProviderForm>;

function emptyForm(): OAuthForm {
  return {
    google: { enabled: false, clientId: '', clientSecret: '' },
    github: { enabled: false, clientId: '', clientSecret: '' },
    facebook: { enabled: false, clientId: '', clientSecret: '' },
  };
}

export function OAuthSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [form, setForm] = useState<OAuthForm>(emptyForm);
  const [shopifyForm, setShopifyForm] = useState<ProviderForm>({
    enabled: false,
    clientId: '',
    clientSecret: '',
  });
  const [busy, setBusy] = useState(false);

  const oauth: OAuthSettingsPublic | undefined = settings?.oauth;
  const shopify = settings?.shopifyOAuth;

  useEffect(() => {
    if (!oauth) return;
    setForm((current) => {
      const next = { ...current };
      for (const provider of PROVIDERS) {
        const stored = oauth.providers[provider.id];
        next[provider.id] = {
          enabled: stored.enabled,
          clientId: '',
          clientSecret: '',
        };
      }
      return next;
    });
  }, [oauth]);

  useEffect(() => {
    if (!shopify) return;
    setShopifyForm({
      enabled: shopify.enabled,
      clientId: '',
      clientSecret: '',
    });
  }, [shopify]);

  if (!oauth) return null;

  function updateProvider(id: OAuthProviderId, patch: Partial<ProviderForm>) {
    setForm((current) => ({
      ...current,
      [id]: { ...current[id], ...patch },
    }));
  }

  async function saveOAuth() {
    if (!isSuperadmin || !oauth) return;
    setBusy(true);
    onError('');
    try {
      const body: Record<string, unknown> = {};
      for (const provider of PROVIDERS) {
        const fields = form[provider.id];
        const entry: Record<string, unknown> = { enabled: fields.enabled };
        // IDs and secrets are send-only: a blank field keeps the stored
        // value (never rendered back, same as the SMS gateway API key).
        if (fields.clientId.trim()) entry.clientId = fields.clientId.trim();
        if (fields.clientSecret.trim())
          entry.clientSecret = fields.clientSecret.trim();
        body[provider.id] = entry;
      }
      await api('/settings/oauth', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      setForm((current) => {
        const next = { ...current };
        for (const provider of PROVIDERS) {
          next[provider.id] = { ...current[provider.id], clientId: '', clientSecret: '' };
        }
        return next;
      });
      onSaved(
        'OAuth settings saved. The auth service picks the change up automatically — no restart needed.',
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function clearProvider(id: OAuthProviderId, label: string) {
    if (!isSuperadmin || !oauth) return;
    setBusy(true);
    onError('');
    try {
      // Explicit empty strings clear the stored credentials (and the
      // provider is disabled) — blank fields on Save keep them, so
      // clearing needs this dedicated action, like Shopify below.
      await api('/settings/oauth', {
        method: 'PATCH',
        body: JSON.stringify({
          [id]: { enabled: false, clientId: '', clientSecret: '' },
        }),
      }).then((r) => readJson(r));
      updateProvider(id, { enabled: false, clientId: '', clientSecret: '' });
      onSaved(
        `${label} credentials cleared. ${label} sign-in is off until new credentials are saved.`,
      );
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveShopify(clear = false) {
    if (!isSuperadmin || !shopify) return;
    setBusy(true);
    onError('');
    try {
      const body: Record<string, unknown> = clear
        ? { enabled: false, clientId: '', clientSecret: '' }
        : { enabled: shopifyForm.enabled };
      if (!clear && shopifyForm.clientId.trim())
        body.clientId = shopifyForm.clientId.trim();
      if (!clear && shopifyForm.clientSecret.trim())
        body.clientSecret = shopifyForm.clientSecret.trim();
      await api('/settings/shopify-oauth', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      setShopifyForm((current) => ({
        ...current,
        clientId: '',
        clientSecret: '',
      }));
      onSaved(
        clear
          ? 'Shopify app credentials cleared. One-click Shopify connect is off.'
          : 'Shopify app settings saved.',
      );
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
          <h2>OAuth</h2>
          <p>
            The shared social sign-in providers tenants use on the login
            pages — one platform configuration, like SMTP and the SMS
            gateway. A provider shows on a login page only when it is
            enabled here and has both a client ID and a client secret.
          </p>
        </div>
      </div>
      {PROVIDERS.map((provider, index) => {
        const stored = oauth.providers[provider.id];
        const fields = form[provider.id];
        const redirectUri = oauth.redirectUris[provider.id];
        return (
          <div key={provider.id}>
            {index > 0 ? (
              <div className="section-divider" aria-hidden="true" />
            ) : null}
            <div className="card-head">
              <div>
                <h3 className="subsection-title">{provider.label}</h3>
              </div>
              <span
                className={`badge badge--${stored.configured ? 'accent' : 'neutral'}`}
              >
                {stored.configured ? 'Configured' : 'Not configured'}
              </span>
              {stored.envOverride ? (
                <span className="badge badge--neutral">
                  Env override active
                </span>
              ) : null}
            </div>
            <p className="muted-note">{provider.hint}</p>
            {stored.envOverride ? (
              <p className="muted-note">
                Environment variables on the auth service currently
                override the credentials saved here for {provider.label}.
              </p>
            ) : null}
            <div className="domain-flags">
              <label>
                <input
                  type="checkbox"
                  checked={fields.enabled}
                  onChange={(event) =>
                    updateProvider(provider.id, {
                      enabled: event.target.checked,
                    })
                  }
                  disabled={!isSuperadmin}
                />
                {`Enable ${provider.label} sign-in`}
              </label>
            </div>
            <div className="domain-config-grid">
              <label className="inline-field">
                <span>Client ID</span>
                <input
                  value={fields.clientId}
                  onChange={(event) =>
                    updateProvider(provider.id, {
                      clientId: event.target.value,
                    })
                  }
                  placeholder={
                    stored.hasClientId
                      ? 'Saved — leave blank to keep it'
                      : `Paste the ${provider.label} client ID`
                  }
                  aria-label={`${provider.label} client ID`}
                  autoComplete="off"
                  disabled={!isSuperadmin}
                />
              </label>
              <label className="inline-field">
                <span>Client secret</span>
                <input
                  type="password"
                  value={fields.clientSecret}
                  onChange={(event) =>
                    updateProvider(provider.id, {
                      clientSecret: event.target.value,
                    })
                  }
                  placeholder={
                    stored.hasClientSecret
                      ? 'Saved — leave blank to keep it'
                      : `Paste the ${provider.label} client secret`
                  }
                  aria-label={`${provider.label} client secret`}
                  autoComplete="new-password"
                  disabled={!isSuperadmin}
                />
              </label>
              {redirectUri ? (
                <label className="inline-field">
                  <span>Redirect URI (register exactly this)</span>
                  <input
                    value={redirectUri}
                    readOnly
                    aria-label={`${provider.label} redirect URI`}
                    onFocus={(event) => event.target.select()}
                  />
                </label>
              ) : (
                <p className="muted-note">
                  The redirect URI will show here once the platform API
                  can derive the central auth host.
                </p>
              )}
            </div>
            {stored.hasClientId || stored.hasClientSecret ? (
              <div className="progress-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() =>
                    void clearProvider(provider.id, provider.label)
                  }
                  disabled={busy || !isSuperadmin}
                >
                  {`Clear ${provider.label} credentials`}
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
      {shopify ? (
        <div>
          <div className="section-divider" aria-hidden="true" />
          <div className="card-head">
            <div>
              <h3 className="subsection-title">Shopify</h3>
            </div>
            <span
              className={`badge badge--${shopify.configured ? 'accent' : 'neutral'}`}
            >
              {shopify.configured ? 'Configured' : 'Not configured'}
            </span>
          </div>
          <p className="muted-note">
            The shared Shopify app tenants connect their stores with —
            one platform configuration. Tenants only approve on Shopify;
            they never enter these credentials.
          </p>
          <div className="domain-flags">
            <label>
              <input
                type="checkbox"
                checked={shopifyForm.enabled}
                onChange={(event) =>
                  setShopifyForm((current) => ({
                    ...current,
                    enabled: event.target.checked,
                  }))
                }
                disabled={!isSuperadmin}
              />
              Enable Shopify one-click connect
            </label>
          </div>
          <div className="domain-config-grid">
            <label className="inline-field">
              <span>Client ID</span>
              <input
                value={shopifyForm.clientId}
                onChange={(event) =>
                  setShopifyForm((current) => ({
                    ...current,
                    clientId: event.target.value,
                  }))
                }
                placeholder={
                  shopify.hasClientId
                    ? 'Saved — leave blank to keep it'
                    : 'Paste the Shopify client ID'
                }
                aria-label="Shopify client ID"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
            <label className="inline-field">
              <span>Client secret</span>
              <input
                type="password"
                value={shopifyForm.clientSecret}
                onChange={(event) =>
                  setShopifyForm((current) => ({
                    ...current,
                    clientSecret: event.target.value,
                  }))
                }
                placeholder={
                  shopify.hasClientSecret
                    ? 'Saved — leave blank to keep it'
                    : 'Paste the Shopify client secret'
                }
                aria-label="Shopify client secret"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
          </div>
          <div className="progress-actions">
            <button
              type="button"
              className="button button--accent"
              onClick={() => void saveShopify()}
              disabled={busy || !isSuperadmin}
            >
              {busy ? 'Saving…' : 'Save Shopify settings'}
            </button>
            {shopify.hasClientId || shopify.hasClientSecret ? (
              <button
                type="button"
                className="button"
                onClick={() => void saveShopify(true)}
                disabled={busy || !isSuperadmin}
              >
                Clear credentials
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <p className="muted-note">
        If the same provider is also configured by environment variables
        on the auth service, those values take precedence over the ones
        saved here (badged “Env override active” above). Saved changes
        apply automatically — the auth service refreshes its provider
        configuration in the background, no restart needed.
      </p>
      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can change OAuth settings.
        </p>
      ) : null}
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={() => void saveOAuth()}
          disabled={busy || !isSuperadmin}
        >
          {busy ? 'Saving…' : 'Save OAuth settings'}
        </button>
      </div>
    </section>
  );
}
