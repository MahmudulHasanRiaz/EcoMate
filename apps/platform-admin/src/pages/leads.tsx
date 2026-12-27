import { useEffect, useState } from 'react';
import { UserPlus } from 'lucide-react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { Avatar } from '../components/avatar';
import {
  adDispatchStatusLabel,
  adDispatchTone,
  adPlatformLabel,
} from '../lib/ad-dispatch';
import { ApiError, errorMessage, loadErrorMessage, readJson } from '../lib/api';
import { PageErrorState } from '../components/lane-a-error';
import { formatDate, formatDateTime } from '../lib/format';
import {
  isLeadClaimActive,
  isLeadOverdue,
  leadContactLabel,
  LEAD_STATUSES,
  LEAD_TRIAGE_STATUSES,
  leadStatusLabel,
  leadsQueryString,
  normalizeAdDispatches,
  normalizeLead,
  normalizeLeadAssignees,
  normalizeLeadClaimState,
  normalizeLeadsPage,
} from '../lib/leads';
import type {
  AdDispatch,
  Lead,
  LeadAssignee,
  LeadClaimState,
  LeadStatus,
  Page,
} from '../types';
import {
  EmptyState,
  ErrorNote,
  Modal,
  Pager,
  PageHeader,
  Skeleton,
  StatusBadge,
  SearchableSelect,
} from '../components/ui';

/** Format an ISO date for a datetime-local input (local time). */
function toLocalInputValue(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** Holder chip (D5): avatar initials + name + working badge. */
function LeadClaimChip({ lead, myId }: { lead: Lead; myId: string }) {
  if (!isLeadClaimActive(lead) || !lead.claimedBy) return null;
  const mine = lead.claimedById === myId;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        marginTop: 2,
      }}
    >
      {/* Shared Avatar: custom photo -> Gravatar -> initials. The claim
          holder payload carries id + name only (D5, no email), so this
          renders initials until/unless an email is ever included. */}
      <Avatar name={lead.claimedBy.name} />
      <span>{mine ? 'You' : lead.claimedBy.name}</span>
      <span className="badge badge--warning">Working on it</span>
    </span>
  );
}

