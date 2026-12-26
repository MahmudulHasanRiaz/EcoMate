import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import {
  AlarmClock,
  Banknote,
  FileCheck,
  Receipt,
  TicketPercent,
} from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatDate, formatDateTime, formatMoney, formatStatus } from '../lib/format';
import {
  formatMoney2dp,
  INVOICE_KIND_LABELS,
  traceSourceLabel,
} from '../lib/pricing';
import {
  canDecidePlanChangeRequest,
  EFFECTIVE_AT_LABELS,
  isValidRejectionReason,
  planChangeSummary,
  PLAN_CHANGE_REQUEST_STATUSES,
  requestedAddOnsSummary,
  type PlanChangeEffectiveAt,
} from '../lib/plan-change-requests';
import { subscriptionAddOnsSummary } from '../lib/subscriptions';
import {
  canDeleteDraftInvoice, canRecordPayment, canVoidInvoice, couponValueError,
  creditNoteError, invoiceBalance, invoiceDisplayStatus, isSyntheticPlan,
  normalizeJobs, plainActionError, type JobHistoryRow, type JobRow,
} from '../lib/billing';
import type {
  BillingSummary,
  Coupon,
  CreditNote,
  Invoice,
  InvoiceKind,
  Page,
  Payment,
  PaymentMethod,
  PaymentProof,
  Plan,
  PlanChangeRequest,
  PricingTrace,
  Subscription,
  Tenant,
} from '../types';
import {
  CollapsibleCard,
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  PageHeader,
  Pager,
  ReadOnlyNotice,
  InfoTip,
  ScrollableTabs,
  SearchableSelect,
  Skeleton,
  StatusBadge,
  TableSkeleton,
  useToast,
} from '../components/ui';

/** Tab badges spell out their semantics: the Invoices badge counts
 *  OPEN invoices, not all invoices — a bare "0" beside 1 paid invoice
 *  read as a wrong count (audit 2026-12-26). */
export function openInvoicesBadge(openInvoices: number): string {
  return `${openInvoices} open`;
}
export function pendingProofsBadge(pendingProofs: number): string {
  return `${pendingProofs} pending`;
}
export function isCreateInvoiceValid(input: {
  tenantId: string;
  description: string;
  amount: string;
}): boolean {
  const amount = Number(input.amount);
  return (
    input.tenantId.trim() !== '' &&
    input.description.trim() !== '' &&
    input.amount.trim() !== '' &&
    Number.isFinite(amount) &&
    amount > 0
  );
}
export function isCouponValid(input: {
  code: string;
  type: 'PERCENT' | 'FIXED';
  value: string;
  duration: 'ONCE' | 'FOREVER' | 'MONTHS';
  months: string;
  max: string;
}): boolean {
  const value = Number(input.value);
  if (input.code.trim() === '' || !Number.isFinite(value) || value <= 0) return false;
  if (input.type === 'PERCENT' && value > 100) return false;
  if (input.duration === 'MONTHS') {
    const months = Number(input.months);
    if (!Number.isInteger(months) || months < 1 || months > 120) return false;
  }
  if (input.max.trim() !== '') {
    const max = Number(input.max);
    if (!Number.isInteger(max) || max < 1) return false;
  }
  return true;
}

type Tab =
  | 'proofs'
  | 'invoices'
  | 'payments'
  | 'subscriptions'
  | 'requests'
  | 'credits'
  | 'coupons'
  | 'methods'
  | 'jobs';
const TABS: Tab[] = [
  'proofs',
  'invoices',
  'payments',
  'subscriptions',
  'requests',
  'credits',
  'coupons',
  'methods',
  'jobs',
];

/** Tab from the parsed ?tab= param (global search deep-links here). */
function tabFromParam(param: unknown): Tab {
  return typeof param === 'string' && (TABS as string[]).includes(param)
    ? (param as Tab)
    : 'proofs';
}

/**
 * Null-row guards: list payloads can carry null rows (joined
 * relations that no longer exist serialise as null), and a row's
 * `tenant` join is null when the tenant row is gone. Filter on
 * ingest so render code never dereferences a null row, and use
 * optional chaining + a "Deleted tenant" label for the join.
 */
function nonNullRows<T>(rows: readonly (T | null | undefined)[] | null | undefined): T[] {
  return Array.isArray(rows)
    ? rows.filter((row): row is T => !!row && typeof row === 'object')
    : [];
}

function cleanPage<T>(page: Page<T> | null | undefined): Page<T> | null {
  if (!page || typeof page !== 'object') return null;
  return { ...page, data: nonNullRows<T>(page.data) };
}

/** The engine trace is stored verbatim as Invoice.metadata on
 * SUBSCRIPTION/METERED invoices; ONE_TIME invoices carry purchase
 * metadata instead, so detect a trace by its shape. */
function invoiceTrace(
  invoice: Invoice,
): PricingTrace | null {
  const metadata = invoice.metadata as PricingTrace | null | undefined;
  if (
    metadata &&
    typeof metadata === 'object' &&
    typeof metadata.planName === 'string' &&
    metadata.baseFee &&
    typeof metadata.baseFee === 'object'
  ) {
    return metadata;
  }
  return null;
}

function InvoiceTraceSection({ invoice }: { invoice: Invoice }) {
  const trace = invoiceTrace(invoice);
  if (!trace) return null;
  const currency = invoice.currency;
  return (
    <>
      <style>{`thead th{position:sticky;top:0;z-index:1;background:var(--surface,#fff)}`}</style>
      <h3 className="subhead">Computation trace</h3>
      <dl className="facts">
        <div>
          <dt>Plan</dt>
          <dd>{trace.planName}</dd>
        </div>
        <div>
          <dt>Base fee</dt>
          <dd>
            {formatMoney2dp(trace.baseFee.value, currency)} (
            {traceSourceLabel(trace.baseFee.source)})
          </dd>
        </div>
        {trace.ratePerUnit ? (
          <div>
            <dt>Per-order rate</dt>
            <dd>
              {formatMoney2dp(trace.ratePerUnit.value, currency)}/order (
              {traceSourceLabel(trace.ratePerUnit.source)})
            </dd>
          </div>
        ) : null}
        {trace.usage ? (
          <div>
            <dt>Usage read</dt>
            <dd>
              {Object.entries(trace.usage)
                .map(([metric, count]) => `${count} ${metric}`)
                .join(', ')}
              {trace.included !== undefined
                ? ` (${trace.included} included, ${trace.billableUnits ?? 0} billable)`
                : ''}
            </dd>
          </div>
        ) : null}
        {trace.minimumMonthly ? (
          <div>
            <dt>Minimum monthly</dt>
            <dd>
              {formatMoney2dp(trace.minimumMonthly.value, currency)} (
              {traceSourceLabel(trace.minimumMonthly.source)})
            </dd>
          </div>
        ) : null}
        {trace.minimumApplied !== undefined && trace.minimumApplied > 0 ? (
          <div>
            <dt>Minimum applied</dt>
            <dd>
              {formatMoney2dp(trace.minimumApplied, currency)}
              {trace.minimumProrationFactor !== undefined
                ? ` (prorated ×${trace.minimumProrationFactor})`
                : ''}
            </dd>
          </div>
        ) : null}
        {trace.meteredCharge !== undefined ? (
          <div>
            <dt>Metered charge</dt>
            <dd>{formatMoney2dp(trace.meteredCharge, currency)}</dd>
          </div>
        ) : null}
        {(trace.addOns ?? []).length > 0 ? (
          <div>
            <dt>Add-ons</dt>
            <dd>
              {(trace.addOns ?? [])
                .map(
                  (addOn) =>
                    `${addOn.name} ${formatMoney2dp(addOn.baseFee, currency)}`,
                )
                .join(', ')}
            </dd>
          </div>
        ) : null}
      </dl>
    </>
  );
}

const PROOF_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
const INVOICE_STATUSES = [
  '',
  'OPEN',
  'PAID',
  'DRAFT',
  'VOID',
  'UNCOLLECTIBLE',
] as const;

