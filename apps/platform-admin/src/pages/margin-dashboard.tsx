import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, loadErrorMessage, readJson } from '../lib/api';
import { normalizeMarginDashboard } from '../lib/metrics';
import { humanizeKey } from '../lib/lane-a-guards';
import { PageErrorState } from '../components/lane-a-error';
import { formatMoney2dp } from '../lib/pricing';
import type { MarginDashboard } from '../types';
import { ErrorNote, PageHeader, Skeleton } from '../components/ui';

function money(value: number | null): string {
  return value === null || !Number.isFinite(value)
    ? '—'
    : formatMoney2dp(value);
}

function margin(value: number | null): string {
  // toFixed on a string/null was a crash root; normalisation already
  // coerces, this guard keeps render safe regardless.
  return value === null || !Number.isFinite(value)
    ? '—'
    : `${value.toFixed(1)}%`;
}

/**
 * Margin dashboard (B3, D1/D2/D3).
 *
 * Loss-making tenants and CRITICAL alerts come FIRST; the fleet
 * summary sits below. Daily summary = today's snapshot (window 1 day);
 * weekly detail = 7-day export. Figures are EXAMPLE until the first
 * measured rate card + Boss approval (G5).
 */
export function MarginDashboardPage() {
  const { api } = useAuth();
  const [dashboard, setDashboard] = useState<MarginDashboard | null>(null);
  const [days, setDays] = useState(30);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api(`/pricing/margin/dashboard?days=${days}`)
      .then((r) => readJson<unknown>(r))
      .then((payload) => {
        if (!cancelled) {
          setDashboard(normalizeMarginDashboard(payload));
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(loadErrorMessage(err, 'Margin dashboard'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, days, reload]);

  async function download(format: 'csv' | 'pdf', windowDays: number) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const response = await api(`/pricing/margin/export?format=${format}&days=${windowDays}`);
      if (!response.ok) throw new Error(`Export failed (${response.status})`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `margin-report-EXAMPLE-${windowDays}d.${format}`;
      anchor.click();
      URL.revokeObjectURL(url);
      setNotice(`Example margin report (${windowDays}d, ${format.toUpperCase()}) downloaded.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const summary = dashboard?.summary;
  // Totals are the sum of the tenant rows shown (cycle-16: summary
  // said 0 tenants / 100% above 4 rows). Absent revenue = —, never
  // 100%/0% and never a green no-alerts state.
  const rows = dashboard?.tenants ?? [];
  const sumOrNull = (pick: (r: (typeof rows)[number]) => number | null) => {
    const values = rows.map(pick).filter((v): v is number => v !== null && Number.isFinite(v));
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  };
  const derived = {
    tenantCount: rows.length,
    tenantsWithData: rows.filter((r) => r.revenueBdt !== null || r.costBdt !== null).length,
    lossMakingCount: rows.filter((r) => r.lossMaking).length,
    totalRevenueBdt: sumOrNull((r) => r.revenueBdt),
    totalCostBdt: sumOrNull((r) => r.costBdt),
  };
  const derivedMarginPct =
    derived.totalRevenueBdt !== null && derived.totalRevenueBdt > 0 && derived.totalCostBdt !== null
      ? ((derived.totalRevenueBdt - derived.totalCostBdt) / derived.totalRevenueBdt) * 100
      : null;
  const hasData = derived.tenantsWithData > 0 && (derived.totalRevenueBdt ?? 0) > 0;
  const windowLabel = `Last ${days} ${days === 1 ? 'day' : 'days'}`;

  return (
    <>
      <PageHeader
        eyebrow="Pricing"
        title="Margin dashboard"
        description="Example figures until the first measured rate card."
      />
      <p className="notice notice--warning example-banner" role="note">
        EXAMPLE figures — not measured yet. Do not quote these numbers
        until the first measured rate card + Boss approval.
      </p>
      {error ? (
        <ErrorNote message={error} onRetry={() => setReload((n) => n + 1)} />
      ) : null}
      {error && !dashboard && !loading ? (
        <PageErrorState
          title="Margin dashboard could not be loaded"
          message={error}
          onRetry={() => setReload((n) => n + 1)}
        />
      ) : null}
      {notice ? <p className="notice notice--success">{notice}</p> : null}
      <div className="inline-form">
        <label>
          Window
          <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
            <option value={1}>Daily summary (1 day)</option>
            <option value={7}>Weekly detail (7 days)</option>
            <option value={30}>Monthly (30 days)</option>
          </select>
        </label>
        <span className="button-row">
          <button type="button" className="button button--sm" disabled={busy || !hasData} title={hasData ? undefined : 'No margin data in this window'} onClick={() => download('csv', days)}>
            Export CSV
          </button>
          <button type="button" className="button button--sm" disabled={busy || !hasData} title={hasData ? undefined : 'No margin data in this window'} onClick={() => download('pdf', days)}>
            Export PDF
          </button>
        </span>
      </div>
      {loading ? (
        <Skeleton />
      ) : dashboard ? (
        <>
          {dashboard.alerts.length > 0 ? (
            <>
              <h3 className="subhead">Alerts — critical first</h3>
              {dashboard.alerts.map((alert, index) => (
                <p
                  key={index}
                  className={`notice ${alert.severity === 'CRITICAL' ? 'notice--error' : 'notice--warning'}`}
                >
                  [{humanizeKey(alert.severity, 'Alert')}] {alert.message}
                </p>
              ))}
            </>
          ) : (
            hasData ? (
              <p className="notice notice--success">No margin alerts in this window.</p>
            ) : (
              <p className="muted-note">No margin data in this window yet.</p>
            )
          )}

          <h3 className="subhead">{`Fleet summary · ${windowLabel}`}</h3>
          {summary ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th className="num">Tenants</th>
                    <th className="num">Loss-making</th>
                    <th className="num">Margin breaches</th>
                    <th className="num">Revenue</th>
                    <th className="num">Cost</th>
                    <th className="num">Fleet margin</th>
                    <th className="num">Min margin (P1)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>{derived.tenantCount}</td>
                    <td>{derived.lossMakingCount}</td>
                    <td>{summary.marginBreachCount}</td>
                    <td className="num">{money(derived.totalRevenueBdt)}</td>
                    <td className="num">{money(derived.totalCostBdt)}</td>
                    <td>{margin(derivedMarginPct)}</td>
                    <td>{summary.minimumMarginPct === null ? '—' : `${summary.minimumMarginPct}%`}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          ) : null}
          <p className="muted-note">
            {`Rate card ${summary?.rateCardVersion != null ? `v${summary.rateCardVersion}` : '—'} · commercial config ${summary?.commercialConfigVersion != null ? `v${summary.commercialConfigVersion}` : '—'} · ${derived.tenantsWithData} of ${derived.tenantCount} tenants with margin data.`}
          </p>

          <h3 className="subhead">{`Tenants · ${windowLabel} — loss-making first`}</h3>
          {dashboard.tenants.length === 0 ? (
            <p className="muted-note">No tenants yet.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Tenant</th>
                    <th>Plan</th>
                    <th className="num">Revenue</th>
                    <th className="num">Cost</th>
                    <th className="num">Margin</th>
                    <th>Alerts</th>
                  </tr>
                </thead>
                <tbody>
                  {dashboard.tenants.map((row) => (
                    <tr key={row.tenantId}>
                      <td>
                        <Link className="table-link" to="/pricing/margin/tenants/$tenantId" params={{ tenantId: row.tenantId }}>
                          {row.tenantName}
                        </Link>
                      </td>
                      <td>{row.planName ?? '—'}</td>
                      <td className="num">{money(row.revenueBdt)}</td>
                      <td className="num">{money(row.costBdt)}</td>
                      <td>{margin(row.marginPct)}</td>
                      <td>{row.alerts.length === 0 ? '—' : row.alerts.map((a) => humanizeKey(a.kind, 'Alert')).join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {dashboard.notes.map((note, index) => (
            <p key={index} className="muted-note">
              {note}
            </p>
          ))}
        </>
      ) : null}
    </>
  );
}
