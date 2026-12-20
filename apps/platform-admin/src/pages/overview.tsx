import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  BadgeCheck,
  Building,
  Hourglass,
  TriangleAlert,
} from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatDate, formatMoney, planLabel } from '../lib/format';
import type { EmailBalanceOverview, SmsBalanceOverview, Tenant } from '../types';
import { EmptyState, ErrorNote, PageHeader, Skeleton, StatusBadge } from '../components/ui';

export function OverviewPage() {
  const { api } = useAuth();
  const [tenants, setTenants] = useState<Tenant[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [emailOverview, setEmailOverview] =
    useState<EmailBalanceOverview | null>(null);
  const [smsOverview, setSmsOverview] =
    useState<SmsBalanceOverview | null>(null);
  // A failed balance fetch must show as an error card, not silently
  // vanish (which read as "nothing to see").
  const [emailError, setEmailError] = useState<string | null>(null);
  const [smsError, setSmsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [reload, setReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // One summary call for tenant counts/recent + the two balance
    // overviews; each settles independently so one failure does not
    // blank the whole dashboard.
    Promise.allSettled([
      api('/tenants/summary').then((response) =>
        readJson<{ total: number; counts: Record<string, number>; recent: Tenant[] }>(response),
      ),
      api('/email-balance/overview').then((response) =>
        readJson<EmailBalanceOverview>(response),
      ),
      api('/sms-balance/overview').then((response) =>
        readJson<SmsBalanceOverview>(response),
      ),
    ]).then(([summaryResult, emailResult, smsResult]) => {
      if (cancelled) return;
      if (summaryResult.status === 'fulfilled') {
        setTenants(summaryResult.value.recent);
        setTotal(summaryResult.value.total);
        setCounts(summaryResult.value.counts);
        setError(null);
      } else {
        setError(errorMessage(summaryResult.reason));
      }
      if (emailResult.status === 'fulfilled') {
        setEmailOverview(emailResult.value);
        setEmailError(null);
      } else {
        setEmailError(errorMessage(emailResult.reason));
      }
      if (smsResult.status === 'fulfilled') {
        setSmsOverview(smsResult.value);
        setSmsError(null);
      } else {
        setSmsError(errorMessage(smsResult.reason));
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [api, reload]);

  const trial = counts.TRIAL ?? 0;
  const active = counts.ACTIVE ?? 0;
  const attention = ['PAST_DUE', 'SUSPENDED', 'PROVISIONING'].reduce(
    (sum, status) => sum + (counts[status] ?? 0),
    0,
  );

  return (
    <>
      <PageHeader
        eyebrow="Platform overview"
        title="Every store, one control plane"
        description="Live tenant state from the platform registry."
      />
      {error ? <ErrorNote message={error} onRetry={() => setReload((n) => n + 1)} /> : null}
      {loading ? (
        <Skeleton />
      ) : (
        <>
          {/* Colored stat cards (Boss 2026-11-18): each card its own
              SUBTLE gradient tint — indigo family only, from the landing
              palette tokens (--em-stat-1..4). No outside colors. */}
          <section className="metric-grid">
            <article className="metric metric--tint-1">
              <span className="metric-icon" aria-hidden="true">
                <Building size={16} strokeWidth={2} />
              </span>
              <span>Total tenants</span>
              <strong>{total}</strong>
              <small>Across all statuses</small>
            </article>
            <article className="metric metric--tint-2">
              <span className="metric-icon" aria-hidden="true">
                <Hourglass size={16} strokeWidth={2} />
              </span>
              <span>On trial</span>
              <strong>{trial}</strong>
              <small>Provisioned and evaluating</small>
            </article>
            <article className="metric metric--tint-3">
              <span className="metric-icon" aria-hidden="true">
                <BadgeCheck size={16} strokeWidth={2} />
              </span>
              <span>Active</span>
              <strong>{active}</strong>
              <small>Paying or converted</small>
            </article>
            <article className="metric metric--tint-4">
              <span className="metric-icon" aria-hidden="true">
                <TriangleAlert size={16} strokeWidth={2} />
              </span>
              <span>Needs attention</span>
              <strong>{attention}</strong>
              <small>Past due, suspended or mid-setup</small>
            </article>
          </section>

          {!emailOverview && emailError ? (
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Email balance</h2>
                </div>
              </div>
              <ErrorNote
                message={`Could not load the email balance overview: ${emailError}`}
              />
            </section>
          ) : null}

          {emailOverview ? (
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Email balance</h2>
                  <p>
                    Shared SMTP usage across tenants. Low means at or below
                    the {emailOverview.threshold}-email warning threshold.
                  </p>
                </div>
              </div>              <div className="metric-grid">
                <article className="metric metric--tint-2">
                  <span>Low-balance tenants</span>
                  <strong>{emailOverview.lowBalanceTenants.length}</strong>
                  <small>At or below the threshold</small>
                </article>
                <article className="metric metric--tint-3">
                  <span>Lots expiring in 7 days</span>
                  <strong>{emailOverview.expiringLots.length}</strong>
                  <small>
                    {emailOverview.expiringLots
                      .reduce((sum, lot) => sum + lot.emailsRemaining, 0)
                      .toLocaleString('en-BD')}{' '}
                    emails
                  </small>
                </article>
                <article className="metric metric--tint-4">
                  <span>Top-ups sold</span>
                  <strong>{emailOverview.topUpVolume.count}</strong>
                  <small>
                    {emailOverview.topUpVolume.emailsGranted.toLocaleString(
                      'en-BD',
                    )}{' '}
                    emails · {formatMoney(emailOverview.topUpVolume.revenueBDT, 'BDT')}
                  </small>
                </article>
              </div>
              {emailOverview.lowBalanceTenants.length > 0 ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Store</th>
                        <th>Status</th>
                        <th>Emails left</th>
                      </tr>
                    </thead>
                    <tbody>
                      {emailOverview.lowBalanceTenants
                        .slice(0, 8)
                        .map((row) => (
                          <tr key={row.tenantId}>
                            <td>
                              <Link
                                to="/tenants/$tenantId"
                                params={{ tenantId: row.tenantId }}
                                className="table-link"
                              >
                                {row.name}
                              </Link>
                              <span className="sub">{row.slug}</span>
                            </td>
                            <td>
                              <StatusBadge status={row.status} />
                            </td>
                            <td>{row.balance.toLocaleString('en-BD')}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted-note">
                  No tenant is at or below the low-balance threshold.
                </p>
              )}
            </section>
          ) : null}

          {!smsOverview && smsError ? (
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>SMS balance</h2>
                </div>
              </div>
              <ErrorNote
                message={`Could not load the SMS balance overview: ${smsError}`}
              />
            </section>
          ) : null}

          {smsOverview ? (
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>SMS balance</h2>
                  <p>
                    Shared SMS usage across tenants, in segments. Low means
                    at or below the {smsOverview.threshold}-SMS warning
                    threshold.
                  </p>
                </div>
              </div>
              <div className="metric-grid">
                <article className="metric metric--tint-2">
                  <span>Low-balance tenants</span>
                  <strong>{smsOverview.lowBalanceTenants.length}</strong>
                  <small>At or below the threshold</small>
                </article>
                <article className="metric metric--tint-3">
                  <span>Lots expiring in 7 days</span>
                  <strong>{smsOverview.expiringLots.length}</strong>
                  <small>
                    {smsOverview.expiringLots
                      .reduce((sum, lot) => sum + lot.smsRemaining, 0)
                      .toLocaleString('en-BD')}{' '}
                    SMS
                  </small>
                </article>
                <article className="metric metric--tint-4">
                  <span>Top-ups sold</span>
                  <strong>{smsOverview.topUpVolume.count}</strong>
                  <small>
                    {smsOverview.topUpVolume.smsGranted.toLocaleString(
                      'en-BD',
                    )}{' '}
                    SMS · {formatMoney(smsOverview.topUpVolume.revenueBDT, 'BDT')}
                  </small>
                </article>
              </div>
              {smsOverview.lowBalanceTenants.length > 0 ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Store</th>
                        <th>Status</th>
                        <th>SMS left</th>
                      </tr>
                    </thead>
                    <tbody>
                      {smsOverview.lowBalanceTenants
                        .slice(0, 8)
                        .map((row) => (
                          <tr key={row.tenantId}>
                            <td>
                              <Link
                                to="/tenants/$tenantId"
                                params={{ tenantId: row.tenantId }}
                                className="table-link"
                              >
                                {row.name}
                              </Link>
                              <span className="sub">{row.slug}</span>
                            </td>
                            <td>
                              <StatusBadge status={row.status} />
                            </td>
                            <td>{row.balance.toLocaleString('en-BD')}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted-note">
                  No tenant is at or below the low-balance threshold.
                </p>
              )}
            </section>
          ) : null}

          <section className="card">
            <div className="card-head">
              <div>
                <h2>Recent tenants</h2>
                <p>Newest workspaces first.</p>
              </div>
              <Link to="/tenants" className="button button--ghost">
                All tenants
              </Link>
            </div>
            {tenants.length === 0 ? (
              <EmptyState icon={Building} title="No tenants yet">
                <Link to="/tenants/new">Create the first tenant</Link> to
                provision a store.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Store</th>
                      <th>Owner</th>
                      <th>Status</th>
                      <th>Plan</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tenants.map((tenant) => (
                      <tr key={tenant.id}>
                        <td>
                          <Link
                            to="/tenants/$tenantId"
                            params={{ tenantId: tenant.id }}
                            className="table-link"
                          >
                            {tenant.name}
                          </Link>
                          <span className="sub">{tenant.slug}</span>
                        </td>
                        <td>{tenant.ownerEmail}</td>
                        <td>
                          <StatusBadge status={tenant.status} />
                        </td>
                        <td>
                          {planLabel(
                            tenant.subscription?.planVersion ??
                              tenant.planVersion ??
                              null,
                          )}
                        </td>
                        <td>{formatDate(tenant.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}
