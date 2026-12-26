import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { useAuth } from '../auth';
import { CollapsibleCard, EmptyState, ErrorNote, Pager, PageHeader, Skeleton } from '../components/ui';
import { errorMessage, loadErrorMessage, readJson } from '../lib/api';
import {
  auditActionLabel,
  auditActorLabel,
  auditEntityLabel,
  auditPayloadText,
  auditQueryString,
  auditShortId,
  normalizeAuditEntry,
  normalizeAuditPage,
  filterAuditEntries,
} from '../lib/audit';
import { formatDateTime } from '../lib/format';
import type { AuditLogEntry } from '../types';

export function AuditPage() {
  const { api } = useAuth();
  const [entries, setEntries] = useState<AuditLogEntry[]>([]);
  const [meta, setMeta] = useState({ page: 1, limit: 20, total: 0, totalPages: 1 });
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [action, setAction] = useState('');
  const [entity, setEntity] = useState('');
  const [actorId, setActorId] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const exportAbortRef = useRef<AbortController | null>(null);

  // List rows omit before/after; the expanded entry's payload is
  // fetched from the detail endpoint on first expand and cached.
  const [detailById, setDetailById] = useState<Record<string, AuditLogEntry>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);

  function toggleExpanded(entry: AuditLogEntry) {
    if (expandedId === entry.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(entry.id);
    if (detailById[entry.id] || detailLoadingId === entry.id) return;
    setDetailLoadingId(entry.id);
    api(`/audit/${encodeURIComponent(entry.id)}`)
      .then((r) => readJson<unknown>(r))
      .then((payload) =>
        setDetailById((prev) => ({
          ...prev,
          [entry.id]: normalizeAuditEntry(payload),
        })),
      )
      .catch((err) => setError(errorMessage(err)))
      .finally(() =>
        setDetailLoadingId((current) =>
          current === entry.id ? null : current,
        ),
      );
  }


  const [applied, setApplied] = useState({ action: '', entity: '', actorId: '', tenantId: '', from: '', to: '', search: '' });
  const filters = applied;

  const load = useCallback(async () => {
    setBusy('load');
    setError(null);
    try {
      const result = normalizeAuditPage(
        await api(
          `/audit${auditQueryString({ ...filters, page, limit })}`,
        ).then((r) => readJson<unknown>(r)),
      );
      setEntries(result.data);
      setMeta(result.meta);
    } catch (err) {
      setError(loadErrorMessage(err, 'Audit log'));
    } finally {
      setBusy(null);
    }
    // Filters are read from state at call time; the effect below re-runs
    // on refresh/page changes only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, page, limit, refresh, applied]);

  useEffect(() => {
    void load();
  }, [load]);

  function applyFilters(event: React.FormEvent) {
    event.preventDefault();
    setApplied({ action, entity, actorId, tenantId, from, to, search });
    setPage(1);
    setRefresh((n) => n + 1);
  }

  function clearFilters() {
    setAction('');
    setEntity('');
    setActorId('');
    setTenantId('');
    setFrom('');
    setTo('');
    setSearch('');
    setApplied({ action: '', entity: '', actorId: '', tenantId: '', from: '', to: '', search: '' });
    setPage(1);
    setRefresh((n) => n + 1);
  }

  async function download(format: 'csv' | 'json') {
    setBusy(`export-${format}`);
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    exportAbortRef.current = controller;
    try {
      const response = await api(
        `/audit/export${auditQueryString({ ...filters, format })}`,
        { signal: controller.signal },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const message =
          body && typeof body === 'object' && 'message' in body
            ? String((body as { message: unknown }).message)
            : `Export failed (${response.status})`;
        throw new Error(message);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') ?? '';
      const match = /filename="([^"]+)"/.exec(disposition);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = match?.[1] ?? `audit-export.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNotice(`Audit export downloaded (${format.toUpperCase()}).`);
    } catch (err) {
      if (controller.signal.aborted) {
        setNotice('Audit export cancelled.');
      } else {
        setError(errorMessage(err));
      }
    } finally {
      exportAbortRef.current = null;
      setBusy(null);
    }
  }

  return (
    <div>
      <style>{`thead th{position:sticky;top:0;z-index:1;background:var(--surface,#fff)}`}</style>
      <PageHeader
        title="Audit log"
        description="Every audited platform action, newest first. Exports are capped at 5,000 rows."
        actions={
          <>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => void download('csv')}
              disabled={busy?.startsWith('export-')}
            >
              {busy === 'export-csv' ? 'Exporting…' : 'Export CSV'}
            </button>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => void download('json')}
              disabled={busy?.startsWith('export-')}
            >
              {busy === 'export-json' ? 'Exporting…' : 'Export JSON'}
            </button>
            {busy?.startsWith('export-') ? (
              <button
                type="button"
                className="button button--ghost"
                onClick={() => exportAbortRef.current?.abort()}
              >
                Cancel export
              </button>
            ) : null}
          </>
        }
      />

      {notice ? <div className="notice notice--success">{notice}</div> : null}
      {error ? (
        <ErrorNote
          message={error}
          onRetry={() => setRefresh((n) => n + 1)}
        />
      ) : null}

      <CollapsibleCard title="Filters" description="Action, entity, actor, tenant and date range">
        <form className="inline-form" onSubmit={applyFilters}>
          <label>
            Action
            <input
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder="e.g. users.create"
            />
          </label>
          <label>
            Entity
            <input
              value={entity}
              onChange={(e) => setEntity(e.target.value)}
              placeholder="e.g. PlatformUser"
            />
          </label>
          <label>
            Actor ID
            <input
              value={actorId}
              onChange={(e) => setActorId(e.target.value)}
              placeholder="Platform user UUID"
            />
          </label>
          <label>
            Tenant ID
            <input
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              placeholder="Tenant UUID"
            />
          </label>
          <label>
            From
            <input
              type="datetime-local"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label>
            To
            <input
              type="datetime-local"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <label>
            Search
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Action or entity"
            />
          </label>
          <div className="form-actions">
            <button type="submit" className="button button--accent">Apply filters</button>
            <button type="button" className="button button--ghost" onClick={clearFilters}>
              Clear
            </button>
          </div>
        </form>
      </CollapsibleCard>

      <section className="card">
        <h2>Entries</h2>
        {busy === 'load' && entries.length === 0 ? <Skeleton /> : null}
        {filterAuditEntries(entries, applied).length === 0 && busy !== 'load' ? (
          <EmptyState icon={ScrollText} title="No audit entries match these filters"></EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Time</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Entity</th>
                <th>Tenant</th>
              </tr>
            </thead>
            <tbody>
              {filterAuditEntries(entries, applied).map((entry) => (
                <tr
                  key={entry.id}
                  className="clickable-row"
                  onClick={() => toggleExpanded(entry)}
                >
                  <td className="nowrap">{formatDateTime(entry.createdAt)}</td>
                  <td className="nowrap">
                    {auditActorLabel(entry)}
                    {entry.actor?.email && entry.actor.name !== entry.actor.email ? (
                      <span className="sub">{entry.actor.email}</span>
                    ) : null}
                  </td>
                  <td>
                    {auditActionLabel(entry.action)}
                    <span className="sub">
                      <code>{entry.action || '—'}</code>
                    </span>
                  </td>
                  <td>
                    {auditEntityLabel(entry.entity)}
                    {entry.entityId ? (
                      <div>
                        <span className="badge badge--muted" title={entry.entityId}>
                          {auditShortId(entry.entityId)}
                        </span>
                      </div>
                    ) : null}
                  </td>
                  <td>{entry.tenant ? entry.tenant.name : '—'}</td>
                </tr>
              ))}
              </tbody>
            </table>
          </div>
        )}

        {expandedId ? (
          <div className="detail-panel">
            {(() => {
              const listed = entries.find((e) => e.id === expandedId);
              if (!listed) return null;
              const entry = detailById[listed.id] ?? listed;
              return (
                <>
                  <h3>{auditActionLabel(entry.action)}</h3>
                  <dl className="detail-list">
                    <dt>ID</dt>
                    <dd>
                      <span className="badge badge--muted" title={entry.id}>
                        {auditShortId(entry.id)}
                      </span>
                    </dd>
                    <dt>Recorded by</dt>
                    <dd>{auditActorLabel(entry)}</dd>
                    <dt>Action key</dt>
                    <dd>
                      <code>{entry.action || '—'}</code>
                    </dd>
                    <dt>IP</dt>
                    <dd>{entry.ip ?? '—'}</dd>
                    <dt>User agent</dt>
                    <dd>{entry.userAgent ?? '—'}</dd>
                  </dl>
                  <h4>Before</h4>
                  <pre>
                    {detailLoadingId === entry.id && !detailById[entry.id]
                      ? 'Loading…'
                      : auditPayloadText(entry.before)}
                  </pre>
                  <h4>After</h4>
                  <pre>
                    {detailLoadingId === entry.id && !detailById[entry.id]
                      ? 'Loading…'
                      : auditPayloadText(entry.after)}
                  </pre>
                  <button type="button" className="button button--ghost" onClick={() => setExpandedId(null)}>
                    Close details
                  </button>
                </>
              );
            })()}
          </div>
        ) : null}

        <Pager
          page={meta.page}
          totalPages={meta.totalPages}
          total={meta.total}
          limit={limit}
          onPage={(next) => {
            setPage(next);
            setRefresh((n) => n + 1);
          }}
          onLimit={(next) => {
            setLimit(next);
            setPage(1);
            setRefresh((n) => n + 1);
          }}
        />
      </section>
    </div>
  );
}
