import { useEffect, useState } from 'react';
import { useAuth } from '../auth';
import { ConfirmDialog, ErrorNote, InfoTip, Skeleton } from '../components/ui';
import { plainActionError, readJson } from '../lib/api';
import { formatDate, formatMoney } from '../lib/format';
import {
  canWriteTrustedPostpaid,
  depositAmountError,
  normalizeTrustedPostpaidEnableResult,
  normalizeTrustedPostpaidStatus,
  trustedPostpaidEnableNotice,
  type TrustedPostpaidStatus,
} from '../lib/trusted-postpaid';

const BASE = '/billing/enforcement/trusted-postpaid';

/**
 * Trusted-tenant postpaid deposit card for the tenant detail page.
 * A trusted tenant pays monthly in arrears against a held deposit;
 * the required deposit tracks the highest monthly bill. Enabling (or
 * raising) creates a deposit invoice the tenant pays to fund the held
 * amount. Writes are SUPERADMIN/BILLING only — other roles see the
 * status read-only.
 */
export function TenantTrustedPostpaidCard({
  tenantId,
}: {
  tenantId: string;
}) {
  const { api, session } = useAuth();
  const canWrite = canWriteTrustedPostpaid(session?.user.role);
  const [status, setStatus] = useState<TrustedPostpaidStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<'enable' | 'disable' | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [confirmEnable, setConfirmEnable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api(`${BASE}/${encodeURIComponent(tenantId)}`)
      .then((r) => readJson<unknown>(r))
      .then((body) => {
        if (cancelled) return;
        const next = normalizeTrustedPostpaidStatus(body);
        if (!next) throw new Error('Unexpected trusted postpaid status.');
        setStatus(next);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(plainActionError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, reload]);

  async function enable() {
    const amountError = depositAmountError(amount, status);
    if (amountError) {
      setError(amountError);
      return;
    }
    const wasEnabled = status?.enabled ?? false;
    setBusy('enable');
    setError(null);
    setNotice(null);
    try {
      const body = await api(`${BASE}/enable`, {
        method: 'POST',
        body: JSON.stringify({
          tenantId,
          initialDeposit: Number(amount),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        }),
      }).then((r) => readJson<unknown>(r));
      const result = normalizeTrustedPostpaidEnableResult(body);
      if (result.status) setStatus(result.status);
      else setReload((n) => n + 1);
      setAmount('');
      setReason('');
      setNotice(trustedPostpaidEnableNotice(result.invoice, wasEnabled));
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function disable() {
    setBusy('disable');
    setError(null);
    setNotice(null);
    try {
      const body = await api(`${BASE}/disable`, {
        method: 'POST',
        body: JSON.stringify({ tenantId }),
      }).then((r) => readJson<unknown>(r));
      const next = normalizeTrustedPostpaidStatus(body);
      if (next) setStatus(next);
      else setReload((n) => n + 1);
      setConfirmDisable(false);
      setNotice(
        'Trusted postpaid disabled. Deposit held stays — refund manually after dues are clear.',
      );
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  const enabled = status?.enabled ?? false;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>
            Trusted postpaid
            <InfoTip text="Pays monthly in arrears against a held deposit." />
          </h2>
        </div>
        {status ? (
          <span
            className={`badge badge--${enabled ? 'accent' : 'neutral'}`}
          >
            Trusted postpaid {enabled ? 'On' : 'Off'}
          </span>
        ) : null}
      </div>
      {error ? <ErrorNote message={error} /> : null}
      {notice ? (
        <p className="notice notice--success" role="status">
          {notice}
        </p>
      ) : null}
      {loading ? (
        <Skeleton rows={3} />
      ) : status ? (
        <>
          <dl className="facts">
            <div>
              <dt>Deposit held</dt>
              <dd>{formatMoney(status.depositHeld, status.currency)}</dd>
            </div>
            <div>
              <dt>Highest monthly bill</dt>
              <dd>{formatMoney(status.peakMonthly, status.currency)}</dd>
            </div>
            <div>
              <dt>Required deposit</dt>
              <dd>{formatMoney(status.requiredDeposit, status.currency)}</dd>
            </div>
            {status.unpaidDepositDue > 0 ? (
              <div>
                <dt>Deposit due (unpaid)</dt>
                <dd>
                  <span className="badge badge--warning">
                    {formatMoney(status.unpaidDepositDue, status.currency)}
                  </span>
                </dd>
              </div>
            ) : null}
          </dl>
          {status.grantedAt || status.reason ? (
            <p className="muted-note">
              {status.grantedAt
                ? `Granted ${formatDate(status.grantedAt)}`
                : null}
              {status.grantedAt && status.reason ? ' — ' : null}
              {status.reason}
            </p>
          ) : null}

          {canWrite ? (
            <>
              <div className="section-divider" aria-hidden="true" />
              <h3 className="subsection-title">
                {enabled ? 'Raise required deposit' : 'Enable'}
              </h3>
              <div className="domain-config-grid">
                <label className="inline-field">
                  <span>
                    {enabled
                      ? 'New required deposit (BDT)'
                      : 'Initial estimated deposit (BDT)'}
                  </span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                    placeholder={
                      enabled
                        ? String(Math.ceil(status.requiredDeposit))
                        : '1500'
                    }
                    aria-label={
                      enabled
                        ? 'New required deposit in BDT'
                        : 'Initial estimated deposit in BDT'
                    }
                    disabled={busy !== null}
                  />
                </label>
                <label className="inline-field">
                  <span>Reason (optional)</span>
                  <input
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="Why this tenant is trusted"
                    aria-label="Reason"
                    maxLength={500}
                    disabled={busy !== null}
                  />
                </label>
              </div>
              <p className="muted-note">
                Example: month bill BDT 1,200 with BDT 900 held → pays BDT 1,500.
              </p>
              <div className="progress-actions">
                <button
                  type="button"
                  className="button button--accent"
                  onClick={() => {
                    const amountError = depositAmountError(amount, status);
                    if (amountError) {
                      setError(amountError);
                      return;
                    }
                    setConfirmEnable(true);
                  }}
                  disabled={busy !== null || !amount.trim()}
                >
                  {busy === 'enable'
                    ? enabled
                      ? 'Raising…'
                      : 'Enabling…'
                    : enabled
                      ? 'Raise required deposit'
                      : 'Enable'}
                </button>
                {enabled ? (
                  <button
                    type="button"
                    className="button button--danger"
                    onClick={() => setConfirmDisable(true)}
                    disabled={busy !== null}
                  >
                    Disable
                  </button>
                ) : null}
              </div>
              <ConfirmDialog
                open={confirmEnable}
                title={enabled ? 'Raise required deposit?' : 'Enable trusted postpaid?'}
                body={
                  enabled
                    ? `Required deposit becomes ${formatMoney(Number(amount) || 0, status.currency)} (held now: ${formatMoney(status.depositHeld, status.currency)}). Any shortfall is invoiced as deposit due.`
                    : `The tenant pays monthly in arrears against a ${formatMoney(Number(amount) || 0, status.currency)} deposit. The deposit invoice must be paid before postpaid billing starts.`
                }
                confirmLabel={enabled ? 'Raise required deposit' : 'Enable trusted postpaid'}
                busy={busy === 'enable'}
                onConfirm={() => {
                  setConfirmEnable(false);
                  void enable();
                }}
                onClose={() => setConfirmEnable(false)}
              />
              <ConfirmDialog
                open={confirmDisable}
                title="Disable trusted postpaid?"
                body={
                  <p>
                    The tenant returns to normal billing. Deposit held (
                    <strong>
                      {formatMoney(status.depositHeld, status.currency)}
                    </strong>
                    ) stays — refund it manually after dues are clear.
                  </p>
                }
                confirmLabel="Disable"
                danger
                busy={busy === 'disable'}
                onConfirm={() => void disable()}
                onClose={() => setConfirmDisable(false)}
              />
            </>
          ) : (
            <p className="muted-note">
              Read-only for your role — SUPERADMIN or BILLING can change
              this.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
