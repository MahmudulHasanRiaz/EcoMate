/**
 * TenantDetailFeaturesSection — per-tenant feature toggles for the
 * tenant-detail "Features" tab (Boss 2026-12-25: every feature/micro
 * toggleable per tenant; off = hidden in the tenant admin + backend
 * 403, never shown locked).
 *
 * Backend contract:
 *  - GET /tenants/:id/features -> { tenantId, slug, planName,
 *      paymentPending, overrides: {enabled, disabled},
 *      features: [{ key, label, description, category, kind,
 *        dependencies, source, override, baseEnabled, enabled,
 *        effective }] }
 *  - PUT /tenants/:id/features { key, enabled } (enabled: null
 *      clears the override) -> same state payload. WRITE_ROLES.
 * Toggling is optimistic and reverts on error; the server response
 * then replaces local state (it may auto-enable prerequisites).
 */
import { useEffect, useMemo, useState } from 'react';
import { Check, RotateCcw, Search } from 'lucide-react';
import { plainActionError, readJson } from '../lib/api';
import { featureInfoText, humanFeatureName } from '../lib/features';
import { ConfirmDialog, ErrorNote, InfoTip, ReadOnlyNotice, Skeleton } from '../components/ui';

type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface TenantFeatureRow {
  key: string;
  label: string;
  description: string | null;
  category: string;
  kind: string;
  dependencies: string[];
  source: 'plan' | 'addon' | 'unlock' | 'system' | 'override' | 'none';
  override: 'enabled' | 'disabled' | null;
  baseEnabled: boolean;
  enabled: boolean;
  effective: boolean;
}

interface TenantFeaturesState {
  tenantId: string;
  slug: string;
  planName: string | null;
  paymentPending: boolean;
  overrides: { enabled: string[]; disabled: string[] };
  features: TenantFeatureRow[];
}

const SOURCE_LABEL: Record<TenantFeatureRow['source'], string> = {
  plan: 'Plan',
  addon: 'Add-on',
  unlock: 'Unlocked',
  system: 'System',
  override: 'Override',
  none: 'Not included',
};

const SOURCE_TONE: Record<TenantFeatureRow['source'], string> = {
  plan: 'info',
  addon: 'accent',
  unlock: 'accent',
  system: 'muted',
  override: 'warning',
  none: 'muted',
};

