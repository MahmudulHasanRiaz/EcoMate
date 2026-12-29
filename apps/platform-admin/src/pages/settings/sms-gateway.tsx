import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ErrorNote } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import { formatMoney } from '../../lib/format';
import type { SettingsSectionProps } from './sections';
import type { SmsGatewaySettingsPublic, SmsProvider } from '../../types';
import {
  SxChip,
  SxDisclosure,
  SxLabel,
  SxMissing,
  SxNote,
  SxPanel,
  SxSaveButton,
  SxSteps,
  type SxTone,
} from './settings-ui';

interface GatewayBalance {
  provider: string | null;
  balance: number | null;
  unit: 'sms' | 'bdt' | null;
  error?: string;
}

const PROVIDER_LABELS: Record<SmsProvider, string> = {
  mimsms: 'MiMSMS',
  bulksmsbd: 'BulkSMSBD',
  ummahhostbd: 'UmmahHostBD',
  automas: 'Automas',
};

const PROVIDER_GLYPHS: Record<SmsProvider, string> = {
  mimsms: 'Mi',
  bulksmsbd: 'B',
  ummahhostbd: 'U',
  automas: 'A',
};

const PROVIDER_STEPS: Record<SmsProvider, string[]> = {
  mimsms: [
    'Username is the MiMSMS panel login email.',
    'Paste the API key.',
    'Copy the exact active Sender ID from MiMSMS panel → Utility → Sender ID into the Sender ID field below (masking name or non-masking number), then save and send a test SMS.',
  ],
  bulksmsbd: [
    'Paste the API key.',
    'Set the sender ID, then save and send a test SMS.',
  ],
  ummahhostbd: [],
  automas: [
    'Paste the API key and set the sender ID.',
    'Copy the endpoint URL from the Automas panel — it is not in the public docs, and Automas cannot send without it.',
    'Save, then send a test SMS.',
  ],
};

/** BD mobile: +8801XXXXXXXXX or 01XXXXXXXXX (operator prefixes 3–9). */
// Bangla digits (০১৭…) fold to ASCII before ASCII-only validation/sending.
function foldBanglaDigits(value: string): string {
  return value.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6));
}

function isBdMobile(value: string): boolean {
  return /^(\+8801[3-9]\d{8}|01[3-9]\d{8})$/.test(foldBanglaDigits(value).trim());
}

