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
import { RotateCcw, Search } from 'lucide-react';
import { errorMessage, readJson } from '../lib/api';
import { ErrorNote, ReadOnlyNotice, Skeleton } from '../components/ui';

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
        if (!cancelled) setError(errorMessage(err));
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
    if (previous && body.enabled !== null) {
      setState({
        ...previous,
        features: previous.features.map((row) =>
          row.key === body.key
            ? { ...row, enabled: body.enabled, effective: body.enabled }
            : row,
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
      onNotice(
        body.enabled === null
          ? 'Feature override cleared.'
          : body.enabled
            ? 'Feature turned on for this tenant.'
            : 'Feature turned off for this tenant.',
      );
    } catch (err) {
      setState(previous);
      setError(errorMessage(err));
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

  const overrideCount =
    state.overrides.enabled.length + state.overrides.disabled.length;
  const onCount = state.features.filter((row) => row.effective).length;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Features</h2>
          <p>
            Every feature for this tenant, whatever the plan says. Turning a
            feature off hides it in their admin and blocks it on the backend;
            turning it on grants it beyond the plan. Changes reach the tenant
            on its next registry refresh.
          </p>
        </div>
      </div>
      {!canWrite ? (
        <ReadOnlyNotice text="Read-only for your role. Feature toggles need a superadmin or billing role." />
      ) : null}
      {state.paymentPending ? (
        <div className="notice notice--warning" role="status">
          This tenant is payment-pending, so no feature is live yet. Toggles
          are saved and take effect once payment is approved.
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
        <span className="tf-count">
          {onCount} on · {overrideCount} override{overrideCount === 1 ? '' : 's'}
        </span>
      </div>
      {groups.length === 0 ? (
        <p className="muted-note">No features match.</p>
      ) : (
        groups.map(([category, rows]) => (
          <div key={category} className="tf-group">
            <h3 className="tf-group-title">{category}</h3>
            <ul className="tf-list">
              {rows.map((row) => (
                <li key={row.key} className="tf-row">
                  <div className="tf-main">
                    <span className="tf-label">{row.label}</span>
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
                    <span className="tf-key mono">{row.key}</span>
                    {row.description ? (
                      <span className="tf-desc">{row.description}</span>
                    ) : null}
                    {row.dependencies.length > 0 ? (
                      <span className="tf-deps">
                        Needs {row.dependencies.join(', ')}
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
                    aria-label={`${row.label} for this tenant`}
                    className="tf-switch"
                    data-on={row.enabled}
                    disabled={!canWrite || busyKey === row.key}
                    onClick={() =>
                      void put({ key: row.key, enabled: !row.enabled })
                    }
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
    </section>
  );
}
