import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Building } from 'lucide-react';
import { Link } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatDate, formatStatus, planLabel } from '../lib/format';
import type { Page, Plan, Tenant } from '../types';
import { ConfirmDialog, EmptyState, ErrorNote, Pager, PageHeader, Skeleton, StatusBadge } from '../components/ui';
import {
  bulkStatusTargets,
  derivedTenantState,
  planNameByVersionId,
  tenantStatusAction,
  type TenantStatusAction,
  sortTenants,
  tenantPlanName,
  type SortDirection,
  type TenantSortKey,
} from './tenant-logic';

const STATUSES = [
  '',
  'TRIAL',
  'ACTIVE',
  'PAST_DUE',
  'SUSPENDED',
  'PROVISIONING',
  'DELETED',
];

const SORT_KEYS: TenantSortKey[] = [
  'name',
  'owner',
  'status',
  'plan',
  'trialEndsAt',
  'createdAt',
];

interface ListState {
  page: number;
  limit: number;
  status: string;
  search: string;
  sort: TenantSortKey;
  dir: SortDirection;
}

/**
 * Search/filter/sort live in the URL query (audit: they reset after
 * New tenant). The router file is another lane's and declares no
 * search schema for /tenants, so this page reads/writes
 * location.search directly with replaceState — back from
 * /tenants/new lands on the same filtered list.
 */
function stateFromUrl(): ListState {
  const params = new URLSearchParams(window.location.search);
  const sort = params.get('sort') as TenantSortKey | null;
  const page = Number(params.get('page'));
  const limit = Number(params.get('limit'));
  return {
    page: Number.isInteger(page) && page > 0 ? page : 1,
    limit: [10, 20, 50].includes(limit) ? limit : 20,
    status: STATUSES.includes(params.get('status') ?? '')
      ? (params.get('status') ?? '')
      : '',
    search: params.get('search') ?? '',
    sort: sort && SORT_KEYS.includes(sort) ? sort : 'createdAt',
    dir: params.get('dir') === 'asc' ? 'asc' : 'desc',
  };
}

function writeUrl(state: ListState) {
  const params = new URLSearchParams();
  if (state.search) params.set('search', state.search);
  if (state.status) params.set('status', state.status);
  if (state.page > 1) params.set('page', String(state.page));
  if (state.limit !== 20) params.set('limit', String(state.limit));
  if (state.sort !== 'createdAt' || state.dir !== 'desc') {
    params.set('sort', state.sort);
    params.set('dir', state.dir);
  }
  const query = params.toString();
  const next = `${window.location.pathname}${query ? `?${query}` : ''}`;
  if (next !== `${window.location.pathname}${window.location.search}`) {
    window.history.replaceState(window.history.state, '', next);
  }
}

