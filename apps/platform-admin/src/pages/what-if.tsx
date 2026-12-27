import { useEffect, useState } from 'react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatMoney2dp } from '../lib/pricing';
import { Link } from '@tanstack/react-router';
import type { MarginDashboard, Plan, WhatIfResult } from '../types';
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

export interface WhatIfPlanOption {
  planVersionId: string;
  label: string;
  currentBaseFee: number | null;
}

/** Selectable plans come from the plan catalogue (current version of
 *  every active plan), not only from margin tenant rows — deriving
 *  them from tenants left the combobox empty/dead when tenant rows
 *  carried no planVersionId (cycle-16 P0). Tenant-row plans merge in
 *  so a plan with tenants but archived still simulates. */
export function whatIfPlanOptions(
  plans: Plan[],
  dashboard: MarginDashboard | null,
): WhatIfPlanOption[] {
  const byId = new Map<string, WhatIfPlanOption>();
  for (const plan of plans ?? []) {
    if (!plan?.isActive) continue;
    const version =
      plan.currentVersion ??
      [...(plan.versions ?? [])].filter((v) => !v.archivedAt).at(-1);
    if (!version?.id) continue;
    const price = Number(version.price);
    byId.set(version.id, {
      planVersionId: version.id,
      label: `${plan.name} v${version.version}`,
      currentBaseFee: Number.isFinite(price) ? price : null,
    });
  }
  for (const tenant of dashboard?.tenants ?? []) {
    if (tenant.planVersionId && !byId.has(tenant.planVersionId)) {
      byId.set(tenant.planVersionId, {
        planVersionId: tenant.planVersionId,
        label: tenant.planName ?? tenant.tenantName,
        currentBaseFee: null,
      });
    }
  }
  return [...byId.values()];
}

/** Signed delta cell: +৳x / −৳x / ৳0, — when either side is absent. */
export function deltaLabel(before: number | null, after: number | null): string {
  if (before === null || after === null || !Number.isFinite(before) || !Number.isFinite(after)) return '—';
  const delta = Math.round((after - before) * 100) / 100;
  if (delta === 0) return formatMoney2dp(0);
  return `${delta > 0 ? '+' : '−'}${formatMoney2dp(Math.abs(delta))}`;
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
  const [catalogue, setCatalogue] = useState<Plan[]>([]);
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
    Promise.allSettled([
      api('/pricing/margin/dashboard?days=30').then((r) =>
        readJson<MarginDashboard>(r),
      ),
      api('/plans').then((r) => readJson<Plan[]>(r)),
    ])
      .then(([marginResult, plansResult]) => {
        if (cancelled) return;
        const data =
          marginResult.status === 'fulfilled' ? marginResult.value : null;
        const plans =
          plansResult.status === 'fulfilled' && Array.isArray(plansResult.value)
            ? plansResult.value
            : [];
        setDashboard(data);
        setCatalogue(plans);
        if (!data && plans.length === 0) {
          throw marginResult.status === 'rejected'
            ? marginResult.reason
            : new Error('No plans to simulate.');
        }
        setError(null);
        const first = whatIfPlanOptions(plans, data)[0];
        if (first) setPlanVersionId(first.planVersionId);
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

  const plans = whatIfPlanOptions(catalogue, dashboard);
  const selectedPlan = plans.find((p) => p.planVersionId === planVersionId);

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
        description="Simulation only — nothing is saved or published."
      />
      {error ? <ErrorNote message={error} /> : null}
      {loading ? (
        <Skeleton />
      ) : plans.length === 0 ? (
        <p className="muted-note">
          No active plan to simulate yet.{' '}
          <Link className="table-link" to="/plans">Open Plans</Link>
        </p>
      ) : (
        <>
          <form onSubmit={run}>
            <div className="inline-form">
              <label>
                Plan
                <select value={planVersionId} onChange={(event) => { setPlanVersionId(event.target.value); setResult(null); }} required>
                  {plans.map((plan) => (
                    <option key={plan.planVersionId} value={plan.planVersionId}>
                      {plan.label}
                      {plan.currentBaseFee !== null
                        ? ` — ${formatMoney2dp(plan.currentBaseFee)}/mo`
                        : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {`New base fee (BDT${selectedPlan?.currentBaseFee !== null && selectedPlan?.currentBaseFee !== undefined ? `, now ${formatMoney2dp(selectedPlan.currentBaseFee)}` : ''}; empty = unchanged)`}
                <input type="number" min={0} step="0.01" value={baseFee} onChange={(event) => { setBaseFee(event.target.value); setResult(null); }} placeholder={selectedPlan?.currentBaseFee != null ? String(selectedPlan.currentBaseFee) : '—'} />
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
                      <th className="num">Revenue</th>
                      <th className="num">Cost</th>
                      <th className="num">Fleet margin</th>
                      <th className="num">Loss-making</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Before</td>
                      <td className="num">{money(result.before.totalRevenueBdt)}</td>
                      <td className="num">{money(result.before.totalCostBdt)}</td>
                      <td>{result.before.fleetMarginPct === null ? '—' : `${result.before.fleetMarginPct.toFixed(1)}%`}</td>
                      <td>{result.before.lossMakingCount}</td>
                    </tr>
                    <tr>
                      <td>After</td>
                      <td className="num">{money(result.after.totalRevenueBdt)}</td>
                      <td className="num">{money(result.after.totalCostBdt)}</td>
                      <td>{result.after.fleetMarginPct === null ? '—' : `${result.after.fleetMarginPct.toFixed(1)}%`}</td>
                      <td>{result.after.lossMakingCount}</td>
                    </tr>
                    <tr>
                      <td>Delta</td>
                      <td>{deltaLabel(result.before.totalRevenueBdt, result.after.totalRevenueBdt)}</td>
                      <td>{deltaLabel(result.before.totalCostBdt, result.after.totalCostBdt)}</td>
                      <td>
                        {result.before.fleetMarginPct === null || result.after.fleetMarginPct === null
                          ? '—'
                          : `${result.after.fleetMarginPct - result.before.fleetMarginPct >= 0 ? '+' : '−'}${Math.abs(result.after.fleetMarginPct - result.before.fleetMarginPct).toFixed(1)} pts`}
                      </td>
                      <td>{result.after.lossMakingCount - result.before.lossMakingCount >= 0 ? '+' : ''}{result.after.lossMakingCount - result.before.lossMakingCount}</td>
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
                        <td className="num">{money(row.beforeRevenueBdt)} → {money(row.afterRevenueBdt)}</td>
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
              <p className="muted-note">
                Next:{' '}
                <Link className="table-link" to="/pricing/approvals">
                  Publish approvals
                </Link>{' '}
                — a different superadmin approves the publish.
              </p>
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
