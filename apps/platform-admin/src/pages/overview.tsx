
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
import { EmptyState, ErrorNote, InfoTip, KpiSkeleton, PageHeader, StatusBadge, useCachedData } from '../components/ui';

/** Share of the real tenant total — the only honest bar here: the
 *  summary carries counts, no time series, so no delta/sparkline is
 *  invented. Returns null when there is no denominator. */
export function shareOfTotal(part: number, total: number): number | null {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
}

function ShareBar({ part, total }: { part: number; total: number }) {
  const share = shareOfTotal(part, total);
  if (share === null) return null;
  return (
    <span className="metric-share">
      <span className="metric-share-track" aria-hidden="true">
        <span className="metric-share-fill" style={{ width: `${share}%` }} />
      </span>
      <span className="metric-share-label">{`${share}% of all tenants`}</span>
    </span>
  );
}

interface OverviewBundle {
  tenants: Tenant[];
  total: number;
  counts: Record<string, number>;
  emailOverview: EmailBalanceOverview | null;
  smsOverview: SmsBalanceOverview | null;
  emailError: string | null;
  smsError: string | null;
}

export function OverviewPage() {
  const { api } = useAuth();
  // Cached paint: repeat visits paint the last bundle instantly and
  // refetch behind it — KpiSkeleton only on the very first visit.
  // Each source still settles independently so one failure does not
  // blank the whole dashboard; a summary failure throws (and keeps
  // the stale paint when there is one).
  const { data, loading, error, reload } = useCachedData<OverviewBundle>(
    'overview-bundle',
    async () => {
      const [summaryResult, emailResult, smsResult] = await Promise.allSettled([
        api('/tenants/summary').then((response) =>
          readJson<{ total: number; counts: Record<string, number>; recent: Tenant[] }>(response),
        ),
        api('/email-balance/overview').then((response) =>
          readJson<EmailBalanceOverview>(response),
        ),
        api('/sms-balance/overview').then((response) =>
          readJson<SmsBalanceOverview>(response),
        ),
      ]);
      if (summaryResult.status === 'rejected') {
        throw new Error(errorMessage(summaryResult.reason));
      }
      return {
        tenants: summaryResult.value.recent,
        total: summaryResult.value.total,
        counts: summaryResult.value.counts,
        emailOverview:
          emailResult.status === 'fulfilled' ? emailResult.value : null,
        smsOverview: smsResult.status === 'fulfilled' ? smsResult.value : null,
        emailError:
          emailResult.status === 'rejected'
            ? errorMessage(emailResult.reason)
            : null,
        smsError:
          smsResult.status === 'rejected'
            ? errorMessage(smsResult.reason)
            : null,
      };
    },
  );
  const tenants = data?.tenants ?? [];
  const total = data?.total ?? 0;
  const counts = data?.counts ?? {};
  const emailOverview = data?.emailOverview ?? null;
  const smsOverview = data?.smsOverview ?? null;
  const emailError = data?.emailError ?? null;
  const smsError = data?.smsError ?? null;

  const trial = counts.TRIAL ?? 0;
  const active = counts.ACTIVE ?? 0;
  const attention = ['PAST_DUE', 'SUSPENDED', 'PROVISIONING'].reduce(
    (sum, status) => sum + (counts[status] ?? 0),
    0,
  );

  return (
    <>
      <PageHeader
        title="Every store, one control plane"
        description="Live tenant state from the platform registry."
      />
      {error ? <ErrorNote message={error} onRetry={reload} /> : null}
      {loading && !data ? (
        <KpiSkeleton />
      ) : (
        <>
          {/* Colored stat cards (Boss 2026-11-18): each card its own
              SUBTLE gradient tint — indigo family only, from the landing
              palette tokens (--em-stat-1..4). No outside colors. */}
          <section className="metric-grid">
            <a className="metric metric--tint-1" href="/tenants" style={{ borderRadius: 4 }} >
              <span className="metric-icon" aria-hidden="true">
                <Building size={16} strokeWidth={2} />
              </span>
              <span>Total tenants</span>
              <strong>{total}</strong>
              
            </a>
            <a className="metric metric--tint-2" href="/tenants?status=TRIAL" style={{ borderRadius: 4 }} >
              <span className="metric-icon" aria-hidden="true">
                <Hourglass size={16} strokeWidth={2} />
              </span>
              <span>On trial</span>
              <strong>{trial}</strong>
              
              <ShareBar part={trial} total={total} />
            </a>
            <a className="metric metric--tint-3" href="/tenants?status=ACTIVE" style={{ borderRadius: 4 }} >
              <span className="metric-icon" aria-hidden="true">
                <BadgeCheck size={16} strokeWidth={2} />
              </span>
              <span>Active</span>
              <strong>{active}</strong>
              
              <ShareBar part={active} total={total} />
            </a>
            <a className="metric metric--tint-4" href="/tenants?status=PAST_DUE" style={{ borderRadius: 4 }} >
              <span className="metric-icon" aria-hidden="true">
                <TriangleAlert size={16} strokeWidth={2} />
              </span>
              <span>Needs attention</span>
              <strong>{attention}</strong>
              
              <ShareBar part={attention} total={total} />
            </a>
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
                  <h2>
                    Email balance
                    <InfoTip
                      text={`Shared SMTP usage across tenants. Low means at or below the ${emailOverview.threshold}-email warning threshold.`}
                    />
                  </h2>
                </div>
              </div>              <div className="metric-grid">
                <article className="metric metric--tint-2">
                  <span>Low-balance tenants</span>
                  <strong>{emailOverview.lowBalanceTenants.length}</strong>
                  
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
                  <h2>
                    SMS balance
                    <InfoTip
                      text={`Shared SMS usage across tenants, in segments. Low means at or below the ${smsOverview.threshold}-SMS warning threshold.`}
                    />
                  </h2>
                </div>
              </div>
              <div className="metric-grid">
                <article className="metric metric--tint-2">
                  <span>Low-balance tenants</span>
                  <strong>{smsOverview.lowBalanceTenants.length}</strong>
                  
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
                <h2>
                  Recent tenants
                  <InfoTip text="Newest workspaces first." />
                </h2>
              </div>
              <Link to="/tenants" className="button button--ghost">
                All tenants
              </Link>
            </div>
            {tenants.length === 0 ? (
              <EmptyState icon={Building} title="No tenants yet">
                <Link to="/tenants/new" className="button button--accent">Create tenant</Link>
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