export function TenantsPage() {
  const { api } = useAuth();
  const [data, setData] = useState<Page<Tenant> | null>(null);
  const [initial] = useState<ListState>(stateFromUrl);
  const [page, setPage] = useState(initial.page);
  const [limit, setLimit] = useState(initial.limit);
  const [status, setStatus] = useState(initial.status);
  const [search, setSearch] = useState(initial.search);
  const [draft, setDraft] = useState(initial.search);
  const [sort, setSort] = useState<TenantSortKey>(initial.sort);
  const [dir, setDir] = useState<SortDirection>(initial.dir);
  const [planNames, setPlanNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<{ action: TenantStatusAction; targets: Tenant[] } | null>(null);
  const [acting, setActing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const firstWrite = useRef(true);

  // Persist every list-state change into the URL (replace, so the
  // back button still leaves the list in one step).
  useEffect(() => {
    if (firstWrite.current) {
      firstWrite.current = false;
      return;
    }
    writeUrl({ page, limit, status, search, sort, dir });
  }, [page, limit, status, search, sort, dir]);

  // Back/forward into a URL with different filters re-syncs the list.
  useEffect(() => {
    const onPop = () => {
      const next = stateFromUrl();
      setPage(next.page);
      setLimit(next.limit);
      setStatus(next.status);
      setSearch(next.search);
      setDraft(next.search);
      setSort(next.sort);
      setDir(next.dir);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Plan names join from the catalogue by version id — the list
  // payload's own join drops after filtering ("Trial plan" → "v1").
  useEffect(() => {
    let cancelled = false;
    api('/plans')
      .then((response) => readJson<Plan[]>(response))
      .then((plans) => {
        if (!cancelled) setPlanNames(planNameByVersionId(plans));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (status) params.set('status', status);
    if (search) params.set('search', search);
    api(`/tenants?${params.toString()}`)
      .then((response) => readJson<Page<Tenant>>(response))
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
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
  }, [api, page, limit, status, search, reload]);

  const rows = useMemo(
    () => (data ? sortTenants(data.data, sort, dir, planNames) : []),
    [data, sort, dir, planNames],
  );

  // Row/bulk suspend-reactivate in place (was: open detail → find
  // action → confirm, per tenant). Confirm + pending-disable guard
  // double-submit; partial bulk failures are reported, not hidden.
  async function runStatusAction() {
    if (!confirm || acting) return;
    setActing(true);
    const next = confirm.action === 'suspend' ? 'SUSPENDED' : 'ACTIVE';
    const results = await Promise.allSettled(
      confirm.targets.map((t) =>
        api(`/tenants/${t.id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: next, reason: 'Changed from the SaaS console' }),
        }).then((r) => readJson<unknown>(r)),
      ),
    );
    const failed = results.filter((r) => r.status === 'rejected').length;
    const done = results.length - failed;
    setActing(false);
    setConfirm(null);
    setSelected([]);
    setReload((v) => v + 1);
    if (done) setNotice(`${confirm.action === 'suspend' ? 'Suspended' : 'Reactivated'} ${done} tenant${done === 1 ? '' : 's'}.`);
    if (failed) setError(`${failed} tenant${failed === 1 ? '' : 's'} could not be updated.`);
  }

  function toggleSort(key: TenantSortKey) {
    if (key === sort) {
      setDir(dir === 'asc' ? 'desc' : 'asc');
    } else {
      setSort(key);
      setDir(key === 'name' || key === 'owner' || key === 'plan' ? 'asc' : 'desc');
    }
  }

  function sortHeader(key: TenantSortKey, label: string) {
    const active = sort === key;
    return (
      <th
        key={key}
        aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
      >
        <button
          type="button"
          className="button button--ghost button--sm"
          onClick={() => toggleSort(key)}
          aria-label={`Sort by ${label}${active ? `, currently ${dir === 'asc' ? 'ascending' : 'descending'}` : ''}`}
          style={{ padding: '2px 4px', fontWeight: active ? 700 : undefined }}
        >
          {label}
          {active ? (
            dir === 'asc' ? (
              <ArrowUp size={13} aria-hidden="true" />
            ) : (
              <ArrowDown size={13} aria-hidden="true" />
            )
          ) : null}
        </button>
      </th>
    );
  }

  return (
    <>
      <PageHeader
        eyebrow="Tenants"
        title="Workspaces"
        description="Every provisioned store and its current lifecycle state."
        actions={
          <Link to="/tenants/new" className="button button--primary">
            New tenant
          </Link>
        }
      />

      <div className="toolbar">
        <form
          className="toolbar-search"
          onSubmit={(event) => {
            event.preventDefault();
            setPage(1);
            setSearch(draft.trim());
          }}
        >
          <input
            value={draft}
            onChange={(event) => {
              const next = event.target.value;
              setDraft(next);
              // Clearing the box clears the filter (F12).
              if (next.trim() === '' && search !== '') {
                setSearch('');
                setPage(1);
              }
            }}
            placeholder="Search name, slug or owner email"
            aria-label="Search tenants"
          />
          <button type="submit" className="button">
            Search
          </button>
        </form>
        {search ? (
          <span className="filter-chip">
            Search: {search}
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setSearch('');
                setDraft('');
                setPage(1);
              }}
            >
              ×
            </button>
          </span>
        ) : null}
        <label className="toolbar-filter">
          <span>Status</span>
          <select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            {STATUSES.map((value) => (
              <option key={value || 'all'} value={value}>
                {value ? formatStatus(value) : 'All statuses'}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error ? <ErrorNote message={error} /> : null}
      {notice ? <p className="notice notice--success" role="status">{notice}</p> : null}
      {selected.length > 0 ? (
        <div className="toolbar" role="region" aria-label="Bulk actions">
          <span>{selected.length} selected</span>
          <button type="button" className="button button--sm" disabled={acting}
            onClick={() => { const t = bulkStatusTargets(rows, selected, 'suspend'); if (t.length) setConfirm({ action: 'suspend', targets: t }); }}>
            Suspend
          </button>
          <button type="button" className="button button--sm" disabled={acting}
            onClick={() => { const t = bulkStatusTargets(rows, selected, 'reactivate'); if (t.length) setConfirm({ action: 'reactivate', targets: t }); }}>
            Reactivate
          </button>
          <button type="button" className="button button--ghost button--sm" onClick={() => setSelected([])}>Clear</button>
        </div>
      ) : null}
      {loading && !data ? <Skeleton /> : null}

      {data ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{data.meta.total} tenant{data.meta.total === 1 ? '' : 's'}</h2>
              {data.meta.totalPages > 1 ? (
                <p>
                  Page {data.meta.page} of {data.meta.totalPages}
                </p>
              ) : null}
            </div>
          </div>
          {data.data.length === 0 ? (
            search || status ? (
              <EmptyState icon={Building} title="No tenants match this filter">
                Try a different search or status.
              </EmptyState>
            ) : (
              <EmptyState icon={Building} title="No tenants yet">
                <Link to="/tenants/new">Create the first tenant</Link> to
                provision a store.
              </EmptyState>
            )
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" aria-label="Select all tenants on this page"
                        checked={rows.length > 0 && selected.length === rows.length}
                        onChange={() => setSelected(selected.length === rows.length ? [] : rows.map((t) => t.id))} />
                    </th>
                    {sortHeader('name', 'Store')}
                    {sortHeader('owner', 'Owner')}
                    {sortHeader('status', 'Status')}
                    {sortHeader('plan', 'Plan')}
                    {sortHeader('trialEndsAt', 'Trial ends')}
                    {sortHeader('createdAt', 'Created')}
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((tenant) => {
                    const derived = derivedTenantState(tenant);
                    const planName = tenantPlanName(tenant, planNames);
                    const version =
                      tenant.subscription?.planVersion ??
                      tenant.planVersion ??
                      null;
                    return (
                      <tr key={tenant.id}>
                        <td>
                          <input type="checkbox" aria-label={`Select tenant ${tenant.name}`}
                            checked={selected.includes(tenant.id)}
                            onChange={() => setSelected((prev) => prev.includes(tenant.id) ? prev.filter((i) => i !== tenant.id) : [...prev, tenant.id])} />
                        </td>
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
                          {derived.kind === 'trial-expired' ||
                          derived.kind === 'period-ended' ? (
                            <span className="badge badge--danger">
                              {derived.label}
                            </span>
                          ) : null}
                        </td>
                        <td>
                          {planName ? `${planName} · ` : ''}
                          {planLabel(version)}
                        </td>
                        <td>{formatDate(tenant.trialEndsAt)}</td>
                        <td>{formatDate(tenant.createdAt)}</td>
                        <td>
                          <span className="button-row">
                            <button type="button" className="button button--ghost button--sm"
                              aria-label={`Copy slug for ${tenant.name}`}
                              onClick={() => { void navigator.clipboard?.writeText(tenant.slug); setNotice(`Copied ${tenant.slug}`); }}>
                              Copy slug
                            </button>
                            {tenantStatusAction(tenant.status) ? (
                              <button type="button" disabled={acting}
                                className={`button button--sm ${tenantStatusAction(tenant.status) === 'suspend' ? 'button--danger' : ''}`}
                                aria-label={`${tenantStatusAction(tenant.status) === 'suspend' ? 'Suspend' : 'Reactivate'} ${tenant.name}`}
                                onClick={() => setConfirm({ action: tenantStatusAction(tenant.status)!, targets: [tenant] })}>
                                {tenantStatusAction(tenant.status) === 'suspend' ? 'Suspend' : 'Reactivate'}
                              </button>
                            ) : null}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {data.meta.totalPages > 1 ? (
            <Pager
              page={data.meta.page}
              totalPages={data.meta.totalPages}
              total={data.meta.total}
              limit={limit}
              onPage={setPage}
              onLimit={(next) => {
                setLimit(next);
                setPage(1);
              }}
            />
          ) : null}
        </section>
      ) : null}
      <ConfirmDialog
        open={!!confirm}
        title={confirm?.action === 'suspend' ? 'Suspend tenant?' : 'Reactivate tenant?'}
        body={confirm ? `${confirm.action === 'suspend' ? 'Suspend' : 'Reactivate'} ${confirm.targets.map((t) => t.name).join(', ')}?${confirm.action === 'suspend' ? ' The store goes offline immediately.' : ''}` : ''}
        confirmLabel={confirm?.action === 'suspend' ? 'Suspend' : 'Reactivate'}
        danger={confirm?.action === 'suspend'}
        busy={acting}
        onConfirm={runStatusAction}
        onClose={() => setConfirm(null)}
      />
    </>
  );
}