export function LeadsPage() {
  const { api, session } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState<Page<Lead> | null>(null);
  const [status, setStatus] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [view, setView] = useState<'list' | 'kanban'>('list');
  const [kanban, setKanban] = useState<Record<
    string,
    Page<Lead> | null
  > | null>(null);
  const [kanbanLoading, setKanbanLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Lead | null>(null);
  const [nextStatus, setNextStatus] = useState<LeadStatus | ''>('');
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  // Ad dispatch sync status for the open lead (CMS batch 2, item 21).
  const [dispatches, setDispatches] = useState<AdDispatch[] | null>(null);
  const [dispatchesLoading, setDispatchesLoading] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  // Follow-up drawer state (Batch 2, item 12): the assignee roster is
  // loaded once, when the first lead is opened; the three drafts are
  // re-synced from the selected lead on every open.
  const [assignees, setAssignees] = useState<LeadAssignee[] | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [draftAssignee, setDraftAssignee] = useState('');
  const [draftFollowUp, setDraftFollowUp] = useState('');
  const [draftNotes, setDraftNotes] = useState('');
  const [savingFollowUp, setSavingFollowUp] = useState(false);
  // Claim lock (D5): opening a lead is work-mode entry — the console
  // claims it, heartbeats every 30s, releases on close. A lead held
  // by another operator opens read-only with a Notify button; losing
  // the claim mid-edit (force-open / expiry) flips to read-only with
  // a banner instead of silently overwriting.
  const [claim, setClaim] = useState<LeadClaimState | null>(null);
  const [claimLost, setClaimLost] = useState(false);
  const [notifySent, setNotifySent] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);

  // Export is SUPERADMIN/BILLING-only on the API (bulk PII, same rule
  // as the audit export); convert is SUPERADMIN/BILLING/SUPPORT.
  // Hide the buttons for roles that would 403 instead of showing them.
  const role = session?.user.role ?? '';
  const canExport = role === 'SUPERADMIN' || role === 'BILLING';
  const canConvert =
    role === 'SUPERADMIN' || role === 'BILLING' || role === 'SUPPORT';
  const myId = session?.user.id ?? '';
  const claimReadOnly = claim !== null && !claim.isHolder;

  const load = () => {
    setLoading(true);
    api(
      `/leads${leadsQueryString({ status, search, page, limit, overdue: overdueOnly || undefined })}`,
    )
      .then((response) => readJson<unknown>(response))
      .then((payload) => setData(normalizeLeadsPage(payload)))
      .catch((err) => setError(loadErrorMessage(err, 'Leads')))
      .finally(() => setLoading(false));
  };

  // Kanban (Batch 2, item 13): one list call per status column, on the
  // existing list API — each call's meta.total is the column count.
  // The search + overdue filters apply to the board too; the status
  // dropdown does not (the board IS the status view).
  const loadMoreKanban = (columnStatus: LeadStatus) => {
    const column = kanban?.[columnStatus];
    if (!column || column.data.length >= column.meta.total) return;
    const nextPage = Math.floor(column.data.length / 100) + 1;
    api(
      `/leads${leadsQueryString({ status: columnStatus, search, page: nextPage, limit: 100, overdue: overdueOnly || undefined })}`,
    )
      .then((response) => readJson<unknown>(response))
      .then((payload) => normalizeLeadsPage(payload))
      .then((result) =>
        setKanban((current) =>
          current
            ? {
                ...current,
                [columnStatus]: {
                  ...result,
                  data: [...(current[columnStatus]?.data ?? []), ...result.data],
                },
              }
            : current,
        ),
      )
      .catch((err) => setError(errorMessage(err)));
  };

  const loadKanban = () => {
    setKanbanLoading(true);
    Promise.all(
      LEAD_STATUSES.map((columnStatus) =>
        api(
          `/leads${leadsQueryString({ status: columnStatus, search, limit: 100, overdue: overdueOnly || undefined })}`,
        )
          .then((response) => readJson<unknown>(response))
          .then(
            (payload) =>
              [columnStatus, normalizeLeadsPage(payload)] as [
                LeadStatus,
                Page<Lead>,
              ],
          ),
      ),
    )
      .then((entries) => setKanban(Object.fromEntries(entries)))
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setKanbanLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, status, search, overdueOnly, page, limit]);

  // Live search (cycle-12: was button-only, unlike Media/Usage).
  // Debounced like Media; clearing the box clears at once via the
  // same timer path (250ms), Enter still submits immediately.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch((current) =>
        current === searchInput.trim() ? current : searchInput.trim(),
      );
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (view === 'kanban') loadKanban();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, view, search, overdueOnly]);

  // Keep the status picker in sync with the open lead. NEW is not a
  // triage target, so a new lead starts on the first triage status.
  useEffect(() => {
    if (!selected) {
      setNextStatus('');
      return;
    }
    setNextStatus(
      (LEAD_TRIAGE_STATUSES as string[]).includes(selected.status)
        ? selected.status
        : LEAD_TRIAGE_STATUSES[0],
    );
    // Follow-up drafts re-sync from the open lead (Batch 2, item 12).
    setDraftAssignee(selected.assignedToId ?? '');
    setDraftFollowUp(toLocalInputValue(selected.followUpAt));
    setDraftNotes(selected.internalNotes ?? '');
  }, [selected]);

  // Load the assignee roster once, when the first lead is opened.
  useEffect(() => {
    if (!selected || assignees !== null) return;
    api('/leads/assignees')
      .then((response) => readJson<unknown>(response))
      .then((payload) => setAssignees(normalizeLeadAssignees(payload)))
      .catch((err) => setRosterError(errorMessage(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, selected]);

  // Ad dispatch status for the open lead (CMS batch 2, item 21).
  // Reloads whenever the selected lead changes — including after a
  // status update, which may have enqueued a validated-mode dispatch.
  useEffect(() => {
    if (!selected) {
      setDispatches(null);
      setDispatchError(null);
      return;
    }
    setDispatchesLoading(true);
    setDispatchError(null);
    api(`/ad-dispatch/leads/${selected.id}`)
      .then((response) => readJson<unknown>(response))
      .then((payload) => setDispatches(normalizeAdDispatches(payload)))
      .catch((err) => {
        // A dispatch-list failure must not break the lead drawer —
        // the error shows inline in the ad section instead.
        setDispatches([]);
        setDispatchError(errorMessage(err));
      })
      .finally(() => setDispatchesLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  /** Claim state carried by a 409 LEAD_CLAIMED body, if present. */
  function claimFromConflict(err: unknown): LeadClaimState | null {
    if (!(err instanceof ApiError) || err.status !== 409) return null;
    const body = err.body as
      | { code?: string; claim?: Partial<LeadClaimState> | null }
      | undefined;
    if (body?.code !== 'LEAD_CLAIMED' || !body.claim) return null;
    return {
      claimedById: body.claim.claimedById ?? null,
      holderName: body.claim.holderName ?? null,
      claimedAt: body.claim.claimedAt ?? null,
      claimExpiresAt: body.claim.claimExpiresAt ?? null,
      isHolder: false,
      pendingRequests: [],
    };
  }

  /** Work-mode entry: open the lead and claim it (D5). */
  function openLead(lead: Lead) {
    setSelected(lead);
    setClaim(null);
    setClaimLost(false);
    setNotifySent(false);
    if (!canConvert) return;
    api(`/leads/${lead.id}/claim`, { method: 'POST' })
      .then((response) => readJson<unknown>(response))
      .then((payload) => setClaim(normalizeLeadClaimState(payload)))
      .catch((err) => {
        const conflict = claimFromConflict(err);
        if (conflict) {
          setClaim(conflict);
          load();
          if (view === 'kanban') loadKanban();
        } else {
          setError(errorMessage(err));
        }
      });
  }

  /** Close = release the claim (best effort; expiry is the backstop). */
  function closeLead() {
    if (selected && claim?.isHolder) {
      void api(`/leads/${selected.id}/claim/release`, {
        method: 'POST',
      }).catch(() => undefined);
    }
    setSelected(null);
    setClaim(null);
    setClaimLost(false);
    setNotifySent(false);
    load();
    if (view === 'kanban') loadKanban();
  }

  // Heartbeat every 30s while holding the open lead (90s window).
  // A 409 means the claim is gone (force-opened or expired and
  // retaken): flip to read-only with the claim-lost banner.
  useEffect(() => {
    if (!selected || !claim?.isHolder) return;
    const leadId = selected.id;
    const timer = window.setInterval(() => {
      api(`/leads/${leadId}/claim/heartbeat`, { method: 'POST' })
        .then((response) => readJson<unknown>(response))
        .then((payload) => setClaim(normalizeLeadClaimState(payload)))
        .catch((err) => {
          const conflict = claimFromConflict(err);
          if (conflict) {
            setClaim(conflict);
            setClaimLost(true);
          }
        });
    }, 30_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, selected?.id, claim?.isHolder]);

  /** Notify: ask the holder for this lead (in-console, D5). */
  async function notifyHolder() {
    if (!selected) return;
    setClaimBusy(true);
    try {
      await api(`/leads/${selected.id}/claim-request`, {
        method: 'POST',
      }).then((response) => readJson(response));
      setNotifySent(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setClaimBusy(false);
    }
  }

  /** SUPERADMIN force-open: take the claim, audited server-side. */
  async function forceOpen() {
    if (!selected) return;
    setClaimBusy(true);
    setError(null);
    try {
      const payload = await api(`/leads/${selected.id}/claim/force-open`, {
        method: 'POST',
      }).then((response) => readJson<unknown>(response));
      setClaim(normalizeLeadClaimState(payload));
      setClaimLost(false);
      setNotifySent(false);
      setNotice(`You took over the lead from ${selected.name}.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setClaimBusy(false);
    }
  }

  /** Holder hands the lead over voluntarily (from a Notify request). */
  async function releaseForRequester() {
    if (!selected) return;
    setClaimBusy(true);
    try {
      await api(`/leads/${selected.id}/claim/release`, {
        method: 'POST',
      }).then((response) => readJson(response));
      setClaim(null);
      setNotice('Lead released — the requesting operator can claim it now.');
      closeLead();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setClaimBusy(false);
    }
  }

  async function retryDispatch(dispatch: AdDispatch) {
    if (!selected) return;
    setRetryingId(dispatch.id);
    setError(null);
    try {
      await api(`/ad-dispatch/${dispatch.id}/retry`, {
        method: 'POST',
      }).then((r) => readJson(r));
      setNotice(
        `${adPlatformLabel(dispatch.platform)} dispatch requeued — it will send on the next run.`,
      );
      const payload = await api(`/ad-dispatch/leads/${selected.id}`).then(
        (r) => readJson<unknown>(r),
      );
      setDispatches(normalizeAdDispatches(payload));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRetryingId(null);
    }
  }

  async function setLeadStatus(lead: Lead, next: LeadStatus) {
    setBusy(true);
    setError(null);
    try {
      const response = await api(`/leads/${lead.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      });
      const updated = normalizeLead(await readJson<unknown>(response));
      setNotice(
        `Lead from ${lead.name} marked ${leadStatusLabel(next).toLowerCase()}.`,
      );
      // Refresh the open modal only when it shows this lead — a kanban
      // move must NOT pop the modal open (the board is the context).
      if (selected?.id === lead.id) setSelected(updated);
      load();
      if (view === 'kanban') loadKanban();
    } catch (err) {
      const conflict = claimFromConflict(err);
      if (conflict && selected?.id === lead.id) {
        setClaim(conflict);
        setClaimLost(true);
      }
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // Save the follow-up drawer (Batch 2, item 12): only the fields that
  // changed are sent, each to its own endpoint; the modal then
  // refreshes from a fresh detail read so assignee name + dates match
  // the server. An empty follow-up date clears the follow-up.
  async function saveFollowUp(lead: Lead) {
    setSavingFollowUp(true);
    setError(null);
    try {
      const nextAssignee = draftAssignee || null;
      if (nextAssignee !== (lead.assignedToId ?? null)) {
        await api(`/leads/${lead.id}/assign`, {
          method: 'PATCH',
          body: JSON.stringify({ assignedToId: nextAssignee }),
        }).then((response) => readJson<unknown>(response));
      }
      const nextFollowUp = draftFollowUp
        ? new Date(draftFollowUp).toISOString()
        : null;
      // Compare at minute precision: the datetime-local input drops
      // seconds, so an ISO comparison would report a change on every
      // open for a date stored with non-zero seconds.
      if (draftFollowUp !== toLocalInputValue(lead.followUpAt)) {
        await api(`/leads/${lead.id}/follow-up`, {
          method: 'PATCH',
          body: JSON.stringify({ followUpAt: nextFollowUp }),
        }).then((response) => readJson<unknown>(response));
      }
      const nextNotes = draftNotes.trim() ? draftNotes.trim() : null;
      if (nextNotes !== (lead.internalNotes ?? null)) {
        await api(`/leads/${lead.id}/notes`, {
          method: 'PATCH',
          body: JSON.stringify({ internalNotes: nextNotes }),
        }).then((response) => readJson<unknown>(response));
      }
      const refreshed = normalizeLead(
        await api(`/leads/${lead.id}`).then((response) =>
          readJson<unknown>(response),
        ),
      );
      setSelected(refreshed);
      setNotice(`Follow-up details saved for ${lead.name}.`);
      load();
      if (view === 'kanban') loadKanban();
    } catch (err) {
      const conflict = claimFromConflict(err);
      if (conflict) {
        setClaim(conflict);
        setClaimLost(true);
      }
      setError(errorMessage(err));
    } finally {
      setSavingFollowUp(false);
    }
  }

  async function exportLeads() {
    setExporting(true);
    setError(null);
    setNotice(null);
    try {
      const response = await api(
        `/leads/export${leadsQueryString({ status, search, overdue: overdueOnly || undefined })}`,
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
      link.download = match?.[1] ?? 'leads-export.csv';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setNotice('Leads export downloaded (CSV).');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Sales"
        title="Leads"
        description="Contact requests from the landing lead form. Open a lead to read the full message, move it through the pipeline, or convert it into a tenant."
      />
      {error ? (
        <ErrorNote
          message={error}
          onRetry={() => {
            load();
            if (view === 'kanban') loadKanban();
          }}
        />
      ) : null}
      {error && !data && !kanban && !loading && !kanbanLoading ? (
        <PageErrorState
          title="Leads could not be loaded"
          message={error}
          onRetry={() => {
            load();
            if (view === 'kanban') loadKanban();
          }}
        />
      ) : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}

      {/* One aligned filter row on the Tenants pattern: search form +
          active-search chip + styled status filter + Export (LE1 — the
          old toolbar scattered a bare native select, a nested inline
          form and the export button across two uneven rows). */}
      {(() => {
        const trulyEmpty =
          !search && !status && !overdueOnly &&
          (view === 'kanban'
            ? kanban !== null &&
              Object.values(kanban).every((c) => (c?.meta.total ?? 0) === 0)
            : data !== null && data.meta.total === 0);
        return trulyEmpty ? null : (
      <div className="toolbar">
        <form
          className="toolbar-search"
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(searchInput.trim());
            setPage(1);
          }}
        >
          <input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Name, contact, or message…"
            aria-label="Search leads"
            autoComplete="off"
          />
        </form>
        {search ? (
          <span className="filter-chip">
            Search: {search}
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setSearchInput('');
                setSearch('');
                setPage(1);
              }}
            >
              ×
            </button>
          </span>
        ) : null}
        {overdueOnly ? (
          <span className="filter-chip filter-chip--active">
            Overdue only
            <button
              type="button"
              aria-label="Clear overdue filter"
              onClick={() => {
                setOverdueOnly(false);
                setPage(1);
              }}
            >
              ×
            </button>
          </span>
        ) : null}
        {view === 'list' ? (
          <label className="toolbar-filter">
            <span>Status</span>
            <select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setPage(1);
              }}
              aria-label="Lead status filter"
            >
              <option value="">All statuses</option>
              {LEAD_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {leadStatusLabel(value)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="button"
          className={
            overdueOnly ? 'button button--accent' : 'button'
          }
          aria-pressed={overdueOnly}
          onClick={() => {
            setOverdueOnly((current) => !current);
            setPage(1);
          }}
        >
          Overdue only
        </button>
        <div
          className="segmented"
          role="group"
          aria-label="Leads view"
        >
          <button
            type="button"
            className={
              view === 'list' ? 'button button--accent' : 'button'
            }
            aria-pressed={view === 'list'}
            onClick={() => setView('list')}
          >
            List
          </button>
          <button
            type="button"
            className={
              view === 'kanban' ? 'button button--accent' : 'button'
            }
            aria-pressed={view === 'kanban'}
            onClick={() => setView('kanban')}
          >
            Kanban
          </button>
        </div>
        {canExport &&
        (view === 'kanban'
          ? Object.values(kanban ?? {}).some(
              (column) => (column?.meta.total ?? 0) > 0,
            )
          : (data?.meta.total ?? 0) > 0) ? (
          <button
            type="button"
            className="button"
            disabled={exporting}
            onClick={() => void exportLeads()}
          >
            {exporting ? 'Exporting…' : 'Export CSV'}
          </button>
        ) : null}
      </div>
        );
      })()}

      {view === 'list' ? (
        <>
          {loading && !data ? <Skeleton /> : null}
          {data ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>
                {`${data.meta.total} lead${data.meta.total === 1 ? '' : 's'}`}
              </h2>
              {data.meta.total > 0 ? (
                <p>
                  Page {data.meta.page} of {Math.max(1, data.meta.totalPages)}
                </p>
              ) : null}
            </div>
          </div>
          {data.data.length === 0 ? (
            <EmptyState
              icon={UserPlus}
              title={
                search || status || overdueOnly
                  ? 'No leads match this search'
                  : 'No leads yet'
              }
            >
              {search || status || overdueOnly ? (
                <>
                  <p>Try a different search or filter.</p>
                  <button
                    type="button"
                    className="button button--sm"
                    onClick={() => {
                      setSearchInput('');
                      setSearch('');
                      setStatus('');
                      setOverdueOnly(false);
                      setPage(1);
                    }}
                  >
                    Clear search & filters
                  </button>
                </>
              ) : (
                'Leads arrive from the landing lead form.'
              )}
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Name</th>
                    <th>Contact</th>
                    <th className="num">Monthly orders</th>
                    <th>Assigned to</th>
                    <th>Follow-up</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.map((lead) => (
                    <tr key={lead.id}>
                      <td>{formatDate(lead.createdAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="table-link"
                          onClick={() => openLead(lead)}
                        >
                          {lead.name}
                        </button>
                        <LeadClaimChip lead={lead} myId={myId} />
                      </td>
                      <td>
                        {lead.contact}
                        <span className="sub">
                          {leadContactLabel(lead.contactType)}
                        </span>
                      </td>
                      <td>{lead.monthlyOrders || '—'}</td>
                      <td>{lead.assignedTo?.name || '—'}</td>
                      <td>
                        {lead.followUpAt ? (
                          <>
                            {formatDate(lead.followUpAt)}
                            {isLeadOverdue(lead) ? (
                              <span className="badge badge--danger">
                                Overdue
                              </span>
                            ) : null}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <StatusBadge status={lead.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.meta.total > 0 ? (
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
        </>
      ) : (
        <>
          {kanbanLoading && !kanban ? <Skeleton /> : null}
          {kanban &&
          Object.values(kanban).every((c) => (c?.meta.total ?? 0) === 0) &&
          !search &&
          !overdueOnly ? (
            <EmptyState icon={UserPlus} title="No leads yet">
              Leads arrive from the landing lead form.
            </EmptyState>
          ) : kanban ? (
            <div className="kanban-scroll">
            <div className="kanban">
              {LEAD_STATUSES.map((columnStatus) => {
                const column = kanban[columnStatus];
                const rows = column?.data ?? [];
                const total = column?.meta.total ?? 0;
                return (
                  <section
                    key={columnStatus}
                    className="kanban-column"
                    aria-label={`${leadStatusLabel(columnStatus)} column`}
                  >
                    <div className="kanban-column-head">
                      <h2>{leadStatusLabel(columnStatus)}</h2>
                      <span className="kanban-count">{total}</span>
                    </div>
                    {rows.length === 0 ? (
                      <p className="muted-note">No leads</p>
                    ) : (
                      <ul className="kanban-cards">
                        {rows.map((lead) => (
                          <li key={lead.id} className="kanban-card">
                            <button
                              type="button"
                              className="table-link kanban-card-name"
                              onClick={() => openLead(lead)}
                            >
                              {lead.name}
                            </button>
                            <LeadClaimChip lead={lead} myId={myId} />
                            <span className="sub">{lead.contact}</span>
                            {lead.assignedTo ? (
                              <span className="sub">
                                Assigned: {lead.assignedTo.name}
                              </span>
                            ) : null}
                            {lead.followUpAt ? (
                              <span className="sub">
                                Follow-up {formatDate(lead.followUpAt)}
                                {isLeadOverdue(lead) ? (
                                  <span className="badge badge--danger">
                                    Overdue
                                  </span>
                                ) : null}
                              </span>
                            ) : null}
                            {canConvert ? (
                              <label className="kanban-move">
                                <span className="sr-only">
                                  Move {lead.name} to
                                </span>
                                <select
                                  value=""
                                  aria-label={`Move ${lead.name} to another status`}
                                  disabled={
                                    busy ||
                                    (isLeadClaimActive(lead) &&
                                      lead.claimedById !== myId)
                                  }
                                  onChange={(event) => {
                                    const next = event.target
                                      .value as LeadStatus;
                                    if (next) void setLeadStatus(lead, next);
                                  }}
                                >
                                  <option value="">Move to…</option>
                                  {LEAD_TRIAGE_STATUSES.filter(
                                    (value) => value !== lead.status,
                                  ).map((value) => (
                                    <option key={value} value={value}>
                                      {leadStatusLabel(value)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    )}
                    {column && column.meta.total > rows.length ? (
                      <button
                        type="button"
                        className="button button--ghost button--sm kanban-more"
                        onClick={() => loadMoreKanban(columnStatus)}
                      >
                        Load more ({rows.length} of {column.meta.total})
                      </button>
                    ) : null}
                  </section>
                );
              })}
            </div>
            </div>
          ) : null}
        </>
      )}

      <Modal
        open={selected !== null}
        title={selected ? `Lead — ${selected.name}` : 'Lead'}
        wide
        onClose={closeLead}
      >
        {selected ? (
          <>
            {claimReadOnly ? (
              <div className="notice notice--warning" role="alert">
                {claimLost
                  ? `Your claim was taken over by ${claim?.holderName ?? 'another operator'}. This lead is now read-only — unsaved edits were not saved.`
                  : `${claim?.holderName ?? 'Another operator'} is working on this lead. You can read it, but not edit it.`}
                <span
                  style={{
                    display: 'inline-flex',
                    gap: 8,
                    marginLeft: 12,
                    verticalAlign: 'middle',
                  }}
                >
                  <button
                    type="button"
                    className="button"
                    disabled={claimBusy || notifySent}
                    onClick={() => void notifyHolder()}
                  >
                    {notifySent ? 'Request sent' : 'Notify holder'}
                  </button>
                  {role === 'SUPERADMIN' ? (
                    <button
                      type="button"
                      className="button"
                      disabled={claimBusy}
                      onClick={() => void forceOpen()}
                    >
                      Force open
                    </button>
                  ) : null}
                </span>
              </div>
            ) : null}
            {claim?.isHolder && claim.pendingRequests.length > 0 ? (
              <div className="notice notice--warning" role="status">
                {claim.pendingRequests
                  .map((request) => request.requestedByName)
                  .join(', ')}{' '}
                {claim.pendingRequests.length === 1 ? 'wants' : 'want'} this
                lead.
                <span
                  style={{
                    display: 'inline-flex',
                    gap: 8,
                    marginLeft: 12,
                    verticalAlign: 'middle',
                  }}
                >
                  <button
                    type="button"
                    className="button"
                    disabled={claimBusy}
                    onClick={() => void releaseForRequester()}
                  >
                    Release lead
                  </button>
                </span>
              </div>
            ) : null}
            <dl className="facts">
              <div>
                <dt>Received</dt>
                <dd>{formatDateTime(selected.createdAt)}</dd>
              </div>
              <div>
                <dt>{leadContactLabel(selected.contactType)}</dt>
                <dd>{selected.contact}</dd>
              </div>
              <div>
                <dt>Monthly orders</dt>
                <dd>{selected.monthlyOrders || 'Not shared'}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <StatusBadge status={selected.status} />
                </dd>
              </div>
              <div>
                <dt>Assigned to</dt>
                <dd>{selected.assignedTo?.name || 'Unassigned'}</dd>
              </div>
              <div>
                <dt>Follow-up</dt>
                <dd>
                  {selected.followUpAt
                    ? formatDateTime(selected.followUpAt)
                    : 'None scheduled'}
                  {isLeadOverdue(selected) ? (
                    <span className="badge badge--danger">Overdue</span>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>Source</dt>
                <dd>{selected.source}</dd>
              </div>
              <div>
                <dt>Consent</dt>
                <dd>
                  {selected.consentGiven
                    ? (selected.consentText ?? 'Given')
                    : 'Not given'}
                </dd>
              </div>
              <div>
                <dt>UTM source</dt>
                <dd>{selected.utmSource || '—'}</dd>
              </div>
              <div>
                <dt>UTM campaign</dt>
                <dd>{selected.utmCampaign || '—'}</dd>
              </div>
              {selected.convertedTenant ? (
                <div>
                  <dt>Converted to tenant</dt>
                  <dd>
                    <Link
                      to="/tenants/$tenantId"
                      params={{ tenantId: selected.convertedTenant.id }}
                    >
                      {selected.convertedTenant.name} (
                      {selected.convertedTenant.slug})
                    </Link>
                  </dd>
                </div>
              ) : null}
            </dl>
            <h3 className="subhead">Message</h3>
            <p className="muted-note muted-note--prewrap">
              {selected.message || 'No message.'}
            </p>
            {/* Follow-up drawer (Batch 2, item 12): assignee + follow-up
                date + internal notes. READONLY cannot read leads at all,
                so everyone who sees this modal can save it. */}
            <h3 className="subhead">Follow-up</h3>
            {rosterError ? (
              <p className="muted-note">
                Could not load the operator roster: {rosterError}
              </p>
            ) : null}
            <div className="inline-form">
              <label>
                Assigned to
                <SearchableSelect value={draftAssignee} onChange={setDraftAssignee} disabled={savingFollowUp || assignees === null || claimReadOnly} ariaLabel="Assign lead to operator" placeholder="Unassigned" options={(assignees ?? []).map((operator) => ({ value: operator.id, label: `${operator.name} (${operator.email})` }))} />
              </label>
              <label>
                Follow-up date
                <input
                  type="datetime-local"
                  value={draftFollowUp}
                  onChange={(event) => setDraftFollowUp(event.target.value)}
                  disabled={savingFollowUp || claimReadOnly}
                  aria-label="Follow-up date and time"
                />
              </label>
            </div>
            <label className="field">
              Internal notes
              <textarea
                value={draftNotes}
                onChange={(event) => setDraftNotes(event.target.value)}
                disabled={savingFollowUp || claimReadOnly}
                rows={4}
                maxLength={5000}
                placeholder="Operator-only working notes — never shown to the lead."
                aria-label="Internal notes"
              />
            </label>
            <div className="form-actions">
              <button
                type="button"
                className="button button--accent"
                disabled={
                  claimReadOnly ||
                  savingFollowUp ||
                  ((draftAssignee || null) ===
                    (selected.assignedToId ?? null) &&
                    draftFollowUp ===
                      toLocalInputValue(selected.followUpAt) &&
                    (draftNotes.trim() ? draftNotes.trim() : null) ===
                      (selected.internalNotes ?? null))
                }
                onClick={() => void saveFollowUp(selected)}
              >
                {savingFollowUp ? 'Saving…' : 'Save follow-up'}
              </button>
            </div>
            {/* Ad tracking sync status (CMS batch 2, item 21): one row
                per platform dispatch — status, attempts, error text,
                and a Retry button for terminal failures. */}
            <h3 className="subhead">Ad tracking</h3>
            {dispatchesLoading && dispatches === null ? (
              <p className="muted-note">Loading ad dispatch status…</p>
            ) : dispatchError ? (
              <p className="muted-note">
                Could not load ad dispatch status: {dispatchError}
              </p>
            ) : dispatches && dispatches.length === 0 ? (
              <p className="muted-note">
                No ad dispatches for this lead yet. Dispatches appear
                when a configured platform is in instant mode, or when
                the lead reaches a platform&apos;s trigger status.
              </p>
            ) : (
              (dispatches ?? []).map((dispatch) => (
                <div key={dispatch.id}>
                  <dl className="facts">
                    <div>
                      <dt>Platform</dt>
                      <dd>
                        {adPlatformLabel(dispatch.platform)} ·{' '}
                        {dispatch.eventName}
                      </dd>
                    </div>
                    <div>
                      <dt>Status</dt>
                      <dd>
                        <span
                          className={`badge badge--${adDispatchTone(dispatch.status)}`}
                        >
                          {adDispatchStatusLabel(dispatch.status)}
                        </span>
                      </dd>
                    </div>
                    <div>
                      <dt>Attempts</dt>
                      <dd>
                        {dispatch.attempts}
                        {dispatch.sentAt
                          ? ` · sent ${formatDateTime(dispatch.sentAt)}`
                          : dispatch.nextRetryAt
                            ? ` · retries ${formatDateTime(dispatch.nextRetryAt)}`
                            : ''}
                      </dd>
                    </div>
                    {dispatch.lastError ? (
                      <div>
                        <dt>Error</dt>
                        <dd>{dispatch.lastError}</dd>
                      </div>
                    ) : null}
                  </dl>
                  {dispatch.status === 'failed' && canConvert ? (
                    <div className="progress-actions">
                      <button
                        type="button"
                        className="button"
                        disabled={retryingId === dispatch.id || claimReadOnly}
                        onClick={() => void retryDispatch(dispatch)}
                      >
                        {retryingId === dispatch.id
                          ? 'Requeuing…'
                          : 'Retry dispatch'}
                      </button>
                    </div>
                  ) : null}
                </div>
              ))
            )}
            <div className="inline-form">
              <label>
                Status
                <select
                  value={nextStatus}
                  onChange={(event) =>
                    setNextStatus(event.target.value as LeadStatus)
                  }
                  disabled={busy || claimReadOnly}
                >
                  {LEAD_TRIAGE_STATUSES.map((value) => (
                    <option key={value} value={value}>
                      {leadStatusLabel(value)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {/* One dialog footer (LE4): Update status [accent] +
                Convert [secondary] + Close [ghost]. */}
            <div className="form-actions">
              <button
                type="button"
                className="button button--accent"
                disabled={
                  busy ||
                  claimReadOnly ||
                  !nextStatus ||
                  nextStatus === selected.status
                }
                onClick={() =>
                  nextStatus &&
                  void setLeadStatus(selected, nextStatus as LeadStatus)
                }
              >
                {busy ? 'Saving…' : 'Update status'}
              </button>
              {canConvert && !selected.convertedTenant ? (
                <button
                  type="button"
                  className="button"
                  disabled={busy || claimReadOnly}
                  onClick={() => {
                    closeLead();
                    void navigate({
                      to: '/tenants/new',
                      search: { leadId: selected.id },
                    });
                  }}
                >
                  Convert to tenant
                </button>
              ) : null}
              <button
                type="button"
                className="button button--ghost"
                onClick={closeLead}
              >
                Close
              </button>
            </div>
          </>
        ) : null}
      </Modal>
    </>
  );
}