export function SmsGatewaySection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api, session } = useAuth();
  const isSuperadmin = session?.user.role === 'SUPERADMIN';
  const [provider, setProvider] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [username, setUsername] = useState('');
  const [senderId, setSenderId] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [testTo, setTestTo] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [balance, setBalance] = useState<GatewayBalance | null>(null);
  const [balanceFailed, setBalanceFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const gateway: SmsGatewaySettingsPublic | undefined = settings?.smsGateway;

  useEffect(() => {
    if (!gateway) return;
    setProvider(gateway.provider ?? '');
    setApiKey('');
    setUsername('');
    setSenderId(gateway.senderId ?? '');
    setEndpoint(gateway.endpoint ?? '');
  }, [gateway]);

  useEffect(() => {
    let cancelled = false;
    api('/settings/sms-gateway/balance')
      .then((r) => readJson<GatewayBalance>(r))
      .then((result) => {
        if (!cancelled) {
          setBalance(result);
          setBalanceFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setBalanceFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  if (!gateway) return null;

  const selected = (provider || null) as SmsProvider | null;
  const isPendingProvider = selected === 'ummahhostbd';
  const needsUsername = selected === 'mimsms';
  const needsSenderId = selected !== null && !isPendingProvider;
  const needsEndpoint = selected === 'automas';

  async function saveGateway() {
    if (!isSuperadmin || !gateway) return;
    setBusy('sms');
    onError('');
    try {
      const body: Record<string, unknown> = {
        provider: selected,
      };
      // Secrets are send-only: a blank field keeps the stored value
      // (never rendered back, same as the SMTP password).
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (needsUsername && username.trim()) body.username = username.trim();
      if (needsSenderId) {
        if (senderId.trim()) body.senderId = senderId.trim();
        else if (gateway.senderId !== null) body.senderId = null;
      }
      if (needsEndpoint) {
        if (endpoint.trim()) body.endpoint = endpoint.trim();
        else if (gateway.endpoint !== null) body.endpoint = null;
      }
      await api('/settings/sms-gateway', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      setApiKey('');
      setUsername('');
      onSaved('SMS gateway settings saved.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function sendTestSms() {
    if (!isSuperadmin) return;
    if (!testTo.trim() || !isBdMobile(testTo)) {
      setTestError(
        'Enter a Bangladeshi mobile number (+8801XXXXXXXXX or 01XXXXXXXXX).',
      );
      return;
    }
    setBusy('sms-test');
    setTestError(null);
    setTestResult(null);
    try {
      const result = await api('/settings/sms-gateway/test', {
        method: 'POST',
        body: JSON.stringify({ to: foldBanglaDigits(testTo).trim() }),
      }).then((r) =>
        readJson<{
          sent: boolean;
          provider: string;
          messageId?: string;
          /** Segments the test message used (GSM-7 160 / Unicode 70). */
          segments?: number;
          remaining?: number;
        }>(r),
      );
      setTestResult(
        `Test SMS sent to ${testTo.trim()} via ${PROVIDER_LABELS[result.provider as SmsProvider] ?? result.provider}` +
          (typeof result.segments === 'number'
            ? ` · ${result.segments.toLocaleString('en-BD')} ${result.segments === 1 ? 'segment' : 'segments'}`
            : '') +
          (result.messageId ? ` (message ${result.messageId})` : '') +
          (typeof result.remaining === 'number'
            ? ` · ${result.remaining.toLocaleString('en-BD')} SMS left.`
            : '.'),
      );
    } catch (err) {
      // R-F7b (SMTP): the result must show INLINE here in the section.
      // The page-level error banner lives at the top of the page, far
      // above this section, so a setup error was invisible to an
      // operator scrolled down here.
      setTestError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const pieces: { label: string; done: boolean }[] = selected
    ? [
        ...(needsUsername
          ? [
              {
                label: 'Username',
                done: Boolean(username.trim() || gateway.hasUsername),
              },
            ]
          : []),
        ...(isPendingProvider
          ? []
          : [
              {
                label: 'API key',
                done: Boolean(apiKey.trim() || gateway.hasApiKey),
              },
            ]),
        ...(needsSenderId
          ? [
              {
                label: 'Sender ID',
                done: Boolean(senderId.trim()),
              },
            ]
          : []),
        ...(needsEndpoint
          ? [{ label: 'Endpoint', done: Boolean(endpoint.trim()) }]
          : []),
      ]
    : [];
  const missing = pieces.filter((piece) => !piece.done).map((p) => p.label);

  const tone: SxTone = gateway.configured
    ? 'ready'
    : selected
      ? 'incomplete'
      : 'off';

  const balanceValue =
    balanceFailed || balance === null || balance.balance === null
      ? null
      : balance.unit === 'bdt'
        ? formatMoney(balance.balance, 'BDT')
        : `${balance.balance.toLocaleString('en-BD')} SMS`;
  const balanceVia = balance?.provider
    ? (PROVIDER_LABELS[balance.provider as SmsProvider] ?? balance.provider)
    : null;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>SMS gateway</h2>
          <p>Shared gateway for OTP and notifications · non-masking.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone={balanceValue ? 'ready' : 'off'}>
            {balanceValue
              ? `Balance ${balanceValue}${balanceVia ? ` · via ${balanceVia}` : ''}`
              : 'Balance unavailable'}
          </SxChip>
          {gateway.envOverrides && gateway.envOverrides.length > 0 ? (
            <SxChip tone="info">Env override active</SxChip>
          ) : null}
        </span>
      </div>

      <SxPanel
        glyph={selected ? PROVIDER_GLYPHS[selected] : '—'}
        title={selected ? PROVIDER_LABELS[selected] : 'No provider'}
        subtitle={
          selected ? 'Shared SMS gateway' : 'OTP and notifications off'
        }
        tone={tone}
        statusLabel={
          gateway.configured
            ? 'Configured'
            : isPendingProvider
              ? 'Pending'
              : undefined
        }
        segments={
          pieces.length > 0
            ? {
                done: pieces.filter((piece) => piece.done).length,
                total: pieces.length,
              }
            : undefined
        }
      >
        {selected && !isPendingProvider && missing.length > 0 ? (
          <SxMissing items={missing} />
        ) : null}
        {gateway.envOverrides && gateway.envOverrides.length > 0 ? (
          <SxNote tone="incomplete">
            Env vars override: {gateway.envOverrides.join(', ')} — edits
            here have no effect until they are cleared.
          </SxNote>
        ) : null}
        {isPendingProvider ? (
          <SxNote tone="incomplete">
            API details pending — no public docs yet. Fields below are
            placeholders; do not guess an endpoint.
          </SxNote>
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <span>Provider</span>
            <select
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
              aria-label="SMS provider"
              disabled={!isSuperadmin}
            >
              <option value="">None — no SMS gateway</option>
              {(Object.keys(PROVIDER_LABELS) as SmsProvider[]).map((key) => (
                <option key={key} value={key}>
                  {PROVIDER_LABELS[key]}
                </option>
              ))}
            </select>
          </label>
          {needsUsername ? (
            <label className="inline-field">
              <SxLabel saved={gateway.hasUsername}>
                Username (panel login email)
              </SxLabel>
              <input
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder={
                  gateway.hasUsername
                    ? 'Saved — leave blank to keep it'
                    : 'you@example.com'
                }
                aria-label="MiMSMS username"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
          ) : null}
          {selected && !isPendingProvider ? (
            <label className="inline-field">
              <SxLabel saved={gateway.hasApiKey}>API key</SxLabel>
              <input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={
                  gateway.hasApiKey
                    ? 'Saved — leave blank to keep it'
                    : 'Paste the provider API key'
                }
                aria-label="Provider API key"
                autoComplete="new-password"
                disabled={!isSuperadmin}
              />
            </label>
          ) : null}
          {needsSenderId ? (
            <label className="inline-field">
              <SxLabel saved={Boolean(gateway.senderId)}>
                Sender ID
              </SxLabel>
              <input
                value={senderId}
                onChange={(event) => setSenderId(event.target.value)}
                placeholder={
                  selected === 'mimsms'
                    ? 'Exact Sender ID from MiMSMS panel → Utility → Sender ID'
                    : 'Exact Sender ID from the provider panel'
                }
                aria-label="Sender ID"
                maxLength={64}
                disabled={!isSuperadmin}
              />
            </label>
          ) : null}
          {needsEndpoint ? (
            <label className="inline-field">
              <SxLabel saved={Boolean(gateway.endpoint)}>
                Endpoint (required for Automas)
              </SxLabel>
              <input
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
                placeholder="https://… (copy from the Automas panel)"
                aria-label="Automas endpoint"
                autoComplete="off"
                disabled={!isSuperadmin}
              />
            </label>
          ) : null}
          {isPendingProvider ? (
            <>
              <label className="inline-field">
                <span>API key</span>
                <input
                  value=""
                  placeholder="Pending — API details not confirmed yet"
                  aria-label="UmmahHostBD API key (pending)"
                  disabled
                />
              </label>
              <label className="inline-field">
                <span>Sender ID</span>
                <input
                  value=""
                  placeholder="Pending — API details not confirmed yet"
                  aria-label="UmmahHostBD sender ID (pending)"
                  disabled
                />
              </label>
            </>
          ) : null}
        </div>
        {selected && !isPendingProvider ? (
          <SxDisclosure
            title={`${PROVIDER_LABELS[selected]} setup`}
            count={PROVIDER_STEPS[selected].length}
          >
            <SxSteps steps={PROVIDER_STEPS[selected]} />
          </SxDisclosure>
        ) : null}
        {balanceValue === null && balance?.error ? (
          <SxNote tone="incomplete">
            Balance check failed — {balance.error}
          </SxNote>
        ) : balanceValue === null &&
          balance !== null &&
          !balanceFailed &&
          balance.balance === null ? (
          <SxNote tone="off">This provider has no balance check.</SxNote>
        ) : null}
        <SxNote>
          BTRC: promotional SMS in Bengali (Unicode) only — OTP may be
          English.
        </SxNote>
        {!isSuperadmin ? <SxNote tone="off">Superadmin only.</SxNote> : null}
        <SxSaveButton
          label="Save SMS gateway settings"
          busy={busy === 'sms'}
          dirty={
            provider !== (gateway.provider ?? '') ||
            senderId !== (gateway.senderId ?? '') ||
            endpoint !== (gateway.endpoint ?? '') ||
            apiKey.trim() !== '' ||
            username.trim() !== ''
          }
          disabled={!isSuperadmin}
          onClick={() => void saveGateway()}
        />
      </SxPanel>

      {/* Test SMS only exists once a provider is saved (absent =
          hidden); the test always sends via the saved provider. */}
      {gateway.provider ? (
      <SxPanel
        glyph="✓"
        title="Test SMS"
        subtitle={
          selected ? `Via ${PROVIDER_LABELS[selected]}` : 'No provider'
        }
        tone={
          gateway.configured
            ? 'ready'
            : isPendingProvider || selected
              ? 'incomplete'
              : 'off'
        }
        statusLabel={
          gateway.configured
            ? 'Ready to test'
            : isPendingProvider
              ? 'Pending'
              : 'Not configured'
        }
      >
        {!selected ? (
          <SxNote tone="off">
            Choose a provider and save it before sending a test SMS.
          </SxNote>
        ) : (
        <div className="test-row">
          <label className="inline-field">
            <span>Send a test SMS to</span>
            <input
              type="tel"
              value={testTo}
              onChange={(event) => setTestTo(event.target.value)}
              placeholder="+8801XXXXXXXXX"
              aria-label="Test SMS mobile number"
              disabled={!isSuperadmin || isPendingProvider}
            />
          </label>
          <button
            type="button"
            className="button"
            onClick={() => void sendTestSms()}
            disabled={
              !!busy || !isSuperadmin || !testTo.trim() || isPendingProvider
            }
          >
            {busy === 'sms-test' ? 'Sending…' : 'Send test SMS'}
          </button>
        </div>
        )}
        {!gateway.configured && !isPendingProvider ? (
          <SxNote tone="incomplete">
            Not configured yet — sending shows the setup error until it
            is.
          </SxNote>
        ) : null}
        {isPendingProvider ? (
          <SxNote tone="incomplete">
            Test sends disabled until UmmahHostBD API details are
            confirmed.
          </SxNote>
        ) : null}
        {testResult ? (
          <div role="status">
            <SxNote tone="ready">{testResult}</SxNote>
          </div>
        ) : null}
        {testError ? <ErrorNote message={testError} /> : null}
      </SxPanel>
      ) : null}
    </section>
  );
}