export function TenantDetailFeaturesSection({
  tenantId,
  canWrite,
  api,
  onNotice,
}: {
  tenantId: string;
  canWrite: boolean;
  api: ApiFetch;
  onNotice: (notice: string | null) => void;
}) {
  const [state, setState] = useState<TenantFeaturesState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [onlyOverrides, setOnlyOverrides] = useState(false);
  // Per-toggle save feedback: the page-level notice sits far above
  // a ~100-row list, so the row itself confirms the save.
  const [savedKey, setSavedKey] = useState<string | null>(null);
  // Turning a feature OFF hides it in the tenant admin and blocks
  // the backend — confirm first (2026-12-27 P0). Turning on and
  // resetting an override stay one-click: instantly reversible.
  const [confirmOff, setConfirmOff] = useState<TenantFeatureRow | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api(`/tenants/${tenantId}/features`)
      .then((r) => readJson<TenantFeaturesState>(r))
      .then((data) => {
        if (!cancelled) {
          setState(data);
          setError(null);
        }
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
  }, [api, tenantId]);

  async function put(body: { key: string; enabled: boolean | null }) {
    const previous = state;
    // Optimistic: flip the row now, revert on error. The server
    // response (which may auto-enable prerequisites) wins after.
    const enabled = body.enabled;
    if (previous && enabled !== null) {
      setState({
        ...previous,
        features: previous.features.map((row) =>
          row.key === body.key ? { ...row, enabled, effective: enabled } : row,
        ),
      });
    }
    setBusyKey(body.key);
    setError(null);
    try {
      const response = await api(`/tenants/${tenantId}/features`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      const data = await readJson<TenantFeaturesState>(response);
      setState(data);
      setSavedKey(body.key);
      window.setTimeout(
        () => setSavedKey((current) => (current === body.key ? null : current)),
        4000,
      );
      onNotice(
        body.enabled === null
          ? 'Feature override cleared.'
          : body.enabled
            ? 'Feature turned on for this tenant.'
            : 'Feature turned off for this tenant.',
      );
    } catch (err) {
      setState(previous);
      setError(plainActionError(err));
    } finally {
      setBusyKey(null);
    }
  }

  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    const rows = (state?.features ?? []).filter((row) => {
      if (onlyOverrides && !row.override) return false;
      if (!query) return true;
      return `${row.key} ${row.label} ${row.category} ${row.description ?? ''}`
        .toLowerCase()
        .includes(query);
    });
    const byCategory = new Map<string, TenantFeatureRow[]>();
    for (const row of rows) {
      const list = byCategory.get(row.category) ?? [];
      list.push(row);
      byCategory.set(row.category, list);
    }
    return [...byCategory.entries()];
  }, [state, search, onlyOverrides]);

  if (loading && !state) return <Skeleton />;
  if (!state) {
    return error ? <ErrorNote message={error} /> : <Skeleton />;
  }

  const groupCounts = new Map<string, { on: number; total: number }>();
  for (const row of state.features) {
    const entry = groupCounts.get(row.category) ?? { on: 0, total: 0 };
    entry.total += 1;
    if (row.effective) entry.on += 1;
    groupCounts.set(row.category, entry);
  }
  const visibleCount = groups.reduce((sum, [, rows]) => sum + rows.length, 0);
  const onCount = state.features.filter((row) => row.effective).length;
  const offCount = state.features.length - onCount;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>
            Features
            <InfoTip text="Every feature for this tenant, whatever the plan says. Turning a feature off hides it in their admin and blocks it on the backend; turning it on grants it beyond the plan. Changes reach the tenant on its next registry refresh." />
          </h2>
        </div>
      </div>
      <div className="td-kpis" aria-label="Features">
        <div className="td-kpi td-kpi--1" data-tone="success">
          <span className="td-kpi-label">Features on</span>
          <strong>{onCount}</strong>
          <small>{`${state.features.length} total`}</small>
        </div>
        <div className="td-kpi td-kpi--2">
          <span className="td-kpi-label">Features off</span>
          <strong>{offCount}</strong>
          <small>{state.planName ?? '—'}</small>
        </div>
        <div className="td-kpi td-kpi--3" data-tone={state.overrides.enabled.length > 0 ? 'warning' : undefined}>
          <span className="td-kpi-label">Override on</span>
          <strong>{state.overrides.enabled.length}</strong>
          <small>granted beyond the plan</small>
        </div>
        <div className="td-kpi td-kpi--4" data-tone={state.overrides.disabled.length > 0 ? 'danger' : undefined}>
          <span className="td-kpi-label">Override off</span>
          <strong>{state.overrides.disabled.length}</strong>
          <small>hidden from this tenant</small>
        </div>
      </div>
      {!canWrite ? (
        <ReadOnlyNotice text="Read-only for your role. Feature toggles need a superadmin or billing role." />
      ) : null}
      {state.paymentPending ? (
        <div className="notice notice--warning" role="status">
          {'This tenant is payment-pending, so no feature is live yet. Toggles are saved and take effect once payment is approved.'}
        </div>
      ) : null}
      {error ? <ErrorNote message={error} /> : null}
      <div className="tf-toolbar">
        <label className="tf-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search features"
            aria-label="Search features"
          />
        </label>
        <label className="tf-filter">
          <input
            type="checkbox"
            checked={onlyOverrides}
            onChange={(event) => setOnlyOverrides(event.target.checked)}
          />
          Only overrides
        </label>
      </div>
      <nav
        aria-label="Feature groups"
        style={{
          position: 'sticky',
          top: 118,
          zIndex: 5,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 6,
          padding: '8px 0',
          background: 'var(--em-surface)',
        }}
      >
        {[...groupCounts.entries()].map(([category, counts]) => (
          <button
            key={category}
            type="button"
            className="button button--ghost button--sm"
            onClick={() =>
              document
                .getElementById(`tf-group-${category}`)
                ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
          >
            {`${category} · ${counts.on}/${counts.total} on`}
          </button>
        ))}
      </nav>
      {search.trim() || onlyOverrides ? (
        <p className="muted-note" role="status">
          {`${visibleCount} feature${visibleCount === 1 ? '' : 's'} match.`}{' '}
          <button
            type="button"
            className="button button--ghost button--sm"
            onClick={() => {
              setSearch('');
              setOnlyOverrides(false);
            }}
          >
            Clear search
          </button>
        </p>
      ) : null}
      {groups.length === 0 ? (
        <p className="muted-note">No features match this search.</p>
      ) : (
        groups.map(([category, rows]) => (
          <div
            key={category}
            className="tf-group"
            id={`tf-group-${category}`}
            style={{ scrollMarginTop: 170 }}
          >
            <h3 className="tf-group-title">
              {category}{' '}
              <span className="badge badge--neutral">
                {`${rows.filter((row) => row.effective).length}/${rows.length} on`}
              </span>
            </h3>
            <ul className="tf-list">
              {rows.map((row) => (
                <li key={row.key} className="tf-row">
                  <div className="tf-main">
                    <span className="tf-label">{humanFeatureName(row.label)}</span>
                    <span className={`badge badge--${SOURCE_TONE[row.source]}`}>
                      {SOURCE_LABEL[row.source]}
                    </span>
                    {row.override ? (
                      <span className="badge badge--warning">
                        {row.override === 'enabled'
                          ? 'Override on'
                          : 'Override off'}
                      </span>
                    ) : null}
                    {featureInfoText(row) ? (
                      <InfoTip text={featureInfoText(row) as string} />
                    ) : null}
                    {busyKey === row.key ? (
                      <span className="badge badge--neutral" role="status">
                        Saving…
                      </span>
                    ) : savedKey === row.key ? (
                      <span className="badge badge--success" role="status">
                        <Check size={12} aria-hidden="true" /> Saved
                      </span>
                    ) : null}
                  </div>
                  {row.override && canWrite ? (
                    <button
                      type="button"
                      className="button button--sm"
                      disabled={busyKey === row.key}
                      onClick={() => void put({ key: row.key, enabled: null })}
                      title="Clear override and follow the plan"
                    >
                      <RotateCcw size={13} aria-hidden="true" /> Reset
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={row.enabled}
                    aria-label={`${humanFeatureName(row.label)} for this tenant`}
                    className="tf-switch"
                    data-on={row.enabled}
                    disabled={!canWrite || busyKey === row.key}
                    onClick={() => {
                      if (row.enabled) setConfirmOff(row);
                      else void put({ key: row.key, enabled: true });
                    }}
                  >
                    <span className="tf-switch-thumb" aria-hidden="true" />
                    <span className="tf-switch-text">
                      {row.enabled ? 'On' : 'Off'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {confirmOff ? (
        <ConfirmDialog
          open
          title={`Turn off ${humanFeatureName(confirmOff.label)}?`}
          body="It disappears from the tenant admin and the backend blocks it, from the next registry refresh. Turning it back on here restores it."
          confirmLabel="Turn off feature"
          danger
          busy={busyKey === confirmOff.key}
          onConfirm={() => {
            const row = confirmOff;
            setConfirmOff(null);
            void put({ key: row.key, enabled: false });
          }}
          onClose={() => setConfirmOff(null)}
        />
      ) : null}
    </section>
  );
}
