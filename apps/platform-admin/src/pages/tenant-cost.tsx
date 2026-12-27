import { useEffect, useState } from 'react';
import { useParams } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatMoney2dp } from '../lib/pricing';
import { METER_LABELS } from '../lib/pricing-console';
import type { TenantCostView } from '../types';
import { ErrorNote, PageHeader, Skeleton } from '../components/ui';

function money(value: number | null): string {
  return value === null ? '—' : formatMoney2dp(value);
}

/**
 * Per-tenant cost view (B4) — FULL detail: per-meter cost, trend and
 * the price-paid comparison (base fee + metered bill vs cost).
 * Figures are EXAMPLE until the first measured rate card + Boss
 * approval (G5).
 */
export function TenantCostPage() {
  const { tenantId } = useParams({ from: '/pricing/margin/tenants/$tenantId' });
  const { api } = useAuth();
  const [view, setView] = useState<TenantCostView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api(`/pricing/margin/tenants/${tenantId}?days=30`)
      .then((r) => readJson<TenantCostView>(r))
      .then((result) => {
        if (!cancelled) {
          setView(result);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId]);

  return (
    <>
      <PageHeader
        eyebrow="Pricing · Margin"
        title={view ? view.tenant.name : 'Tenant cost'}
        description={
          view
            ? `${view.tenant.slug} · ${view.planName ?? 'no plan'} · last ${view.windowDays} days`
            : 'Per-meter cost, trend and price paid.'
        }
      />
      {error ? <ErrorNote message={error} /> : null}
      {loading ? (
        <Skeleton />
      ) : view ? (
        <>
          {view.alerts.map((alert, index) => (
            <p
              key={index}
              className={`notice ${alert.severity === 'CRITICAL' ? 'notice--error' : 'notice--warning'}`}
            >
              [{alert.severity}] {alert.message}
            </p>
          ))}

          <h3 className="subhead">Price paid vs cost</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="num">Base fee</th>
                  <th className="num">Metered bill</th>
                  <th className="num">Total paid</th>
                  <th className="num">Total cost</th>
                  <th className="num">Margin</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="num">{money(view.pricePaid.baseFeeBdt)}</td>
                  <td className="num">{money(view.pricePaid.meteredBillBdt)}</td>
                  <td className="num">{money(view.pricePaid.totalRevenueBdt)}</td>
                  <td className="num">{money(view.pricePaid.totalCostBdt)}</td>
                  <td>
                    {view.pricePaid.marginPct === null ? '—' : `${view.pricePaid.marginPct.toFixed(1)}%`}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <h3 className="subhead">Cost per meter</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Meter</th>
                  <th className="num">Used</th>
                  <th className="num">Unit cost</th>
                  <th className="num">Cost</th>
                  <th>Priced</th>
                </tr>
              </thead>
              <tbody>
                {view.meters.map((meter) => (
                  <tr key={meter.meterKey}>
                    <td>{METER_LABELS[meter.meterKey] ?? meter.meterKey}</td>
                    <td>{meter.used === null ? '—' : meter.used.toLocaleString('en-BD')}</td>
                    <td>{meter.unitCostBdt === null ? '—' : formatMoney2dp(meter.unitCostBdt)}</td>
                    <td className="num">{money(meter.costBdt)}</td>
                    <td>{meter.priced ? 'Yes' : 'No rate-card entry'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="subhead">Trend — orders &amp; cost per day</h3>
          {view.trend.length === 0 ? (
            <p className="muted-note">No usage in this window.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Orders</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {view.trend.map((day) => (
                    <tr key={day.date}>
                      <td>{day.date}</td>
                      <td>{day.orders === null ? '—' : day.orders.toLocaleString('en-BD')}</td>
                      <td className="num">{money(day.costBdt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {view.notes.map((note, index) => (
            <p key={index} className="muted-note">
              {note}
            </p>
          ))}
        </>
      ) : null}
    </>
  );
}
