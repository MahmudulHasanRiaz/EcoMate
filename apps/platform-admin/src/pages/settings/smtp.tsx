import { useEffect, useState } from 'react';
import { useAuth } from '../../auth';
import { ErrorNote } from '../../components/ui';
import { errorMessage, readJson } from '../../lib/api';
import { smtpSourceLabel } from '../../lib/settings';
import type { SettingsSectionProps } from './sections';
import {
  SxChip,
  SxLabel,
  SxMissing,
  SxNote,
  SxPanel,
  SxToggle,
} from './settings-ui';

export function SmtpSection({
  settings,
  onSaved,
  onError,
}: SettingsSectionProps) {
  const { api, session } = useAuth();
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpSecure, setSmtpSecure] = useState(false);
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [smtpFrom, setSmtpFrom] = useState('');
  const [smtpFromName, setSmtpFromName] = useState('');
  const [testEmail, setTestEmail] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Username the operator explicitly confirmed after the autofill warning
  // below (see saveSmtp). Keyed by value so editing the field re-arms it.
  const [autofillConfirmedFor, setAutofillConfirmedFor] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!settings) return;
    setSmtpHost(settings.smtp.host);
    setSmtpPort(String(settings.smtp.port));
    setSmtpSecure(settings.smtp.secure);
    setSmtpUser(settings.smtp.user);
    setSmtpPass('');
    setSmtpFrom(settings.smtp.from);
    setSmtpFromName(settings.smtp.fromName || 'EcoMate');
    setTestEmail((current) => current || session?.user.email || '');
  }, [settings, session?.user.email]);

  if (!settings) return null;

  // Saved-state pieces for the panel signal: host + from address are
  // what make outgoing mail possible; username/sender name are
  // optional, so they get saved ticks but no missing chips.
  const savedPieces = [
    { label: 'SMTP host', done: Boolean(settings.smtp.host) },
    { label: 'SMTP username', done: Boolean(settings.smtp.user) },
    { label: 'Sender name', done: Boolean(settings.smtp.fromName) },
    { label: 'From address', done: Boolean(settings.smtp.from) },
  ];
  const missing = settings.smtp.configured
    ? []
    : savedPieces.filter((piece) => !piece.done).map((piece) => piece.label);

  async function saveSmtp() {
    // F8: password managers autofill this form with the CONSOLE login
    // (same origin as /login). If the username is the operator's own login
    // email while no SMTP user was ever saved, warn once instead of saving
    // silently. It must NOT hard-block: a Gmail/Workspace SMTP username
    // legitimately IS the login email, and the old unconditional refusal
    // deadlocked that setup — credentials never saved, test send then ran
    // unauthenticated (Gmail 530). A second Save with the same username
    // is the operator confirming it is intentional.
    const fromAddress =
      smtpFrom.trim() ||
      (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpUser.trim())
        ? smtpUser.trim()
        : '');
    if (!smtpHost.trim() || !fromAddress) {
      onError('SMTP host and From address are required.');
      return;
    }
    if (
      smtpHost.trim().toLowerCase() === 'smtp.gmail.com' &&
      smtpUser.trim() &&
      fromAddress.toLowerCase() !== smtpUser.trim().toLowerCase()
    ) {
      onError(
        'Gmail requires the From address to match the SMTP username (or a verified alias). Set From to the username address.',
      );
      return;
    }
    const normalizedUser = smtpUser.trim().toLowerCase();
    if (
      normalizedUser &&
      session?.user.email &&
      normalizedUser === session.user.email.toLowerCase() &&
      !settings?.smtp.user &&
      autofillConfirmedFor !== normalizedUser
    ) {
      setAutofillConfirmedFor(normalizedUser);
      onError(
        'The SMTP username is your own console login email — your password manager may have autofilled it. If this is intentional (e.g. Gmail), check the password and press Save again to confirm.',
      );
      return;
    }
    setBusy('smtp');
    onError('');
    try {
      const body: Record<string, unknown> = {
        host: smtpHost.trim(),
        port: Number(smtpPort),
        secure: smtpSecure,
        user: smtpUser.trim(),
        from: fromAddress,
        fromName: smtpFromName.trim() || 'EcoMate',
      };
      if (smtpPass) body.pass = smtpPass;
      await api('/settings/smtp', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      onSaved('SMTP settings saved and applied to outgoing mail.');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function sendTestEmail() {
    if (!testEmail.trim()) {
      setTestError('Enter an address to send the test email to.');
      return;
    }
    setBusy('smtp-test');
    setTestError(null);
    setTestResult(null);
    try {
      await api('/settings/smtp/test', {
        method: 'POST',
        body: JSON.stringify({ to: testEmail.trim() }),
      }).then((r) => readJson(r));
      setTestResult(`Test email sent to ${testEmail.trim()}.`);
    } catch (err) {
      // R-F7b: the result must show INLINE here in the SMTP section. The
      // page-level error banner lives at the top of the page, far above
      // this section, so a setup error was invisible to an operator
      // scrolled down here — the click appeared to do nothing.
      setTestError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>SMTP and email</h2>
          <p>Verification, welcome and billing mail.</p>
        </div>
        <span className="sx-chips">
          <SxChip tone={settings.smtp.configured ? 'ready' : 'incomplete'}>
            {settings.smtp.configured ? 'Configured' : 'Not configured'}
          </SxChip>
        </span>
      </div>

      <SxPanel
        glyph="@"
        title="Outgoing mail server"
        subtitle={smtpSourceLabel(settings.smtp.source)}
        tone={settings.smtp.configured ? 'ready' : 'incomplete'}
        statusLabel={settings.smtp.configured ? 'Configured' : 'Not configured'}
        segments={{
          done: savedPieces.filter((piece) => piece.done).length,
          total: savedPieces.length,
        }}
      >
        <SxMissing items={missing} />
        {settings.smtp.source === 'env' ? (
          <SxNote tone="incomplete">
            SMTP_HOST is set in the environment — stored settings apply only
            when it is unset.
          </SxNote>
        ) : null}
        <div className="domain-config-grid">
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.smtp.host)}>SMTP host</SxLabel>
            <input
              value={smtpHost}
              onChange={(event) => setSmtpHost(event.target.value)}
              placeholder="smtp.example.com"
              aria-label="SMTP host"
            />
          </label>
          <label className="inline-field">
            <SxLabel>SMTP port</SxLabel>
            <input
              type="number"
              min="1"
              max="65535"
              value={smtpPort}
              onChange={(event) => setSmtpPort(event.target.value)}
              aria-label="SMTP port"
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.smtp.user)}>
              SMTP username
            </SxLabel>
            <input
              value={smtpUser}
              onChange={(event) => setSmtpUser(event.target.value)}
              placeholder="Optional"
              aria-label="SMTP username"
              name="smtp-username"
              autoComplete="off"
            />
          </label>
          <label className="inline-field">
            <SxLabel>SMTP password</SxLabel>
            <input
              type="password"
              value={smtpPass}
              onChange={(event) => setSmtpPass(event.target.value)}
              placeholder="Leave blank to keep the current password"
              aria-label="SMTP password"
              name="smtp-password"
              autoComplete="new-password"
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.smtp.fromName)}>
              Sender name
            </SxLabel>
            <input
              value={smtpFromName}
              onChange={(event) => setSmtpFromName(event.target.value)}
              placeholder="EcoMate"
              aria-label="Sender name"
              maxLength={100}
            />
          </label>
          <label className="inline-field">
            <SxLabel saved={Boolean(settings.smtp.from)}>
              From address
            </SxLabel>
            <input
              type="email"
              value={smtpFrom}
              onChange={(event) => setSmtpFrom(event.target.value)}
              placeholder="no-reply@ecomate.bd"
              aria-label="From address"
            />
          </label>
        </div>
        <SxNote>
          {`From: ${smtpFromName.trim() || 'EcoMate'} <${smtpFrom.trim() || smtpUser.trim() || 'from address'}> · Test to: ${testEmail.trim() || 'test recipient'}`}
        </SxNote>
        {/* The TLS flag is not a grid field — it sits below the grid, like
            the flags in the Tax and Landing sections. */}
        <div className="domain-flags">
          <label>
            <SxToggle
              checked={smtpSecure}
              onChange={setSmtpSecure}
              label="Use TLS (port 465)"
            />
            Use TLS (port 465)
          </label>
        </div>
        <div className="progress-actions">
          <button
            type="button"
            className="button button--accent"
            onClick={() => void saveSmtp()}
            disabled={!!busy}
          >
            {busy === 'smtp' ? 'Saving…' : 'Save SMTP settings'}
          </button>
        </div>
      </SxPanel>

      {/* Test email is its own panel (SM1 — the old layout scattered the
          Save button, test input, Send button and note across two grids
          with no separation). */}
      <SxPanel
        glyph="→"
        title="Test email"
        subtitle="Prove the saved settings can send"
        tone={settings.smtp.configured ? 'ready' : 'incomplete'}
        statusLabel={settings.smtp.configured ? 'Ready to test' : 'Not configured'}
      >
        <div className="test-row">
          <label className="inline-field">
            <SxLabel>Send a test email to</SxLabel>
            <input
              type="email"
              value={testEmail}
              onChange={(event) => setTestEmail(event.target.value)}
              placeholder="you@example.com"
              aria-label="Test email address"
            />
          </label>
          <button
            type="button"
            className="button"
            onClick={() => void sendTestEmail()}
            disabled={!!busy || !testEmail.trim()}
          >
            {busy === 'smtp-test' ? 'Sending…' : 'Send test email'}
          </button>
        </div>
        {!settings.smtp.configured ? (
          <SxNote tone="incomplete">
            SMTP is not configured yet — sending will show the setup error
            until it is.
          </SxNote>
        ) : null}
        {testResult ? (
          <div role="status">
            <SxNote tone="ready">{testResult}</SxNote>
          </div>
        ) : null}
        {testError ? <ErrorNote message={testError} /> : null}
      </SxPanel>
    </section>
  );
}
