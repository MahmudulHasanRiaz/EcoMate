import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ErrorNote } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import { formatMoney } from '../../lib/format';
import type { SettingsSectionProps } from './sections';
import type { SmsGatewaySettingsPublic, SmsProvider } from '../../types';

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

const PROVIDER_HINTS: Record<SmsProvider, string> = {
  mimsms:
    'MiMSMS needs the panel login email as username, plus the API key and a sender name.',
  bulksmsbd: 'BulkSMSBD needs the API key and a sender ID.',
  ummahhostbd:
    'UmmahHostBD API details are pending — no public API docs exist yet, so these fields are placeholders. Do not guess an endpoint.',
  automas:
    'Automas needs the API key, a sender ID, and the endpoint URL — copy the endpoint from the Automas panel (it is not in the public docs, and Automas cannot send without it).',
};

/** BD mobile: +8801XXXXXXXXX or 01XXXXXXXXX (operator prefixes 3–9). */
function isBdMobile(value: string): boolean {
  return /^(\+8801[3-9]\d{8}|01[3-9]\d{8})$/.test(value.trim());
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
        body: JSON.stringify({ to: testTo.trim() }),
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
            ? ` · ${result.segments.toLocaleString('en-US')} ${result.segments === 1 ? 'segment' : 'segments'}`
            : '') +
          (result.messageId ? ` (message ${result.messageId})` : '') +
          (typeof result.remaining === 'number'
            ? ` · ${result.remaining.toLocaleString('en-US')} SMS left.`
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

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>SMS gateway</h2>
          <p>
            The shared SMS service tenants use for OTP and notifications —
            one platform gateway, configured here like SMTP. Masking sender
            IDs are a future feature: all SMS sends non-masking for now.
          </p>
        </div>
        <span
          className={`badge badge--${gateway.configured ? 'accent' : 'neutral'}`}
        >
          {gateway.configured ? 'Configured' : 'Not configured'}
        </span>
        {gateway.envOverrides && gateway.envOverrides.length > 0 ? (
          <span className="badge badge--neutral">Env override active</span>
        ) : null}
      </div>
      {gateway.envOverrides && gateway.envOverrides.length > 0 ? (
        <p className="muted-note">
          Environment variables currently override these saved fields:{' '}
          {gateway.envOverrides.join(', ')}. Editing them here has no
          effect until the env vars are cleared.
        </p>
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
        {selected ? (
          <p className="muted-note">{PROVIDER_HINTS[selected]}</p>
        ) : null}
        {needsUsername ? (
          <label className="inline-field">
            <span>Username (panel login email)</span>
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
            <span>API key</span>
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
            <span>
              {selected === 'mimsms' ? 'Sender name' : 'Sender ID'}
            </span>
            <input
              value={senderId}
              onChange={(event) => setSenderId(event.target.value)}
              placeholder={selected === 'mimsms' ? 'EcoMate' : 'e.g. EcoMate'}
              aria-label="Sender ID"
              maxLength={100}
              disabled={!isSuperadmin}
            />
          </label>
        ) : null}
        {needsEndpoint ? (
          <label className="inline-field">
            <span>Endpoint (required for Automas)</span>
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
      <p className="muted-note">
        Gateway balance:{' '}
        {balanceFailed || balance === null ? (
          'unavailable'
        ) : balance.balance === null ? (
          <>
            unavailable
            {balance.error ? ` — ${balance.error}` : ' (this provider has no balance check)'}
          </>
        ) : balance.unit === 'bdt' ? (
          formatMoney(balance.balance)
        ) : (
          `${balance.balance.toLocaleString('en-US')} SMS`
        )}
        {balance?.provider
          ? ` (via ${PROVIDER_LABELS[balance.provider as SmsProvider] ?? balance.provider})`
          : ''}
        .
      </p>
      <p className="muted-note">
        BTRC rule: promotional SMS must be in Bengali (Unicode) — only
        machine-generated SMS such as OTP may be English. Templates must
        support Bengali Unicode for any future promotional SMS.
      </p>
      {!isSuperadmin ? (
        <p className="muted-note">
          Only a superadmin can change SMS gateway settings.
        </p>
      ) : null}
      <div className="progress-actions">
        <button
          type="button"
          className="button button--accent"
          onClick={() => void saveGateway()}
          disabled={!!busy || !isSuperadmin}
        >
          {busy === 'sms' ? 'Saving…' : 'Save SMS gateway settings'}
        </button>
      </div>
      {/* Test SMS is its own sub-section, mirroring the SMTP test-email
          sub-section: divider + heading, one aligned input+button row,
          note below. */}
      <div className="section-divider" aria-hidden="true" />
      <h3 className="subsection-title">Test SMS</h3>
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
      {!gateway.configured ? (
        <p className="muted-note">
          No SMS gateway is configured yet — sending will show the setup
          error until it is.
        </p>
      ) : null}
      {isPendingProvider ? (
        <p className="muted-note">
          UmmahHostBD test sends are disabled until its API details are
          confirmed.
        </p>
      ) : null}
      {testResult ? (
        <p className="muted-note" role="status">
          {testResult}
        </p>
      ) : null}
      {testError ? <ErrorNote message={testError} /> : null}
    </section>
  );
}
