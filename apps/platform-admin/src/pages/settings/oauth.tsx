import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ConfirmDialog } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import type { SettingsSectionProps } from './sections';
import type { OAuthSettingsPublic } from '../../types';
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

type OAuthProviderId = 'google' | 'github' | 'facebook';

const PROVIDERS: {
  id: OAuthProviderId;
  label: string;
  glyph: string;
  subtitle: string;
  setupSteps: string[];
}[] = [
  {
    id: 'google',
    label: 'Google',
    glyph: 'G',
    subtitle: 'Google Cloud Console',
    setupSteps: [
      'In Google Cloud Console → APIs & Services → Credentials, open the OAuth client.',
      'Add the redirect URI above under Authorized redirect URIs — exactly as shown.',
      'Paste the client ID and secret here, enable, and save.',
    ],
  },
  {
    id: 'github',
    label: 'GitHub',
    glyph: 'GH',
    subtitle: 'GitHub App settings',
    setupSteps: [
      'Open the GitHub App settings (or OAuth App settings).',
      'Set the Authorization callback URL to the redirect URI above — exactly as shown.',
      'Paste the client ID and secret here, enable, and save.',
    ],
  },
  {
    id: 'facebook',
    label: 'Facebook',
    glyph: 'f',
    subtitle: 'Facebook Login settings',
    setupSteps: [
      'In the Facebook App settings, open Facebook Login.',
      'Add the redirect URI above under Valid OAuth Redirect URIs — exactly as shown.',
      'Paste the client ID and secret here, enable, and save.',
    ],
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

const toneOf = (configured: boolean, enabled: boolean): SxTone =>
  configured ? 'ready' : enabled ? 'incomplete' : 'off';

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
  // Clearing stored credentials is destructive and one click used to
  // do it with no confirm — route it through a danger ConfirmDialog.
  const [pendingClear, setPendingClear] = useState<{
    label: string;
    run: () => Promise<void>;
  } | null>(null);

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

  const shopifyPieces = shopify
    ? [
        {
          label: 'Client ID',
          done: Boolean(shopifyForm.clientId.trim() || shopify.hasClientId),
        },
        {
          label: 'Client secret',
          done: Boolean(
            shopifyForm.clientSecret.trim() || shopify.hasClientSecret,
          ),
        },
      ]
    : [];

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>OAuth</h2>
          <p>
            One shared config per provider — shows on login pages when
            enabled and configured.
          </p>
        </div>
      </div>

      {PROVIDERS.map((provider) => {
        const stored = oauth.providers[provider.id];
        const fields = form[provider.id];
        const redirectUri = oauth.redirectUris[provider.id];
        const pieces = [
          {
            label: 'Client ID',
            done: Boolean(fields.clientId.trim() || stored.hasClientId),
          },
          {
            label: 'Client secret',
            done: Boolean(
              fields.clientSecret.trim() || stored.hasClientSecret,
            ),
          },
        ];
        return (
          <SxPanel
            key={provider.id}
            glyph={provider.glyph}
            title={provider.label}
            subtitle={provider.subtitle}
            tone={toneOf(stored.configured, fields.enabled)}
            statusLabel={stored.configured ? 'Configured' : undefined}
            collapsible
            defaultOpen={fields.enabled || stored.configured}
            segments={{
              done: pieces.filter((piece) => piece.done).length,
              total: pieces.length,
            }}
            toggle={
              <SxToggle
                checked={fields.enabled}
                onChange={(enabled) =>
                  updateProvider(provider.id, { enabled })
                }
                label={`Enable ${provider.label} sign-in`}
                disabled={!isSuperadmin}
              />
            }
          >
            {fields.enabled && !stored.configured ? (
              <SxMissing
                items={pieces
                  .filter((piece) => !piece.done)
                  .map((piece) => piece.label)}
              />
            ) : null}
            {stored.envOverride ? (
              <span className="sx-chips">
                <SxChip tone="info">Env override active</SxChip>
              </span>
            ) : null}
            {stored.envOverride ? (
              <SxNote tone="incomplete">
                Env vars on the auth service override the credentials
                saved here.
              </SxNote>
            ) : null}
            <div className="domain-config-grid">
              <label className="inline-field">
                <SxLabel saved={stored.hasClientId}>Client ID</SxLabel>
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
                <SxLabel saved={stored.hasClientSecret}>
                  Client secret
                </SxLabel>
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
            </div>
            {redirectUri ? (
              <SxCopyRow
                label={`${provider.label} redirect URI`}
                value={redirectUri}
              />
            ) : (
              <SxNote tone="incomplete">
                Redirect URI appears once the central auth host is
                derivable.
              </SxNote>
            )}
            <SxDisclosure title={`${provider.label} setup`} count={3}>
              <SxSteps steps={provider.setupSteps} />
            </SxDisclosure>
            {stored.hasClientId || stored.hasClientSecret ? (
              <div className="progress-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() =>
                    setPendingClear({
                      label: provider.label,
                      run: () => clearProvider(provider.id, provider.label),
                    })
                  }
                  disabled={busy || !isSuperadmin}
                >
                  {`Clear ${provider.label} credentials`}
                </button>
              </div>
            ) : null}
          </SxPanel>
        );
      })}

      {shopify ? (
        <SxPanel
          glyph="S"
          title="Shopify"
          subtitle="One-click store connect"
          tone={toneOf(shopify.configured, shopifyForm.enabled)}
          statusLabel={shopify.configured ? 'Configured' : undefined}
          collapsible
          defaultOpen={shopifyForm.enabled || shopify.configured}
          segments={{
            done: shopifyPieces.filter((piece) => piece.done).length,
            total: shopifyPieces.length,
          }}
          toggle={
            <SxToggle
              checked={shopifyForm.enabled}
              onChange={(enabled) =>
                setShopifyForm((current) => ({ ...current, enabled }))
              }
              label="Enable Shopify one-click connect"
              disabled={!isSuperadmin}
            />
          }
        >
          {shopifyForm.enabled && !shopify.configured ? (
            <SxMissing
              items={shopifyPieces
                .filter((piece) => !piece.done)
                .map((piece) => piece.label)}
            />
          ) : null}
          <div className="domain-config-grid">
            <label className="inline-field">
              <SxLabel saved={shopify.hasClientId}>Client ID</SxLabel>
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
              <SxLabel saved={shopify.hasClientSecret}>
                Client secret
              </SxLabel>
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
          <SxDisclosure title="Shopify setup" count={3}>
            <SxSteps
              steps={[
                'Paste the shared Shopify app client ID and secret here.',
                'Enable and save.',
                'Tenants only approve on Shopify — they never enter these credentials.',
              ]}
            />
          </SxDisclosure>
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
                onClick={() =>
                  setPendingClear({
                    label: 'Shopify',
                    run: () => saveShopify(true),
                  })
                }
                disabled={busy || !isSuperadmin}
              >
                Clear credentials
              </button>
            ) : null}
          </div>
        </SxPanel>
      ) : null}

      <SxNote>Saved changes apply automatically — no restart needed.</SxNote>
      {!isSuperadmin ? <SxNote tone="off">Superadmin only.</SxNote> : null}
      <ConfirmDialog
        open={pendingClear !== null}
        title={`Clear ${pendingClear?.label ?? ''} credentials?`}
        body={`The stored ${pendingClear?.label ?? ''} client ID and secret will be deleted and cannot be recovered. ${pendingClear?.label ?? ''} sign-in/connect stays off until new credentials are saved.`}
        confirmLabel="Clear credentials"
        danger
        busy={busy}
        onConfirm={async () => {
          if (!pendingClear) return;
          await pendingClear.run();
          setPendingClear(null);
        }}
        onClose={() => setPendingClear(null)}
      />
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