export function BillingPage() {
  const { api, session } = useAuth();
  const canDecideRequests = canDecidePlanChangeRequest(
    session?.user.role,
  );
  const role = session?.user.role ?? '';
  const canWrite = role === 'SUPERADMIN' || role === 'BILLING';
  const canDecideProofs = canWrite || role === 'SUPPORT';
  const location = useLocation();
  const tabParam = (location.search as { tab?: unknown }).tab;
  const [tab, setTab] = useState<Tab>(() => tabFromParam(tabParam));

  // The page does not remount when search navigation lands on a different
  // ?tab= while already on /billing — sync the tab to the URL instead.
  useEffect(() => {
    setTab(tabFromParam(tabParam));
  }, [tabParam]);
  // Detail panels belong to their tab: leaving the tab unmounts them
  // (audit: invoice detail + duplicate pagination persisted across tabs).
  useEffect(() => {
    if (tab === 'invoices') setRefresh((v) => v + 1);
    if (tab !== 'invoices') setSelectedInvoice(null);
    if (tab !== 'proofs') setSelectedProof(null);
    setNotice(null);
  }, [tab]);
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [proofs, setProofs] = useState<Page<PaymentProof> | null>(null);
  const [invoices, setInvoices] = useState<Page<Invoice> | null>(null);
  const [payments, setPayments] = useState<Page<Payment> | null>(null);
  const [subscriptions, setSubscriptions] =
    useState<Page<Subscription> | null>(null);
  const [requests, setRequests] = useState<PlanChangeRequest[] | null>(null);
  const [requestStatus, setRequestStatus] = useState<string>('PENDING');
  const [creditNotes, setCreditNotes] = useState<Page<CreditNote> | null>(null);
  const [coupons, setCoupons] = useState<Page<Coupon> | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [tenants, setTenants] = useState<Page<Tenant> | null>(null);
  const [jobs, setJobs] = useState<{ jobs: JobRow[]; history: JobHistoryRow[] } | null>(null);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [confirmApprove, setConfirmApprove] = useState<PaymentProof | null>(null);
  const [confirmApply, setConfirmApply] =
    useState<PlanChangeRequest | null>(null);
  const [confirmRejectRequest, setConfirmRejectRequest] =
    useState<PlanChangeRequest | null>(null);
  const [applyEffectiveAt, setApplyEffectiveAt] =
    useState<PlanChangeEffectiveAt>('immediate');
  const [requestRejectReason, setRequestRejectReason] = useState('');
  const [confirmCoupon, setConfirmCoupon] = useState<Coupon | null>(null);
  const [deleteCouponTarget, setDeleteCouponTarget] = useState<Coupon | null>(null);
  const [couponFormOpen, setCouponFormOpen] = useState(false);
  const { pushToast } = useToast();
  const [invoiceTenantId, setInvoiceTenantId] = useState('');
  const [invoiceDescription, setInvoiceDescription] = useState('');
  const [invoiceAmount, setInvoiceAmount] = useState('');
  const [invoiceDueAt, setInvoiceDueAt] = useState(() => new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10));
  const [planChoices, setPlanChoices] = useState<Record<string, string>>({});
  const [proofStatus, setProofStatus] =
    useState<(typeof PROOF_STATUSES)[number]>('PENDING');
  const [invoiceStatus, setInvoiceStatus] = useState('');
  const [invoiceKind, setInvoiceKind] = useState('');
  const [selectedProof, setSelectedProof] = useState<PaymentProof | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [selectedInvoice, setSelectedInvoice] = useState<Invoice | null>(null);
  const [creditAmount, setCreditAmount] = useState('');
  const [creditReason, setCreditReason] = useState('');
  const [creditError, setCreditError] = useState<string | null>(null);
  const [confirmVoid, setConfirmVoid] = useState<Invoice | null>(null);
  const [confirmDeleteDraft, setConfirmDeleteDraft] = useState<Invoice | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payReference, setPayReference] = useState('');
  const [payError, setPayError] = useState<string | null>(null);
  const [couponCode, setCouponCode] = useState('');
  const [couponType, setCouponType] = useState<'PERCENT' | 'FIXED'>('PERCENT');
  const [couponValue, setCouponValue] = useState('');
  const [couponDuration, setCouponDuration] =
    useState<'ONCE' | 'FOREVER' | 'MONTHS'>('ONCE');
  const [couponMonths, setCouponMonths] = useState('1');
  const [couponMax, setCouponMax] = useState('');
  const [couponExpires, setCouponExpires] = useState('');
  const [pages, setPages] = useState<Record<string, number>>({});
  const [pageLimit, setPageLimit] = useState(20);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => {
      setSearch(searchInput.trim());
      setPages({});
    }, 300);
    return () => window.clearTimeout(t);
  }, [searchInput]);
  const pageOf = (key: string) => pages[key] ?? 1;
  const setPageOf = (key: string, page: number) =>
    setPages((current) => ({ ...current, [key]: page }));
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  // Filter/page/search changes refetch only the lists they affect.
  // Summary/plans/tenants/jobs/methods are reference data: they load
  // once and again only on an explicit refresh (after a mutation),
  // not on every keystroke-filter change (was 12 endpoints each time).
  const loadLists = useCallback(async () => {
    setBusy('load');
    setError(null);
    const q = search ? `&search=${encodeURIComponent(search)}` : '';
    const pg = (key: string) => `page=${pages[key] ?? 1}&limit=${pageLimit}`;
    // allSettled: one failing list must not blank the whole page;
    // failures are named, the rest still render.
    const results = await Promise.allSettled([
      api(`/billing/proofs?status=${proofStatus}&${pg('proofs')}${q}`).then((r) =>
        readJson<Page<PaymentProof>>(r).then(cleanPage),
      ),
      api(
        `/billing/invoices?${pg('invoices')}${invoiceStatus ? `&status=${invoiceStatus}` : ''}${invoiceKind ? `&kind=${invoiceKind}` : ''}${q}`,
      ).then((r) => readJson<Page<Invoice>>(r).then(cleanPage)),
      api(`/billing/payments?${pg('payments')}${q}`).then((r) =>
        readJson<Page<Payment>>(r).then(cleanPage),
      ),
      api(`/billing/subscriptions?${pg('subscriptions')}${q}`).then((r) =>
        readJson<Page<Subscription>>(r).then(cleanPage),
      ),
      api(
        requestStatus
          ? `/plan-change-requests?status=${requestStatus}`
          : '/plan-change-requests',
      ).then((r) => readJson<PlanChangeRequest[]>(r).then((rows) => nonNullRows<PlanChangeRequest>(rows))),
      api(`/billing/credit-notes?${pg('credits')}${q}`).then((r) =>
        readJson<Page<CreditNote>>(r).then(cleanPage),
      ),
      api(`/billing/coupons?${pg('coupons')}${q}`).then((r) =>
        readJson<Page<Coupon>>(r).then(cleanPage),
      ),
    ]);
    const labels = [
      'proofs', 'invoices', 'payments', 'subscriptions',
      'plan requests', 'credit notes', 'coupons',
    ];
    const setters = [
      setProofs, setInvoices, setPayments, setSubscriptions,
      setRequests, setCreditNotes, setCoupons,
    ] as const;
    const failed: string[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        (setters[index] as (value: never) => void)(result.value as never);
      } else {
        failed.push(labels[index]);
      }
    });
    if (failed.length > 0) {
      const first = results.find((r) => r.status === 'rejected') as
        | PromiseRejectedResult
        | undefined;
      setError(
        `Could not load: ${failed.join(', ')}.${first ? ` ${errorMessage(first.reason)}` : ''}`,
      );
    }
    setBusy(null);
  }, [api, invoiceStatus, invoiceKind, proofStatus, requestStatus, pages, pageLimit, search]);

  const loadReference = useCallback(async () => {
    const results = await Promise.allSettled([
      api('/billing/summary').then((r) => readJson<BillingSummary>(r)),
      api('/plans').then((r) => readJson<Plan[]>(r)).then((rows) => nonNullRows<Plan>(rows)),
      api('/tenants?limit=20').then((r) => readJson<Page<Tenant>>(r)).then(cleanPage),
      api('/jobs').then((r) => readJson<unknown>(r)).then(normalizeJobs),
      api('/billing/methods').then((r) => readJson<PaymentMethod[]>(r)).then((rows) => nonNullRows<PaymentMethod>(rows)),
    ]);
    const labels = ['summary', 'plans', 'tenants', 'jobs', 'payment methods'];
    const setters = [setSummary, setPlans, setTenants, setJobs, setMethods] as const;
    const failed: string[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        (setters[index] as (value: never) => void)(result.value as never);
      } else {
        failed.push(labels[index]);
      }
    });
    if (failed.length > 0) {
      const first = results.find((r) => r.status === 'rejected') as
        | PromiseRejectedResult
        | undefined;
      setError(
        `Could not load: ${failed.join(', ')}.${first ? ` ${errorMessage(first.reason)}` : ''}`,
      );
    }
  }, [api]);

  useEffect(() => {
    void loadLists();
  }, [loadLists, refresh]);

  useEffect(() => {
    void loadReference();
  }, [loadReference, refresh]);

  async function approveProof(proof: PaymentProof) {
    setBusy(`approve:${proof.id}`);
    setError(null);
    try {
      const response = await api(`/billing/proofs/${proof.id}/approve`, {
        method: 'POST',
      });
      const result = await readJson<{ invoiceStatus: string }>(response);
      setNotice(
        `Payment recorded. Invoice is now ${result.invoiceStatus}.`,
      );
      setSelectedProof(null);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function rejectProof(proof: PaymentProof) {
    if (rejectReason.trim().length < 3) {
      setError('Enter a rejection reason (at least 3 characters).');
      return;
    }
    setBusy(`reject:${proof.id}`);
    setError(null);
    try {
      const response = await api(`/billing/proofs/${proof.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: rejectReason.trim() }),
      });
      await readJson<unknown>(response);
      setNotice('Payment proof rejected.');
      setSelectedProof(null);
      setRejectReason('');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function applyPlanChangeRequest(
    request: PlanChangeRequest,
    effectiveAt: PlanChangeEffectiveAt,
  ) {
    setBusy(`apply-request:${request.id}`);
    setError(null);
    try {
      const response = await api(
        `/plan-change-requests/${request.id}/apply`,
        {
          method: 'POST',
          body: JSON.stringify({ effectiveAt }),
        },
      );
      await readJson<unknown>(response);
      setNotice(
        effectiveAt === 'next_period'
          ? `Plan change scheduled for ${request.tenant?.name ?? 'Deleted tenant'} at renewal.`
          : `${request.tenant?.name ?? 'Deleted tenant'} moved to ${request.targetPlanName}.`,
      );
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function rejectPlanChangeRequest(request: PlanChangeRequest) {
    if (!isValidRejectionReason(requestRejectReason)) {
      setError('Enter a rejection reason (at least 3 characters).');
      return;
    }
    setBusy(`reject-request:${request.id}`);
    setError(null);
    try {
      const response = await api(
        `/plan-change-requests/${request.id}/reject`,
        {
          method: 'POST',
          body: JSON.stringify({ reason: requestRejectReason.trim() }),
        },
      );
      await readJson<unknown>(response);
      setNotice('Plan change request rejected.');
      setRequestRejectReason('');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function openInvoice(invoice: Invoice) {
    setBusy(`invoice:${invoice.id}`);
    setError(null);
    try {
      const response = await api(`/billing/invoices/${invoice.id}`);
      setSelectedInvoice(await readJson<Invoice>(response));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function downloadInvoicePdf(invoice: Invoice) {
    setBusy(`pdf:${invoice.id}`);
    setError(null);
    try {
      const response = await api(`/billing/invoices/${invoice.id}/pdf`);
      if (!response.ok) {
        throw new Error(`Invoice PDF failed (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `invoice-${invoice.number}.pdf`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice(`Invoice ${invoice.number} downloaded as PDF.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function createInvoice() {
    if (!invoiceTenantId || !invoiceDescription.trim() || !invoiceAmount) {
      setError('Pick a tenant, a description and an amount first.');
      return;
    }
    setBusy('create-invoice');
    setError(null);
    setNotice(null);
    try {
      const response = await api('/billing/invoices', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: invoiceTenantId,
          lines: [
            {
              description: invoiceDescription.trim(),
              quantity: 1,
              unitPrice: Number(invoiceAmount),
            },
          ],
          dueAt: invoiceDueAt ? new Date(invoiceDueAt).toISOString() : undefined,
        }),
      });
      const created = await readJson<Invoice>(response);
      setNotice(`Invoice ${created.number} created.`);
      setInvoiceDescription('');
      setInvoiceAmount('');
      setInvoiceDueAt('');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function runJob(name: string) {
    setBusy(`job:${name}`);
    setError(null);
    setNotice(null);
    try {
      const response = await api(`/jobs/${name}/run`, { method: 'POST' });
      const raw = await readJson<unknown>(response);
      const result = normalizeJobs({ jobs: [{ name, lastResult: raw }] }).jobs[0];
      const counts = Object.entries(result?.counts ?? {})
        .map(([key, value]) => `${key} ${value}`)
        .join(', ');
      setNotice(
        `Job ${name} finished${counts ? `: ${counts}` : ''}${(result?.errors.length ?? 0) > 0 ? ` — ${(result?.errors.length ?? 0)} error(s)` : ''}.`,
      );
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function runAllJobs() {
    setBusy('job:all');
    setError(null);
    setNotice(null);
    try {
      const response = await api('/jobs/all/run', { method: 'POST' });
      await readJson(response);
      setNotice('All billing jobs finished.');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const planOptions = plans
    .filter((plan) => !isSyntheticPlan(plan))
    .flatMap((plan) =>
      plan.versions
        .filter((version) => !version.archivedAt)
        .map((version) => ({ planName: plan.name, version })),
    )
    .sort((a, b) =>
      `${a.planName} v${a.version.version}`.localeCompare(
        `${b.planName} v${b.version.version}`,
      ),
    );

  async function changeSubscriptionPlan(subscription: Subscription) {
    const planVersionId =
      planChoices[subscription.id] ?? subscription.planVersionId;
    if (planVersionId === subscription.planVersionId) {
      setError('Choose a different plan version first.');
      return;
    }
    setBusy(`plan:${subscription.id}`);
    setError(null);
    try {
      const response = await api(
        `/tenants/${subscription.tenantId}/change-plan`,
        {
          method: 'POST',
          body: JSON.stringify({ planVersionId }),
        },
      );
      await readJson<unknown>(response);
      setNotice('Subscription plan changed and entitlement snapshot refreshed.');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  // Endpoints for Rust lane:
  // POST /billing/invoices/:id/void {reason?} -> Invoice (OPEN/OVERDUE only)
  // DELETE /billing/invoices/:id -> {deleted:true} (DRAFT only)
  // POST /billing/invoices/:id/payments {amount, reference?, methodId?} -> Invoice
  async function voidInvoice(invoice: Invoice) {
    setBusy(`void:${invoice.id}`); setError(null);
    try {
      const r = await api(`/billing/invoices/${invoice.id}/void`, { method: 'POST', body: JSON.stringify({}) });
      const updated = await readJson<Invoice>(r);
      setSelectedInvoice(updated); setNotice(`Invoice ${invoice.number} voided.`);
      setRefresh((v) => v + 1);
    } catch (err) { setError(plainActionError(err, 'Could not void this invoice.')); }
    finally { setBusy(null); setConfirmVoid(null); }
  }
  async function deleteDraftInvoice(invoice: Invoice) {
    setBusy(`delete-draft:${invoice.id}`); setError(null);
    try {
      const r = await api(`/billing/invoices/${invoice.id}`, { method: 'DELETE' });
      await readJson<unknown>(r);
      setSelectedInvoice(null); setNotice(`Draft invoice ${invoice.number} deleted.`);
      setRefresh((v) => v + 1);
    } catch (err) { setError(plainActionError(err, 'Could not delete this draft invoice.')); }
    finally { setBusy(null); setConfirmDeleteDraft(null); }
  }
  async function recordPayment() {
    if (!selectedInvoice) return;
    const amount = Number(payAmount);
    const balance = invoiceBalance(selectedInvoice);
    if (!Number.isFinite(amount) || amount <= 0) { setPayError('Enter an amount greater than zero.'); return; }
    if (amount > balance + 0.005) { setPayError(`Payment cannot exceed the remaining balance (${balance.toFixed(2)}).`); return; }
    setPayError(null); setBusy('record-payment'); setError(null);
    try {
      const r = await api(`/billing/invoices/${selectedInvoice.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({ amount, reference: payReference.trim() || undefined }),
      });
      setSelectedInvoice(await readJson<Invoice>(r));
      setPayAmount(''); setPayReference(''); setNotice('Payment recorded.');
      setRefresh((v) => v + 1);
    } catch (err) { setPayError(plainActionError(err, 'Could not record this payment.')); }
    finally { setBusy(null); }
  }

  async function issueCreditNote() {
    if (!selectedInvoice) return;
    const amount = Number(creditAmount);
    const invalid = creditNoteError(selectedInvoice, creditAmount, creditReason);
    if (invalid) { setCreditError(invalid); return; }
    setCreditError(null);
    setBusy('credit');
    setError(null);
    try {
      const response = await api('/billing/credit-notes', {
        method: 'POST',
        body: JSON.stringify({
          tenantId: selectedInvoice.tenantId,
          appliedInvoiceId: selectedInvoice.id,
          amount,
          currency: selectedInvoice.currency,
          reason: creditReason.trim(),
        }),
      });
      await readJson<unknown>(response);
      setNotice('Credit note issued.');
      setCreditAmount('');
      setCreditReason('');
      await openInvoice(selectedInvoice);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function createCoupon() {
    const value = Number(couponValue);
    const couponErr = couponValueError(couponType, couponValue);
    if (couponErr) { setError(couponErr); return; }
    setBusy('coupon:create');
    setError(null);
    try {
      const response = await api('/billing/coupons', {
        method: 'POST',
        body: JSON.stringify({
          code: couponCode.trim(),
          type: couponType,
          value,
          duration: couponDuration,
          durationMonths:
            couponDuration === 'MONTHS' ? Number(couponMonths) : undefined,
          maxRedemptions: couponMax ? Number(couponMax) : undefined,
          expiresAt: couponExpires
            ? new Date(`${couponExpires}T23:59:59`).toISOString()
            : undefined,
        }),
      });
      const created = await readJson<Coupon>(response);
      pushToast(`Coupon ${created.code} created.`, 'success');
      setCouponCode('');
      setCouponValue('');
      setCouponMax('');
      setCouponExpires('');
      setCouponFormOpen(false);
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function toggleCoupon(coupon: Coupon) {
    setBusy(`coupon:${coupon.id}`);
    setError(null);
    try {
      const response = await api(`/billing/coupons/${coupon.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !coupon.isActive }),
      });
      await readJson<unknown>(response);
      pushToast(coupon.isActive ? 'Coupon disabled.' : 'Coupon enabled.', 'success');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function deleteCoupon(coupon: Coupon) {
    setBusy(`coupon-delete:${coupon.id}`);
    setError(null);
    try {
      // DELETE /billing/coupons/:id — no such call existed in the
      // console (audit: created coupon could only be disabled). If the
      // API does not implement it yet this surfaces its error verbatim;
      // backend endpoint is the remaining need (see lane report).
      const response = await api(`/billing/coupons/${coupon.id}`, {
        method: 'DELETE',
      });
      await readJson<unknown>(response);
      pushToast(`Coupon ${coupon.code} deleted.`, 'success');
      setRefresh((value) => value + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const createInvoiceValid = isCreateInvoiceValid({
    tenantId: invoiceTenantId,
    description: invoiceDescription,
    amount: invoiceAmount,
  });
  const couponValid = isCouponValid({
    code: couponCode,
    type: couponType,
    value: couponValue,
    duration: couponDuration,
    months: couponMonths,
    max: couponMax,
  });

  return (
    <>
      <PageHeader
        title="Proofs, invoices and payments"
        description="Review manual transfers, record payments and keep the ledger honest."
      />

      {error ? <ErrorNote message={error} onRetry={() => setRefresh((n) => n + 1)} /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}

      <section className="metric-grid">
        <button type="button" className="metric metric--tint-1" style={{ textAlign: 'left', cursor: 'pointer', borderRadius: 4 }} onClick={() => setTab('proofs')}>
          <span className="metric-icon" aria-hidden="true">
            <FileCheck size={16} strokeWidth={2} />
          </span>
          <span>Pending proofs</span>
          <strong>{summary?.pendingProofs ?? '—'}</strong>
          
        </button>
        <button type="button" className="metric metric--tint-2" style={{ textAlign: 'left', cursor: 'pointer', borderRadius: 4 }} onClick={() => setTab('invoices')}>
          <span className="metric-icon" aria-hidden="true">
            <Receipt size={16} strokeWidth={2} />
          </span>
          <span>Open invoices</span>
          <strong>{summary?.openInvoices ?? '—'}</strong>
          
        </button>
        <button type="button" className="metric metric--tint-3" style={{ textAlign: 'left', cursor: 'pointer', borderRadius: 4 }} onClick={() => setTab('invoices')}>
          <span className="metric-icon" aria-hidden="true">
            <AlarmClock size={16} strokeWidth={2} />
          </span>
          <span>Overdue</span>
          <strong>{summary?.overdueInvoices ?? '—'}</strong>
          
        </button>
        <button type="button" className="metric metric--tint-4" style={{ textAlign: 'left', cursor: 'pointer', borderRadius: 4 }} onClick={() => setTab('payments')}>
          <span className="metric-icon" aria-hidden="true">
            <Banknote size={16} strokeWidth={2} />
          </span>
          <span>Collected</span>
          <strong>
            {summary ? formatMoney(summary.collectedAmount, summary.collectedCurrency) : '—'}
          </strong>
          
        </button>
      </section>

      <ScrollableTabs label="Billing sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'proofs'}
          className="tab"
          data-active={tab === 'proofs'}
          onClick={() => setTab('proofs')}
        >
          Payment proofs
          {summary ? (
            <span className="tab-badge-label">{pendingProofsBadge(summary.pendingProofs)}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'invoices'}
          className="tab"
          data-active={tab === 'invoices'}
          onClick={() => setTab('invoices')}
        >
          Invoices
          {summary ? (
            <span className="tab-badge-label">{openInvoicesBadge(summary.openInvoices)}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'payments'}
          className="tab"
          data-active={tab === 'payments'}
          onClick={() => setTab('payments')}
        >
          Payments
          {payments ? <span>{payments.meta.total}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'subscriptions'}
          className="tab"
          data-active={tab === 'subscriptions'}
          onClick={() => setTab('subscriptions')}
        >
          Subscriptions
          {subscriptions ? <span>{subscriptions.meta.total}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'requests'}
          className="tab"
          data-active={tab === 'requests'}
          onClick={() => setTab('requests')}
        >
          Plan requests
          {requests ? <span>{requests.length}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'credits'}
          className="tab"
          data-active={tab === 'credits'}
          onClick={() => setTab('credits')}
        >
          Credit notes
          {creditNotes ? <span>{creditNotes.meta.total}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'coupons'}
          className="tab"
          data-active={tab === 'coupons'}
          onClick={() => setTab('coupons')}
        >
          Coupons
          {coupons ? <span>{coupons.meta.total}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'methods'}
          className="tab"
          data-active={tab === 'methods'}
          onClick={() => setTab('methods')}
        >
          Payment methods
          <span>{methods.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'jobs'}
          className="tab"
          data-active={tab === 'jobs'}
          onClick={() => setTab('jobs')}
        >
          Billing jobs
        </button>
      </ScrollableTabs>

      {!canWrite ? (
        <ReadOnlyNotice text={canDecideProofs ? 'Read-only for your role, except payment-proof decisions.' : 'Read-only for your role — SUPERADMIN or BILLING can change billing.'} />
      ) : null}
      {['proofs', 'invoices', 'payments', 'subscriptions', 'credits', 'coupons'].includes(tab) ? (
        <div className="toolbar">
          <label className="toolbar-search">
            <span className="sr-only">Search</span>
            <input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search tenant, invoice, reference or code"
              aria-label="Search billing"
            />
          </label>
        </div>
      ) : null}

      {tab === 'proofs' ? (
        <>
          <div className="toolbar">
            <label className="toolbar-filter">
              <span>Status</span>
              <select
                value={proofStatus}
                onChange={(event) =>
                  setProofStatus(
                    event.target.value as (typeof PROOF_STATUSES)[number],
                  )
                }
              >
                {PROOF_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {formatStatus(status)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>
                  Proof queue
                  <InfoTip text="Oldest pending transfer first." />
                </h2>
              </div>
            </div>
            {!proofs && busy ? <Skeleton /> : null}
            {proofs && proofs.data.length === 0 ? (
              <p className="muted-note">No proofs in this state.</p>
            ) : null}
            {proofs && proofs.data.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Submitted</th>
                      <th>Tenant</th>
                      <th>Invoice</th>
                      <th>Method</th>
                      <th>Amount</th>
                      <th>Transaction</th>
                      <th>Status</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {proofs.data.map((proof) => (
                      <tr key={proof.id}>
                        <td>{formatDate(proof.createdAt)}</td>
                        <td>
                          {proof.tenant ? (
                            <Link
                              to="/tenants/$tenantId"
                              params={{ tenantId: proof.tenant?.id ?? proof.tenantId }}
                              className="table-link"
                            >
                              {proof.tenant?.name ?? 'Deleted tenant'}
                            </Link>
                          ) : (
                            '—'
                          )}
                          <span className="sub">{proof.tenant?.slug}</span>
                        </td>
                        <td className="mono">
                          {proof.invoice?.number ?? '—'}
                          {proof.invoice?.kind === 'TOPUP' ? (
                            <span className="sub">Email top-up</span>
                          ) : null}
                        </td>
                        <td>{proof.method?.name ?? '—'}</td>
                        <td>
                          {formatMoney(
                            proof.amount,
                            proof.invoice?.currency,
                          )}
                        </td>
                        <td className="mono">{proof.transactionId}</td>
                        <td>
                          <StatusBadge status={proof.status} />
                        </td>
                        <td>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => {
                              setSelectedProof(proof);
                              setRejectReason('');
                              setNotice(null);
                            }}
                          >
                            Review
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {proofs ? (<Pager page={pageOf('proofs')} totalPages={proofs.meta.totalPages} total={proofs.meta.total} limit={pageLimit} onPage={(page) => setPageOf('proofs', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />) : null}
          </section>
        </>
      ) : null}

      {selectedProof && tab === 'proofs' ? (
        <section className="card review-panel">
          <div className="card-head">
            <div>
              <h2>Review proof</h2>
              <p>
                {selectedProof.tenant?.name} ·{' '}
                {selectedProof.invoice?.number} ·{' '}
                {formatMoney(
                  selectedProof.amount,
                  selectedProof.invoice?.currency,
                )}
              </p>
            </div>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => setSelectedProof(null)}
            >
              Close
            </button>
          </div>
          <dl className="facts">
            <div>
              <dt>Method</dt>
              <dd>{selectedProof.method?.name ?? '—'}</dd>
            </div>
            <div>
              <dt>Transaction</dt>
              <dd className="mono">{selectedProof.transactionId}</dd>
            </div>
            <div>
              <dt>Sender</dt>
              <dd>{selectedProof.senderNumber || '—'}</dd>
            </div>
            <div>
              <dt>Note</dt>
              <dd>{selectedProof.note || '—'}</dd>
            </div>
            <div>
              <dt>Screenshot</dt>
              <dd>
                {selectedProof.screenshotUrl ? (
                  <a
                    href={selectedProof.screenshotUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open image
                  </a>
                ) : (
                  '—'
                )}
              </dd>
            </div>
          </dl>
          {selectedProof.status === 'PENDING' ? (
            <div className="review-actions">
              <button
                type="button"
                className="button button--accent"
                onClick={() => setConfirmApprove(selectedProof)}
                disabled={!!busy || !canDecideProofs}
              >
                {busy === `approve:${selectedProof.id}`
                  ? 'Approving…'
                  : 'Approve & record payment'}
              </button>
              <div className="reject-box">
                <input
                  value={rejectReason}
                  onChange={(event) => setRejectReason(event.target.value)}
                  placeholder="Rejection reason"
                  aria-label="Rejection reason"
                />
                <button
                  type="button"
                  className="button button--danger"
                  onClick={() => rejectProof(selectedProof)}
                  disabled={!!busy || !canDecideProofs}
                >
                  {busy === `reject:${selectedProof.id}`
                    ? 'Rejecting…'
                    : 'Reject'}
                </button>
              </div>
            </div>
          ) : (
            <p className="muted-note">
              Reviewed {formatDateTime(selectedProof.reviewedAt)}
              {selectedProof.rejectionReason
                ? ` · ${selectedProof.rejectionReason}`
                : ''}
            </p>
          )}
        </section>
      ) : null}

      {tab === 'invoices' ? (
        <>
          <div className="toolbar">
            <label className="toolbar-filter">
              <span>Status</span>
              <select
                value={invoiceStatus}
                onChange={(event) => setInvoiceStatus(event.target.value)}
              >
                {INVOICE_STATUSES.map((status) => (
                  <option key={status || 'all'} value={status}>
                    {status ? formatStatus(status) : 'All invoices'}
                  </option>
                ))}
              </select>
            </label>
            <label className="toolbar-filter">
              <span>Kind</span>
              <select
                value={invoiceKind}
                onChange={(event) => setInvoiceKind(event.target.value)}
              >
                <option value="">All kinds</option>
                {(Object.keys(INVOICE_KIND_LABELS) as InvoiceKind[]).map(
                  (kind) => (
                    <option key={kind} value={kind}>
                      {INVOICE_KIND_LABELS[kind]}
                    </option>
                  ),
                )}
              </select>
            </label>
          </div>
          <CollapsibleCard title="Create invoice" description="Manual invoice — open credit applies automatically; fully covered is marked paid">
            {(tenants?.data ?? []).length === 0 ? (
              <p className="muted-note">
                No tenants exist yet.{' '}
                <Link to="/tenants/new">Create a tenant first</Link> — an
                invoice needs a tenant to bill.
              </p>
            ) : (
              <div className="form-row">
                <label className="inline-field">
                  <span>Tenant *</span>
                <SearchableSelect value={invoiceTenantId} onChange={setInvoiceTenantId} ariaLabel="Invoice tenant" placeholder="Select a tenant" onSearch={(query) => { void api(`/tenants?limit=20${query ? `&search=${encodeURIComponent(query)}` : ''}`).then((r) => readJson<Page<Tenant>>(r)).then((rawPage) => { const page = cleanPage(rawPage); if (!page) return; setTenants((current) => { const keep = (current?.data ?? []).filter((t) => t?.id === invoiceTenantId && !page.data.some((p) => p?.id === t?.id)); return { ...page, data: [...keep, ...page.data] }; }); }).catch((err) => setError(errorMessage(err))); }} options={nonNullRows<Tenant>(tenants?.data).map((tenant) => ({ value: tenant.id, label: `${tenant.name} (${tenant.slug})` }))} />
              </label>
              <label className="inline-field">
                <span>Description *</span>
                <input
                  type="text"
                  value={invoiceDescription}
                  onChange={(event) => setInvoiceDescription(event.target.value)}
                  placeholder="e.g. Setup fee"
                  aria-label="Invoice description"
                />
              </label>
              <label className="inline-field">
                <span>Amount (৳) *</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={invoiceAmount}
                  onChange={(event) => setInvoiceAmount(event.target.value)}
                  aria-label="Invoice amount"
                />
              </label>
              <label className="inline-field">
                <span>Due date</span>
                <input
                  type="date"
                  value={invoiceDueAt}
                  onChange={(event) => setInvoiceDueAt(event.target.value)}
                  aria-label="Invoice due date"
                />
              </label>
              <button
                type="button"
                className="button button--accent"
                onClick={() => void createInvoice()}
                disabled={!!busy || !canWrite || !createInvoiceValid}
                title={
                  createInvoiceValid
                    ? undefined
                    : 'Pick a tenant, a description and an amount first'
                }
              >
                  {busy === 'create-invoice' ? 'Creating…' : 'Create invoice'}
                </button>
              </div>
            )}
          </CollapsibleCard>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Invoices</h2>
              </div>
            </div>
            {invoices && invoices.data.length === 0 ? (
              <EmptyState icon={Receipt} title="No invoices yet"></EmptyState>
            ) : null}
            {invoices && invoices.data.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Tenant</th>
                      <th>Kind</th>
                      <th>Status</th>
                      <th>Total</th>
                      <th>Paid</th>
                      <th>Due</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.data.map((invoice) => (
                      <tr key={invoice.id}>
                        <td className="mono">{invoice.number}</td>
                        <td>
                          {invoice.tenant ? (
                            <Link
                              to="/tenants/$tenantId"
                              params={{ tenantId: invoice.tenant?.id ?? invoice.tenantId }}
                              className="table-link"
                            >
                              {invoice.tenant?.name ?? 'Deleted tenant'}
                            </Link>
                          ) : (
                            '—'
                          )}
                          <span className="sub">{invoice.tenant?.slug}</span>
                        </td>
                        <td>
                          {invoice.kind
                            ? INVOICE_KIND_LABELS[invoice.kind]
                            : '—'}
                        </td>
                        <td>
                          <StatusBadge status={invoiceDisplayStatus(invoice)} />
                        </td>
                        <td>{formatMoney(invoice.total, invoice.currency)}</td>
                        <td>{formatMoney(invoice.paidAmount ?? 0, invoice.currency)}</td>
                        <td>{formatDate(invoice.dueAt)}</td>
                        <td>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => openInvoice(invoice)} aria-label={`Open invoice ${invoice.number}`}
                            disabled={!!busy}
                          >
                            {busy === `invoice:${invoice.id}` ? 'Loading…' : 'Open'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {invoices ? (<Pager page={pageOf('invoices')} totalPages={invoices.meta.totalPages} total={invoices.meta.total} limit={pageLimit} onPage={(page) => setPageOf('invoices', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />) : null}
          </section>
        </>
      ) : null}

      {selectedInvoice && tab === 'invoices' ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>{selectedInvoice.number}</h2>
              <p>
                {selectedInvoice.tenant?.name} ·{' '}
                <StatusBadge status={invoiceDisplayStatus(selectedInvoice)} />
              </p>
            </div>
            <div className="button-row">
              <button
                type="button"
                className="button button--ghost"
                onClick={() => void downloadInvoicePdf(selectedInvoice)}
                disabled={!!busy}
              >
                {busy === `pdf:${selectedInvoice.id}`
                  ? 'Preparing…'
                  : 'Download PDF'}
              </button>
              {canVoidInvoice(selectedInvoice) && canWrite ? (
                <button type="button" className="button button--danger" onClick={() => setConfirmVoid(selectedInvoice)} disabled={!!busy}>Void</button>
              ) : null}
              {canDeleteDraftInvoice(selectedInvoice) && canWrite ? (
                <button type="button" className="button button--danger" onClick={() => setConfirmDeleteDraft(selectedInvoice)} disabled={!!busy}>Delete draft</button>
              ) : null}
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setSelectedInvoice(null)}
              >
                Close
              </button>
            </div>
          </div>
          <dl className="facts">
            <div>
              <dt>Kind</dt>
              <dd>
                {selectedInvoice.kind
                  ? INVOICE_KIND_LABELS[selectedInvoice.kind]
                  : '—'}
                {selectedInvoice.purchase
                  ? ` — ${selectedInvoice.purchase.label}`
                  : ''}
              </dd>
            </div>
            <div>
              <dt>Total</dt>
              <dd>{formatMoney(selectedInvoice.total, selectedInvoice.currency)}</dd>
            </div>
            <div>
              <dt>Paid</dt>
              <dd>
                {formatMoney(
                  selectedInvoice.paidAmount ?? 0,
                  selectedInvoice.currency,
                )}
              </dd>
            </div>
            <div>
              <dt>Credit applied</dt>
              <dd>
                {formatMoney(
                  selectedInvoice.creditAmount ?? 0,
                  selectedInvoice.currency,
                )}
              </dd>
            </div>
            <div>
              <dt>Balance</dt>
              <dd>
{formatMoney(invoiceBalance(selectedInvoice), selectedInvoice.currency)}
              </dd>
            </div>
            <div>
              <dt>Due</dt>
              <dd>{formatDate(selectedInvoice.dueAt)}</dd>
            </div>
            <div>
              <dt>Period</dt>
              <dd>
                {formatDate(selectedInvoice.periodStart)} →{' '}
                {formatDate(selectedInvoice.periodEnd)}
              </dd>
            </div>
          </dl>

          <h3 className="subhead">Lines</h3>
          {nonNullRows(selectedInvoice.lines).length === 0 ? (
            <p className="muted-note">No invoice lines.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Description</th>
                    <th>Qty</th>
                    <th>Unit</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {nonNullRows(selectedInvoice.lines).map((line) => (
                    <tr key={line.id}>
                      <td>{line.description}</td>
                      <td>{line.quantity}</td>
                      <td>{formatMoney(line.unitPrice, selectedInvoice.currency)}</td>
                      <td>{formatMoney(line.amount, selectedInvoice.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <InvoiceTraceSection invoice={selectedInvoice} />

          <h3 className="subhead">Payments</h3>
          {nonNullRows(selectedInvoice.payments).length === 0 ? (
            <p className="muted-note">No payments recorded.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Method</th>
                    <th>Reference</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {nonNullRows(selectedInvoice.payments).map((payment) => (
                    <tr key={payment.id}>
                      <td>{formatDate(payment.receivedAt)}</td>
                      <td>{payment.method?.name ?? '—'}</td>
                      <td className="mono">{payment.reference || '—'}</td>
                      <td>{formatMoney(payment.amount, selectedInvoice.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="subhead">Proofs</h3>
          {nonNullRows(selectedInvoice.proofs).length === 0 ? (
            <p className="muted-note">No proofs attached.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Transaction</th>
                    <th>Method</th>
                    <th>Status</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {nonNullRows(selectedInvoice.proofs).map((proof) => (
                    <tr key={proof.id}>
                      <td className="mono">{proof.transactionId}</td>
                      <td>{proof.method?.name ?? '—'}</td>
                      <td>
                        <StatusBadge status={proof.status} />
                      </td>
                      <td>{formatMoney(proof.amount, selectedInvoice.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <h3 className="subhead">Credit notes</h3>
          {nonNullRows(selectedInvoice.creditNotes).length === 0 ? (
            <p className="muted-note">No credit notes on this invoice.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Created</th>
                    <th>Reason</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {nonNullRows(selectedInvoice.creditNotes).map((note) => (
                    <tr key={note.id}>
                      <td>{formatDate(note.createdAt)}</td>
                      <td>{note.reason}</td>
                      <td>{formatMoney(note.amount, note.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {canRecordPayment(selectedInvoice) && canWrite ? (
            <div className="credit-form">
              <input type="number" min="0.01" step="0.01" max={invoiceBalance(selectedInvoice)} placeholder="Amount" aria-label="Payment amount" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
              <input placeholder="Reference" aria-label="Payment reference" value={payReference} onChange={(e) => setPayReference(e.target.value)} />
              <button type="button" className="button button--accent" onClick={() => void recordPayment()} disabled={!!busy}>{busy === 'record-payment' ? 'Recording…' : 'Record payment'}</button>
              {payError ? <span className="field-error" role="alert">{payError}</span> : null}
            </div>
          ) : null}
          <div className="credit-form">
            <input
              type="number"
              min="0.01"
              step="0.01"
              placeholder="Amount"
              aria-label="Credit amount" max={invoiceBalance(selectedInvoice)}
              value={creditAmount}
              onChange={(event) => setCreditAmount(event.target.value)}
            />
            <input
              placeholder="Reason"
              aria-label="Credit reason"
              value={creditReason}
              onChange={(event) => setCreditReason(event.target.value)}
            />
            <button
              type="button"
              className="button"
              onClick={issueCreditNote}
              disabled={!!busy || !canWrite}
            >
              {busy === 'credit' ? 'Issuing…' : 'Issue credit note'}
            </button>
            {creditError ? <span className="field-error" role="alert">{creditError}</span> : null}
          </div>
        </section>
      ) : null}

      {tab === 'payments' ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>
                Payment ledger
                <InfoTip text="Every recorded payment, newest first." />
              </h2>
            </div>
          </div>
          {payments && payments.data.length === 0 ? (
            <p className="muted-note">No payments recorded.</p>
          ) : null}
          {payments && payments.data.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Tenant</th>
                    <th>Invoice</th>
                    <th>Method</th>
                    <th>Reference</th>
                    <th>Amount</th>
                    <th>Recorded by</th>
                  </tr>
                </thead>
                <tbody>
                  {payments.data.map((payment) => (
                    <tr key={payment.id}>
                      <td>{formatDate(payment.receivedAt)}</td>
                      <td>
                        {payment.tenant ? (
                          <Link
                            to="/tenants/$tenantId"
                            params={{ tenantId: payment.tenant?.id ?? payment.tenantId }}
                            className="table-link"
                          >
                            {payment.tenant?.name ?? 'Deleted tenant'}
                          </Link>
                        ) : (
                          '—'
                        )}
                        <span className="sub">{payment.tenant?.slug}</span>
                      </td>
                      <td className="mono">{payment.invoice?.number ?? '—'}</td>
                      <td>{payment.method?.name ?? '—'}</td>
                      <td className="mono">{payment.reference || '—'}</td>
                      <td>{formatMoney(payment.amount, payment.currency)}</td>
                      <td className="mono">{payment.recordedBy || 'system'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {payments ? (
            <Pager page={pageOf('payments')} totalPages={payments.meta.totalPages} total={payments.meta.total} limit={pageLimit} onPage={(page) => setPageOf('payments', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />
          ) : null}
        </section>
      ) : null}

      {tab === 'subscriptions' ? (
        <section className="card" style={{ overflowX: 'auto', maxWidth: '100%' }}>
          <div className="card-head">
            <div>
              <h2>
                Subscriptions
                <InfoTip text="Plan versions, billing periods and add-ons." />
              </h2>
            </div>
          </div>
          {subscriptions && subscriptions.data.length === 0 ? (
            <EmptyState icon={Receipt} title="No subscriptions yet"></EmptyState>
          ) : null}
          {subscriptions && subscriptions.data.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Tenant</th>
                    <th>Status</th>
                    <th>Current plan</th>
                    <th>Period ends</th>
                    <th>Add-ons</th>
                    <th>Change plan</th>
                  </tr>
                </thead>
                <tbody>
                  {subscriptions.data.map((subscription) => (
                    <tr key={subscription.id}>
                      <td>
                        {subscription.tenant ? (
                          <Link
                            to="/tenants/$tenantId"
                            params={{ tenantId: subscription.tenant?.id ?? subscription.tenantId }}
                            className="table-link"
                          >
                            {subscription.tenant?.name ?? 'Deleted tenant'}
                          </Link>
                        ) : (
                          '—'
                        )}
                        <span className="sub">{subscription.tenant?.slug}</span>
                      </td>
                      <td>
                        <StatusBadge status={subscription.status} />
                      </td>
                      <td>
                        {subscription.planVersion
                          ? `${subscription.planVersion.plan?.name ?? 'Plan'} v${subscription.planVersion.version}`
                          : '—'}
                      </td>
                      <td>{formatDate(subscription.currentPeriodEnd)}</td>
                      <td>
                        {subscriptionAddOnsSummary(subscription.addOns)}
                      </td>
                      <td>
                        <div className="row-action">
                          <select
                            value={
                              planChoices[subscription.id] ??
                              subscription.planVersionId
                            }
                            onChange={(event) =>
                              setPlanChoices((previous) => ({
                                ...previous,
                                [subscription.id]: event.target.value,
                              }))
                            }
                            aria-label={`Plan for ${subscription.tenant?.name ?? subscription.tenantId}`}
                          >
                            {planOptions.map((option) => (
                              <option
                                key={option.version.id}
                                value={option.version.id}
                              >
                                {option.planName} v{option.version.version}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => changeSubscriptionPlan(subscription)}
                            disabled={!!busy || !canWrite}
                          >
                            {busy === `plan:${subscription.id}`
                              ? 'Changing…'
                              : 'Change'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {subscriptions ? (
            <Pager page={pageOf('subscriptions')} totalPages={subscriptions.meta.totalPages} total={subscriptions.meta.total} limit={pageLimit} onPage={(page) => setPageOf('subscriptions', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />
          ) : null}
        </section>
      ) : null}

      {tab === 'requests' ? (
        <>
          <div className="toolbar">
            <label className="toolbar-filter">
              <span>Status</span>
              <select
                value={requestStatus}
                onChange={(event) => setRequestStatus(event.target.value)}
              >
                <option value="">All requests</option>
                {PLAN_CHANGE_REQUEST_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {formatStatus(status)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Plan requests</h2>
              </div>
            </div>
            {!requests && busy ? <Skeleton /> : null}
            {requests && requests.length === 0 ? (
              <p className="muted-note">No requests in this state.</p>
            ) : null}
            {requests && requests.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Requested</th>
                      <th>Tenant</th>
                      <th>Plan change</th>
                      <th>Add-ons to keep</th>
                      <th>Note</th>
                      <th>Status</th>
                      <th>Decided</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {requests.map((request) => (
                      <tr key={request.id}>
                        <td>{formatDate(request.createdAt)}</td>
                        <td>
                          <Link
                            to="/tenants/$tenantId"
                            params={{ tenantId: request.tenant?.id ?? request.tenantId }}
                            className="table-link"
                          >
                            {request.tenant?.name ?? 'Deleted tenant'}
                          </Link>
                          <span className="sub">{request.tenant?.slug ?? ''}</span>
                        </td>
                        <td>{planChangeSummary(request)}</td>
                        <td>
                          {requestedAddOnsSummary(request, formatMoney)}
                        </td>
                        <td>{request.note || '—'}</td>
                        <td>
                          <StatusBadge status={request.status} />
                        </td>
                        <td>
                          {request.status === 'PENDING'
                            ? '—'
                            : formatDate(request.decidedAt)}
                          {request.rejectionReason ? (
                            <span className="sub">
                              {request.rejectionReason}
                            </span>
                          ) : null}
                        </td>
                        <td>
                          {request.status === 'PENDING' &&
                          canDecideRequests ? (
                            <div className="row-action">
                              <button
                                type="button"
                                className="button button--accent"
                                onClick={() => {
                                  setApplyEffectiveAt('immediate');
                                  setConfirmApply(request);
                                  setNotice(null);
                                }}
                                disabled={!!busy}
                              >
                                {busy === `apply-request:${request.id}`
                                  ? 'Applying…'
                                  : 'Apply'}
                              </button>
                              <button
                                type="button"
                                className="button button--danger"
                                onClick={() => {
                                  setRequestRejectReason('');
                                  setConfirmRejectRequest(request);
                                  setNotice(null);
                                }}
                                disabled={!!busy}
                              >
                                {busy === `reject-request:${request.id}`
                                  ? 'Rejecting…'
                                  : 'Reject'}
                              </button>
                            </div>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>
        </>
      ) : null}

      {tab === 'credits' ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>
                Credit notes
                <InfoTip text="Credits issued against tenant invoices." />
              </h2>
            </div>
          </div>
          {!creditNotes && busy ? <TableSkeleton /> : null}
          {creditNotes && creditNotes.data.length === 0 ? (
            <EmptyState icon={Receipt} title="No credit notes yet">
              <p>
                Credit notes are issued against an invoice — open an
                invoice to issue one.
              </p>
              <button
                type="button"
                className="button button--accent"
                onClick={() => setTab('invoices')}
              >
                Go to invoices
              </button>
            </EmptyState>
          ) : null}
          {creditNotes && creditNotes.data.length > 0 ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Created</th>
                    <th>Tenant</th>
                    <th>Invoice</th>
                    <th>Reason</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {creditNotes.data.map((note) => (
                    <tr key={note.id}>
                      <td>{formatDate(note.createdAt)}</td>
                      <td>
                        {note.tenant ? (
                          <Link
                            to="/tenants/$tenantId"
                            params={{ tenantId: note.tenant?.id ?? note.tenantId }}
                            className="table-link"
                          >
                            {note.tenant?.name ?? 'Deleted tenant'}
                          </Link>
                        ) : (
                          '—'
                        )}
                        <span className="sub">{note.tenant?.slug}</span>
                      </td>
                      <td className="mono">
                        {note.appliedInvoice?.number ?? '—'}
                      </td>
                      <td>{note.reason}</td>
                      <td>{formatMoney(note.amount, note.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {creditNotes ? (
            <Pager page={pageOf('credits')} totalPages={creditNotes.meta.totalPages} total={creditNotes.meta.total} limit={pageLimit} onPage={(page) => setPageOf('credits', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />
          ) : null}
        </section>
      ) : null}

      {tab === 'coupons' ? (
        <>
          <CollapsibleCard title="New coupon" description="Codes are stored uppercase and can be plan-scoped later" open={couponFormOpen} onOpenChange={setCouponFormOpen}>
            <div className="coupon-form">
              <label className="inline-field">
                <span>Code *</span>
                <input
                  value={couponCode}
                  onChange={(event) => setCouponCode(event.target.value)}
                  placeholder="SAVE10"
                  aria-label="Coupon code"
                />
              </label>
              <label className="inline-field">
                <span>Type</span>
                <select
                  value={couponType}
                  onChange={(event) =>
                    setCouponType(event.target.value as 'PERCENT' | 'FIXED')
                  }
                  aria-label="Coupon type"
                >
                  <option value="PERCENT">Percent</option>
                  <option value="FIXED">Fixed</option>
                </select>
              </label>
              <label className="inline-field">
                <span>Value *</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={couponValue}
                  onChange={(event) => setCouponValue(event.target.value)}
                  aria-label="Coupon value"
                  max={couponType === 'PERCENT' ? 100 : undefined}
                />
                {couponValue && couponValueError(couponType, couponValue) ? (<span className="field-error" role="alert">{couponValueError(couponType, couponValue)}</span>) : null}
              </label>
              <label className="inline-field">
                <span>Duration</span>
                <select
                  value={couponDuration}
                  onChange={(event) =>
                    setCouponDuration(
                      event.target.value as 'ONCE' | 'FOREVER' | 'MONTHS',
                    )
                  }
                  aria-label="Coupon duration"
                >
                  <option value="ONCE">Once</option>
                  <option value="FOREVER">Forever</option>
                  <option value="MONTHS">Months</option>
                </select>
              </label>
              {couponDuration === 'MONTHS' ? (
                <label className="inline-field">
                  <span>Months</span>
                  <input
                    type="number"
                    min="1"
                    max="120"
                    value={couponMonths}
                    onChange={(event) => setCouponMonths(event.target.value)}
                    aria-label="Duration months"
                  />
                </label>
              ) : null}
              <details><summary>More options</summary><div className="form-row">
              <label className="inline-field">
                <span>Max uses</span>
                <input
                  type="number"
                  min="1"
                  value={couponMax}
                  onChange={(event) => setCouponMax(event.target.value)}
                  placeholder="Unlimited"
                  aria-label="Max redemptions"
                />
              </label>
              <label className="inline-field">
                <span>Expires</span>
                <input
                  type="date"
                  value={couponExpires}
                  onChange={(event) => setCouponExpires(event.target.value)}
                  aria-label="Coupon expiry"
                />
              </label>
              </div></details>
              <button
                type="button"
                className="button button--accent"
                onClick={createCoupon}
                disabled={!!busy || !canWrite || !couponValid}
                title={couponValid ? undefined : couponType === 'PERCENT' ? 'Enter a code and a value between 0 and 100' : 'Enter a code and a value greater than zero'}
              >
                {busy === 'coupon:create' ? 'Creating…' : 'Create coupon'}
              </button>
            </div>
          </CollapsibleCard>

          <section className="card">
            <div className="card-head">
              <div>
                <h2>Coupons</h2>
              </div>
            </div>
            {coupons && coupons.data.length === 0 ? (
              <EmptyState icon={TicketPercent} title="No coupons yet"></EmptyState>
            ) : null}
            {coupons && coupons.data.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Discount</th>
                      <th>Duration</th>
                      <th>Redeemed</th>
                      <th>Expires</th>
                      <th>Status</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {coupons.data.map((coupon) => (
                      <tr key={coupon.id}>
                        <td className="mono">{coupon.code}</td>
                        <td>
                          {coupon.type === 'PERCENT'
                            ? `${coupon.value}%`
                            : formatMoney(coupon.value)}
                        </td>
                        <td>
                          {coupon.duration === 'MONTHS'
                            ? `${coupon.durationMonths} months`
                            : coupon.duration.toLowerCase()}
                        </td>
                        <td>
                          {coupon.redeemedCount}
                          {coupon.maxRedemptions
                            ? ` / ${coupon.maxRedemptions}`
                            : ''}
                        </td>
                        <td>{formatDate(coupon.expiresAt)}</td>
                        <td>
                          <span
                            className={`badge ${
                              coupon.isActive
                                ? 'badge--accent'
                                : 'badge--muted'
                            }`}
                          >
                            {coupon.isActive ? 'Active' : 'Disabled'}
                          </span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => setConfirmCoupon(coupon)}
                            disabled={!!busy || !canWrite}
                          >
                            {busy === `coupon:${coupon.id}`
                              ? 'Updating…'
                              : coupon.isActive
                                ? 'Disable'
                                : 'Enable'}
                          </button>{' '}
                          <button
                            type="button"
                            className="button button--ghost button--danger"
                            onClick={() => setDeleteCouponTarget(coupon)}
                            disabled={!!busy || !canWrite}
                          >
                            {busy === `coupon-delete:${coupon.id}`
                              ? 'Deleting…'
                              : 'Delete'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>
          {coupons ? (
            <Pager page={pageOf('coupons')} totalPages={coupons.meta.totalPages} total={coupons.meta.total} limit={pageLimit} onPage={(page) => setPageOf('coupons', page)} onLimit={(limit) => { setPageLimit(limit); setPages({}); }} />
          ) : null}
        </>
      ) : null}

      {tab === 'jobs' ? (
        <>
          <section className="card">
            <div className="card-head">
              <div>
                <h2>Billing jobs</h2>
              </div>
              <button
                type="button"
                className="button"
                onClick={() => void runAllJobs()}
                disabled={!!busy || !canWrite}
              >
                {busy === 'job:all' ? 'Running…' : 'Run all jobs'}
              </button>
            </div>
            {!jobs ? (
              <p className="muted-note">Loading job status…</p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Job</th>
                      <th>Last run</th>
                      <th>Last result</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.jobs.map((job) => (
                      <tr key={job.name}>
                        <td className="mono">{job.name}</td>
                        <td>
                          {job.lastRunAt
                            ? formatDateTime(job.lastRunAt)
                            : 'Never'}
                        </td>
                        <td>
                          {Object.entries(job.counts ?? {})
                            .map(([key, value]) => `${key} ${value}`)
                            .join(', ') || '—'}
                          {(job.errors?.length ?? 0) > 0 ? (
                            <span className="sub error-text">{job.errors.join('; ')}</span>
                          ) : null}
                          {job.lastError ? (
                            <span className="sub error-text">
                              {job.lastError}
                            </span>
                          ) : null}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="button button--ghost"
                            onClick={() => void runJob(job.name)}
                            disabled={!!busy || !canWrite}
                          >
                            {busy === `job:${job.name}` ? 'Running…' : 'Run'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {jobs && jobs.history.length > 0 ? (
            <section className="card">
              <div className="card-head"><div><h2>History</h2></div></div>
              <div className="table-wrap" style={{ overflowX: 'auto', maxWidth: '100%' }}>
                <table>
                  <thead><tr><th>Job</th><th>Ran</th><th>Result</th><th>Status</th></tr></thead>
                  <tbody>
                    {jobs.history.map((h, i) => (
                      <tr key={`${h.job}-${h.ranAt ?? i}`}>
                        <td className="mono">{h.job}</td>
                        <td>{h.ranAt ? formatDateTime(h.ranAt) : '—'}</td>
                        <td>{Object.entries(h.counts).map(([k, v]) => `${k} ${v}`).join(', ') || (h.errors.join('; ') || '—')}</td>
                        <td>{h.status ?? (h.errors.length ? 'Error' : 'Done')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      ) : null}

      {tab === 'methods' ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>Payment methods</h2>
            </div>
            <Link to="/settings" className="button">
              Manage in Settings
            </Link>
          </div>
          {methods.length === 0 ? (
            <p className="muted-note">
              No payment methods configured yet. Add one in Settings so
              tenants can pay manually.
            </p>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th>Account</th>
                    <th>QR</th>
                    <th>Visibility</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {methods.map((method) => (
                    <tr key={method.id}>
                      <td>{method.name}</td>
                      <td>{method.type}</td>
                      <td>
                        {method.accountNumber || '—'}
                        {method.accountName ? (
                          <span className="sub">{method.accountName}</span>
                        ) : null}
                      </td>
                      <td>
                        {method.qrMediaUrl ? (
                          <img
                            src={method.qrMediaUrl}
                            alt={`${method.name} QR code`}
                            style={{
                              width: 40,
                              height: 40,
                              objectFit: 'contain',
                              background: '#fff',
                              borderRadius: 4,
                            }}
                          />
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <span
                          className={`badge ${method.visibility === 'ADMIN_ONLY' ? 'badge--neutral' : 'badge--accent'}`}
                        >
                          {method.visibility === 'ADMIN_ONLY'
                            ? 'Admin only'
                            : 'Public'}
                        </span>
                      </td>
                      <td>
                        <span
                          className={`badge ${method.isActive ? 'badge--accent' : 'badge--neutral'}`}
                        >
                          {method.isActive ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {confirmApprove ? (
        <ConfirmDialog
          open
          title="Approve payment proof"
          body={`Approve ${formatMoney(confirmApprove.amount, confirmApprove.invoice?.currency)} for ${confirmApprove.tenant?.name}? This records a payment against invoice ${confirmApprove.invoice?.number}.`}
          confirmLabel="Approve and record payment"
          busy={busy === `approve:${confirmApprove.id}`}
          onConfirm={async () => {
            const proof = confirmApprove;
            setConfirmApprove(null);
            await approveProof(proof);
          }}
          onClose={() => setConfirmApprove(null)}
        />
      ) : null}

      {confirmCoupon ? (
        <ConfirmDialog
          open
          title={confirmCoupon.isActive ? 'Disable coupon' : 'Enable coupon'}
          body={
            confirmCoupon.isActive
              ? `Disable coupon ${confirmCoupon.code}? Tenants will no longer be able to redeem it.`
              : `Enable coupon ${confirmCoupon.code}? Tenants will be able to redeem it again.`
          }
          confirmLabel={confirmCoupon.isActive ? 'Disable coupon' : 'Enable coupon'}
          danger={confirmCoupon.isActive}
          busy={busy === `coupon:${confirmCoupon.id}`}
          onConfirm={async () => {
            const coupon = confirmCoupon;
            setConfirmCoupon(null);
            await toggleCoupon(coupon);
          }}
          onClose={() => setConfirmCoupon(null)}
        />
      ) : null}
      {deleteCouponTarget ? (
        <ConfirmDialog
          open
          title="Delete coupon"
          body={`Delete coupon ${deleteCouponTarget.code} permanently? Tenants will no longer be able to redeem it. Past redemptions stay on their invoices.`}
          confirmLabel="Delete coupon"
          danger
          busy={busy === `coupon-delete:${deleteCouponTarget.id}`}
          onConfirm={() => {
            const coupon = deleteCouponTarget;
            setDeleteCouponTarget(null);
            void deleteCoupon(coupon);
          }}
          onClose={() => setDeleteCouponTarget(null)}
        />
      ) : null}

      {confirmApply ? (
        <ConfirmDialog
          open
          title="Apply plan change"
          body={
            <>
              <p>
                Move {confirmApply.tenant?.name ?? 'Deleted tenant'} from{' '}
                {confirmApply.tenant?.currentPlanName ?? 'no plan'} to{' '}
                {confirmApply.targetPlanName}? This runs the same plan
                change as the operator flow.
              </p>
              {confirmApply.requestedAddOnIds !== null &&
              confirmApply.requestedAddOnIds !== undefined ? (
                <p>
                  Add-ons: {requestedAddOnsSummary(confirmApply, formatMoney)}.
                  Kept trial add-ons become billable; dropped ones end now.
                </p>
              ) : (
                <p>
                  No add-on choice — the tenant&apos;s trial add-ons stay
                  as they are.
                </p>
              )}
              <label className="inline-field">
                <span>Effective</span>
                <select
                  value={applyEffectiveAt}
                  onChange={(event) =>
                    setApplyEffectiveAt(
                      event.target.value as PlanChangeEffectiveAt,
                    )
                  }
                  aria-label="When the plan change takes effect"
                >
                  {(
                    Object.keys(EFFECTIVE_AT_LABELS) as PlanChangeEffectiveAt[]
                  ).map((value) => (
                    <option key={value} value={value}>
                      {EFFECTIVE_AT_LABELS[value]}
                    </option>
                  ))}
                </select>
              </label>
            </>
          }
          confirmLabel="Apply plan change"
          busy={busy === `apply-request:${confirmApply.id}`}
          onConfirm={async () => {
            const request = confirmApply;
            const effectiveAt = applyEffectiveAt;
            setConfirmApply(null);
            await applyPlanChangeRequest(request, effectiveAt);
          }}
          onClose={() => setConfirmApply(null)}
        />
      ) : null}

      {confirmRejectRequest ? (
        <ConfirmDialog
          open
          title="Reject plan change"
          body={
            <>
              <p>
                Reject {confirmRejectRequest.tenant?.name ?? 'Deleted tenant'}&rsquo;s request to
                move to {confirmRejectRequest.targetPlanName}? The tenant
                will see the reason.
              </p>
              <label className="inline-field">
                <span>Reason</span>
                <input
                  value={requestRejectReason}
                  onChange={(event) =>
                    setRequestRejectReason(event.target.value)
                  }
                  placeholder="Rejection reason"
                  aria-label="Rejection reason"
                />
              </label>
            </>
          }
          confirmLabel="Reject request"
          danger
          busy={busy === `reject-request:${confirmRejectRequest.id}`}
          onConfirm={async () => {
            if (!isValidRejectionReason(requestRejectReason)) {
              setError('Enter a rejection reason (at least 3 characters).');
              return;
            }
            const request = confirmRejectRequest;
            setConfirmRejectRequest(null);
            await rejectPlanChangeRequest(request);
          }}
          onClose={() => setConfirmRejectRequest(null)}
        />
      ) : null}
      {confirmVoid ? (
        <ConfirmDialog open title={`Void ${confirmVoid.number}?`} body="The invoice stops being collectable." confirmLabel="Void invoice" danger busy={busy === `void:${confirmVoid.id}`} onConfirm={() => void voidInvoice(confirmVoid)} onClose={() => setConfirmVoid(null)} />
      ) : null}
      {confirmDeleteDraft ? (
        <ConfirmDialog open title={`Delete draft ${confirmDeleteDraft.number}?`} body="The draft is removed." confirmLabel="Delete draft" danger busy={busy === `delete-draft:${confirmDeleteDraft.id}`} onConfirm={() => void deleteDraftInvoice(confirmDeleteDraft)} onClose={() => setConfirmDeleteDraft(null)} />
      ) : null}
    </>
  );
}
