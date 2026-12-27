import { useEffect, useState } from 'react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatMoney2dp } from '../lib/pricing';
import type { MarginDashboard, WhatIfResult } from '../types';
import { ErrorNote, PageHeader, Skeleton } from '../components/ui';

/** Simulate needs a plan and at least one valid change; empty fields
 *  mean "unchanged", so all-empty is not a simulation. */
export function isWhatIfValid(input: {
  planVersionId: string;
  baseFee: string;
  rate: string;
  unitCost: string;
}): boolean {
  if (input.planVersionId.trim() === '') return false;
  const fields = [input.baseFee, input.rate, input.unitCost];
  if (fields.every((value) => value.trim() === '')) return false;
  return fields.every((value) => {
    if (value.trim() === '') return true;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0;
  });
}

function money(value: number | null): string {
  return value === null ? '—' : formatMoney2dp(value);
}

/**
 * What-if simulation (B6): fleet margin impact BEFORE publish.
 * Nothing here writes anything — the operator drafts a change, sees
 * the impact, and only then asks a second superadmin to approve the
 * publish (see Publish approvals). Figures are EXAMPLE (G5).
 */
export function WhatIfPage() {
  const { api } = useAuth();
  const [dashboard, setDashboard] = useState<MarginDashboard | null>(null);
  const [result, setResult] = useState<WhatIfResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  const [planVersionId, setPlanVersionId] = useState('');
  const [baseFee, setBaseFee] = useState('');
  const [rate, setRate] = useState('');
  const [unitCost, setUnitCost] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api('/pricing/margin/dashboard?days=30')
      .then((r) => readJson<MarginDashboard>(r))
      .then((data) => {
        if (cancelled) return;
        setDashboard(data);
        setError(null);
        const first = data.tenants.find((t) => t.planVersionId);
        if (first?.planVersionId) setPlanVersionId(first.planVersionId);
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
  }, [api]);

  const plans = (dashboard?.tenants ?? []).filter(
    (t, index, all) =>
      t.planVersionId && all.findIndex((x) => x.planVersionId === t.planVersionId) === index,
  );

  async function run(event: React.FormEvent) {
    event.preventDefault();
    // Enter-key submit bypasses the disabled button: re-check bounds
    // (negative/NaN/all-empty) and double-submit here too.
    if (busy || !isWhatIfValid({ planVersionId, baseFee, rate, unitCost })) return;
    setBusy(true);
    setError(null);
    try {
      const change: Record<string, unknown> = { planVersionId };
      if (baseFee !== '') change.baseFeeBdt = Number(baseFee);
      if (rate !== '') change.ratePerUnitBdt = Number(rate);
      const body: Record<string, unknown> = { planChanges: [change] };
      if (unitCost !== '') body.unitCostOverrides = { orders_per_month: Number(unitCost) };
      const data = await api('/pricing/margin/what-if?days=30', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => readJson<WhatIfResult>(r));
      setResult(data);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Pricing"
        title="What-if simulation"
        description="Fleet margin impact before publish. Simulation only — nothing is saved or published here."
      />
      {error ? <ErrorNote message={error} /> : null}
      {loading ? (
        <Skeleton />
      ) : plans.length === 0 ? (
        <p className="muted-note">No tenant plan to simulate yet.</p>
      ) : (
        <>
          <form onSubmit={run}>
            <div className="inline-form">
              <label>
                Plan
                <select value={planVersionId} onChange={(event) => { setPlanVersionId(event.target.value); setResult(null); }} required>
                  {plans.map((plan) => (
                    <option key={plan.planVersionId!} value={plan.planVersionId!}>
                      {plan.planName ?? plan.planVersionId} ({plan.tenantName})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                New base fee (BDT, empty = unchanged)
                <input type="number" min={0} step="0.01" value={baseFee} onChange={(event) => { setBaseFee(event.target.value); setResult(null); }} placeholder="—" />
              </label>
              <label>
                New per-order rate (BDT, empty = unchanged)
                <input type="number" min={0} step="0.01" value={rate} onChange={(event) => { setRate(event.target.value); setResult(null); }} placeholder="—" />
              </label>
              <label>
                New orders unit cost (BDT, empty = unchanged)
                <input type="number" min={0} step="0.000001" value={unitCost} onChange={(event) => { setUnitCost(event.target.value); setResult(null); }} placeholder="—" />
              </label>
            </div>
            <div className="button-row">
              <button
                type="submit"
                className="button button--primary button--sm"
                disabled={
                  busy ||
                  !isWhatIfValid({ planVersionId, baseFee, rate, unitCost })
                }
                title={
                  isWhatIfValid({ planVersionId, baseFee, rate, unitCost })
                    ? undefined
                    : 'Enter at least one change to simulate.'
                }
              >
                Simulate
              </button>
              {!isWhatIfValid({ planVersionId, baseFee, rate, unitCost }) ? (
                <span className="muted-note">
                  Enter at least one change to simulate.
                </span>
              ) : null}
            </div>
          </form>

          {result ? (
            <>
              <h3 className="subhead">Fleet impact</h3>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th />
                      <th>Revenue</th>
                      <th>Cost</th>
                      <th>Fleet margin</th>
                      <th>Loss-making</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Before</td>
                      <td>{money(result.before.totalRevenueBdt)}</td>
                      <td>{money(result.before.totalCostBdt)}</td>
                      <td>{result.before.fleetMarginPct === null ? '—' : `${result.before.fleetMarginPct.toFixed(1)}%`}</td>
                      <td>{result.before.lossMakingCount}</td>
                    </tr>
                    <tr>
                      <td>After</td>
                      <td>{money(result.after.totalRevenueBdt)}</td>
                      <td>{money(result.after.totalCostBdt)}</td>
                      <td>{result.after.fleetMarginPct === null ? '—' : `${result.after.fleetMarginPct.toFixed(1)}%`}</td>
                      <td>{result.after.lossMakingCount}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              {result.belowFloorPlans.length > 0 ? (
                <p className="notice notice--error">
                  Below floor: {result.belowFloorPlans.map((p) => `${p.planName ?? p.planVersionId} (rate ${formatMoney2dp(p.rateBdt, 'BDT')} vs floor ${formatMoney2dp(p.floorBdt, 'BDT')})`).join(', ')}.
                  Do not publish this change as-is.
                </p>
              ) : (
                <p className="notice notice--success">No plan falls below its floor under this simulation.</p>
              )}
              <h3 className="subhead">Per-tenant impact — loss-makers first</h3>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Tenant</th>
                      <th>Plan</th>
                      <th>Revenue before → after</th>
                      <th>Margin before → after</th>
                      <th>Below floor</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.tenants.map((row) => (
                      <tr key={row.tenantId}>
                        <td>{row.tenantName}</td>
                        <td>{row.planName ?? '—'}</td>
                        <td>{money(row.beforeRevenueBdt)} → {money(row.afterRevenueBdt)}</td>
                        <td>
                          {row.beforeMarginPct === null ? '—' : `${row.beforeMarginPct.toFixed(1)}%`} →{' '}
                          {row.afterMarginPct === null ? '—' : `${row.afterMarginPct.toFixed(1)}%`}
                        </td>
                        <td>{row.belowFloor ? 'Yes' : 'No'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {result.notes.map((note, index) => (
                <p key={index} className="muted-note">
                  {note}
                </p>
              ))}
            </>
          ) : null}
        </>
      )}
    </>
  );
}
