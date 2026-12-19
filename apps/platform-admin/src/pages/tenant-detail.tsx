import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Banknote, Receipt } from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import {
  formatDate,
  formatDateTime,
  formatMoney,
  planLabel,
  formatStatus,
} from '../lib/format';
import {
  barWidth,
  formatLimit,
  formatUsagePercent,
  usageTone,
} from '../lib/usage';
import type {
  AuditLogEntry,
  Page,
  Plan,
  PlanVersion,
  SubscriptionAddOn,
  Tenant,
  TenantUsage,
  UsageMetricRow,
} from '../types';
import {
  CollapsibleCard,
  ConfirmDialog,
  ErrorNote,
  SearchableSelect,
  Skeleton,
  StatusBadge,
} from '../components/ui';
import { TenantEmailBalanceCard } from './tenant-email-balance';
import { TenantMediaRetentionCard } from './tenant-media-retention';
import { TenantPricingCard } from './tenant-pricing';
import { TenantSmsBalanceCard } from './tenant-sms-balance';
import { TenantTrustedPostpaidCard } from './tenant-trusted-postpaid';

type ConfirmKind =
  | 'impersonate'
  | 'delete'
  | 'suspend'
  | 'cancel'
  | 'plan'
  | 'unbind'
  | null;

const EXTERNAL_STORE_PROVIDERS: Record<string, string> = {
  WOOCOMMERCE: 'WooCommerce',
  SHOPIFY: 'Shopify',
  CUSTOM: 'Custom bridge',
};

function providerLabel(provider: string): string {
  return EXTERNAL_STORE_PROVIDERS[provider] ?? formatStatus(provider);
}

interface PlanOption {
  version: PlanVersion;
  planName: string;
}

function filenameFrom(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="?([^";]+)"?/i.exec(header);
  return match?.[1] ?? null;
}

export function TenantDetailPage() {
  const { tenantId } = useParams({ from: '/tenants/$tenantId' });
  const { api } = useAuth();
  const navigate = useNavigate();
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [plans, setPlans] = useState<PlanOption[]>([]);
  const [planVersionId, setPlanVersionId] = useState('');
  const [planEffectiveAt, setPlanEffectiveAt] = useState<'immediate' | 'next_period'>('immediate');
  const [cancelAtPeriodEnd, setCancelAtPeriodEnd] = useState(true);
  const [days, setDays] = useState('14');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [impersonationUrl, setImpersonationUrl] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [usage, setUsage] = useState<TenantUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageBusy, setUsageBusy] = useState<string | null>(null);
  const [usageReload, setUsageReload] = useState(0);
  const [confirm, setConfirm] = useState<ConfirmKind>(null);
  const [repairPassword, setRepairPassword] = useState('');
  const [unbindStoreId, setUnbindStoreId] = useState<string | null>(null);
  const [overrideInputs, setOverrideInputs] = useState<
    Record<string, string>
  >({});
  const [usageNotice, setUsageNotice] = useState<string | null>(null);
  const [attachedAddOns, setAttachedAddOns] = useState<SubscriptionAddOn[]>(
    [],
  );
  type TabKey = 'overview' | 'billing' | 'addons' | 'usage' | 'domains' | 'activity';
  const [tab, setTabState] = useState<TabKey>(() => {
    const hash = typeof window !== 'undefined' ? window.location.hash.slice(1) : '';
    return (['overview','billing','addons','usage','domains','activity'] as const).includes(hash as TabKey)
      ? (hash as TabKey) : 'overview';
  });
  const setTab = (next: TabKey) => {
    setTabState(next);
    if (typeof window !== 'undefined') window.history.replaceState(null, '', `#${next}`);
  };
  const [activity, setActivity] = useState<AuditLogEntry[]>([]);
  const [activityState, setActivityState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle');
  const [addOnsLoading, setAddOnsLoading] = useState(true);
  const [addOnsError, setAddOnsError] = useState<string | null>(null);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [activityPage, setActivityPage] = useState(1);
  const [activityTotal, setActivityTotal] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api(`/tenants/${tenantId}`)
      .then((response) => readJson<Tenant>(response))
      .then((result) => {
        if (!cancelled) {
          setTenant(result);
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
  }, [api, tenantId, refresh]);

  // Attached add-ons (trial-end design 2026-11-22): the tenant detail
  // payload does not include them, so they load from the add-ons
  // endpoint. Reloads with the tenant after any action (confirm).
  useEffect(() => {
    let cancelled = false;
    setAddOnsLoading(true);
    api(`/tenants/${tenantId}/add-ons`)
      .then((response) => readJson<SubscriptionAddOn[]>(response))
      .then((result) => {
        if (!cancelled) { setAttachedAddOns(result); setAddOnsError(null); }
      })
      .catch((err) => {
        if (!cancelled) setAddOnsError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setAddOnsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, refresh]);

  useEffect(() => {
    let cancelled = false;
    api('/plans')
      .then((response) => readJson<Plan[]>(response))
      .then((result) => {
        if (cancelled) return;
        const options = result
          .flatMap((plan) =>
            plan.versions
              .filter((version) => !version.archivedAt)
              .map((version) => ({ version, planName: plan.name })),
          )
          .sort((a, b) =>
            `${a.planName} v${a.version.version}`.localeCompare(
              `${b.planName} v${b.version.version}`,
            ),
          );
        setPlans(options);
      })
      .catch((err) => { if (!cancelled) setPlansError(errorMessage(err)); });
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    const current =
      tenant?.subscription?.planVersion ?? tenant?.planVersion ?? null;
    if (current) setPlanVersionId((prev) => (prev && plans.some((o) => o.version.id === prev) && prev !== current.id && refresh === 0 ? prev : current.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant?.subscription?.planVersion?.id, tenant?.planVersion?.id]);

  useEffect(() => {
    let cancelled = false;
    setUsageLoading(true);
    api(`/usage/tenants/${tenantId}?days=14`)
      .then((response) => readJson<TenantUsage>(response))
      .then((result) => {
        if (cancelled) return;
        setUsage(result);
        setUsageError(null);
        setOverrideInputs(
          Object.fromEntries(
            result.metrics.map((metric) => [
              metric.key,
              metric.override === null ? '' : String(metric.override),
            ]),
          ),
        );
      })
      .catch((err) => {
        if (!cancelled) setUsageError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, usageReload]);

  useEffect(() => {
    if (tab !== 'activity') return;
    let cancelled = false;
    setActivityState('loading');
    api(`/audit?tenantId=${encodeURIComponent(tenantId)}&page=${activityPage}&limit=30`)
      .then((response) => readJson<Page<AuditLogEntry>>(response))
      .then((result) => {
        if (cancelled) return;
        setActivity((prev) => activityPage === 1 ? result.data : [...prev, ...result.data]);
        setActivityTotal(result.meta?.total ?? result.data.length);
        setActivityState('ready');
      })
      .catch(() => {
        if (!cancelled) setActivityState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [api, tab, tenantId, activityPage, refresh]);

  async function runAction(
    key: string,
    action: () => Promise<void>,
    success: string,
  ) {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    setImpersonationUrl(null);
    setActionError(null);
    try {
      await action();
      setNotice(success);
      setRefresh((value) => value + 1);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function applyUsage(result: TenantUsage) {
    setUsage(result);
    setOverrideInputs(
      Object.fromEntries(
        result.metrics.map((metric) => [
          metric.key,
          metric.override === null ? '' : String(metric.override),
        ]),
      ),
    );
  }

  async function refreshUsage() {
    if (usageBusy) return;
    setUsageBusy('refresh');
    setUsageError(null);
    setUsageNotice(null);
    try {
      const response = await api(`/usage/tenants/${tenantId}/refresh`, {
        method: 'POST',
      });
      applyUsage(await readJson<TenantUsage>(response));
      setUsageNotice('Live usage collected and snapshotted.');
    } catch (err) {
      setUsageError(errorMessage(err));
    } finally {
      setUsageBusy(null);
    }
  }

  async function saveOverride(metric: UsageMetricRow) {
    if (usageBusy) return;
    const raw = (overrideInputs[metric.key] ?? '').trim();
    const value = Number(raw);
    if (
      raw === '' ||
      !Number.isFinite(value) ||
      value < 0 ||
      !Number.isInteger(value)
    ) {
      setUsageError('An override must be a whole number of 0 or more.');
      return;
    }

    setUsageBusy(`save:${metric.key}`);
    setUsageError(null);
    setUsageNotice(null);
    try {
      const response = await api(
        `/usage/tenants/${tenantId}/overrides/${metric.key}`,
        {
          method: 'PUT',
          body: JSON.stringify({ value }),
        },
      );
      const result = await readJson<{
        override: unknown;
        refresh: { ok: boolean; error?: string };
      }>(response);
      setUsageNotice(
        result.refresh.ok
          ? `${metric.label} override saved. The tenant registry was refreshed immediately.`
          : `${metric.label} override saved. Immediate tenant refresh failed (${result.refresh.error}); it applies on the next 60s registry poll.`,
      );
      setUsageReload((current) => current + 1);
    } catch (err) {
      setUsageError(errorMessage(err));
    } finally {
      setUsageBusy(null);
    }
  }

  async function clearOverride(metric: UsageMetricRow) {
    if (usageBusy) return;
    setUsageBusy(`clear:${metric.key}`);
    setUsageError(null);
    setUsageNotice(null);
    try {
      const response = await api(
        `/usage/tenants/${tenantId}/overrides/${metric.key}`,
        { method: 'DELETE' },
      );
      const result = await readJson<{
        cleared: boolean;
        refresh: { ok: boolean; error?: string };
      }>(response);
      setUsageNotice(
        result.refresh.ok
          ? `${metric.label} override cleared; the plan value applies again.`
          : `${metric.label} override cleared. Immediate tenant refresh failed (${result.refresh.error}); it applies on the next 60s registry poll.`,
      );
      setUsageReload((current) => current + 1);
    } catch (err) {
      setUsageError(errorMessage(err));
    } finally {
      setUsageBusy(null);
    }
  }

  async function changePlan() {
    if (!planVersionId) return;
    await runAction(
      'plan',
      async () => {
        const response = await api(`/tenants/${tenantId}/change-plan`, {
          method: 'POST',
          body: JSON.stringify({ planVersionId, effectiveAt: planEffectiveAt }),
        });
        await readJson<unknown>(response);
      },
      planEffectiveAt === 'next_period'
        ? 'Plan change scheduled for the next billing period.'
        : 'Plan changed and the entitlement snapshot was refreshed.',
    );
  }

  async function cancelTenant() {
    await runAction(
      'cancel',
      async () => {
        const response = await api(`/tenants/${tenantId}/cancel`, {
          method: 'POST',
          body: JSON.stringify({ atPeriodEnd: cancelAtPeriodEnd }),
        });
        await readJson<unknown>(response);
      },
      cancelAtPeriodEnd
        ? 'Subscription cancels at the end of the current period.'
        : 'Subscription cancelled immediately.',
    );
  }

  async function extendTrial() {
    const value = Number(days);
    if (!Number.isFinite(value) || value < 1 || value > 365) {
      setActionError('Trial extension must be between 1 and 365 days.');
      return;
    }
    await runAction(
      'trial',
      async () => {
        const response = await api(`/tenants/${tenantId}/extend-trial`, {
          method: 'POST',
          body: JSON.stringify({ days: Math.floor(value) }),
        });
        await readJson<unknown>(response);
      },
      'Trial extended.',
    );
  }

  async function toggleSuspension() {
    if (!tenant) return;
    const next = tenant.status === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
    await runAction(
      'status',
      async () => {
        const response = await api(`/tenants/${tenantId}/status`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: next,
            reason: 'Changed from the SaaS console',
          }),
        });
        await readJson<unknown>(response);
      },
      next === 'SUSPENDED' ? 'Tenant suspended.' : 'Tenant reactivated.',
    );
  }

  async function restoreTenant() {
    await runAction(
      'restore',
      async () => {
        const response = await api(`/tenants/${tenantId}/restore`, {
          method: 'POST',
        });
        await readJson<unknown>(response);
      },
      'Tenant restored.',
    );
  }

  async function resetOwnerPassword() {
    if (!tenant) return;
    await runAction(
      'reset',
      async () => {
        const response = await api(
          `/tenants/${tenantId}/reset-owner-password`,
          { method: 'POST' },
        );
        await readJson<unknown>(response);
      },
      `Reset code sent to ${tenant.ownerEmail}.`,
    );
  }

  async function repairOwner() {
    await runAction(
      'repair-owner',
      async () => {
        const response = await api(`/tenants/${tenantId}/repair-owner`, {
          method: 'POST',
          body: JSON.stringify(
            repairPassword ? { ownerPassword: repairPassword } : {},
          ),
        });
        await readJson<unknown>(response);
        setRepairPassword('');
      },
      'Owner access repaired. The owner can sign in now.',
    );
  }

  async function retryProvisioning() {
    await runAction(
      'provision',
      async () => {
        const response = await api(`/tenants/${tenantId}/provisioning/retry`, {
          method: 'POST',
        });
        await readJson<unknown>(response);
      },
      'Provisioning retried.',
    );
  }

  async function impersonateTenant() {
    if (!tenant) return;
    setBusy('impersonate');
    setNotice(null);
    setImpersonationUrl(null);
    setActionError(null);
    try {
      const response = await api(`/tenants/${tenantId}/impersonate`, {
        method: 'POST',
      });
      const data = await readJson<{ url: string }>(response);
      const popup = window.open(data.url, '_blank');
      if (popup) popup.opener = null;
      setNotice(
        'Impersonation link issued for 15 minutes. It can be used once.',
      );
      setImpersonationUrl(data.url);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function exportTenant() {
    if (!tenant) return;
    await runAction(
      'export',
      async () => {
        const response = await api(`/tenants/${tenantId}/export`);
        if (!response.ok) {
          await readJson<unknown>(response);
          return;
        }
        const blob = await response.blob();
        const filename =
          filenameFrom(response.headers.get('content-disposition')) ||
          `${tenant.slug}-export.json`;
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        URL.revokeObjectURL(url);
      },
      'Export downloaded.',
    );
  }

  async function deleteTenant() {
    if (!tenant) return;
    await runAction(
      'delete',
      async () => {
        const response = await api(`/tenants/${tenantId}`, {
          method: 'DELETE',
        });
        await readJson<unknown>(response);
        await navigate({ to: '/tenants' });
      },
      'Tenant soft-deleted.',
    );
  }

  async function forceUnbindExternalStore(storeId: string) {
    await runAction(
      `unbind:${storeId}`,
      async () => {
        const response = await api(
          `/tenants/${tenantId}/external-stores/${storeId}/unbind`,
          { method: 'POST' },
        );
        await readJson<unknown>(response);
      },
      'External store unbound — its identity can now be claimed by another tenant.',
    );
  }

  if (loading && !tenant) return <Skeleton />;
  if (error && !tenant) return (
    <section className="card"><ErrorNote message={error} />
      <button type="button" className="button" onClick={() => setRefresh((v) => v + 1)}>Try again</button>
    </section>);
  if (!tenant) return null;

  const version = tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
  const deleted = tenant.status === 'DELETED';
  const provisioningJob = tenant.provisioningJobs?.[0];
  const selectedPlan = plans.find(
    (option) => option.version.id === planVersionId,
  );
  const currentPlanName =
    plans.find((option) => option.version.id === version?.id)?.planName ??
    null;
  const nextBill =
    tenant.subscription?.currentPeriodEnd ?? tenant.currentPeriodEnd ?? null;
  const openInvoices = (tenant.invoices ?? []).filter(
    (invoice) =>
      !['PAID', 'VOID', 'CANCELLED'].includes(invoice.status.toUpperCase()),
  );
  const amountDue = openInvoices.reduce(
    (sum, invoice) =>
      sum + Number(invoice.remaining ?? invoice.total ?? 0),
    0,
  );
  const primaryDomain =
    tenant.domains?.find((domain) => domain.isPrimary) ??
    tenant.domains?.[0] ??
    null;
  const billedAddOns = attachedAddOns.filter(
    (row) => (!row.endedAt || new Date(row.endedAt).getTime() > Date.now()) && !(row.trialGranted && !row.confirmedAt),
  );
  const addOnSubtotal = billedAddOns.reduce((sum, row) => sum + Number(row.addOn?.price ?? 0), 0);
  const addOnCurrency = billedAddOns[0]?.addOn?.currency || 'BDT';
  const attention: Array<{ text: string; tab: TabKey; action: string }> = [];
  if (tenant.status === 'SUSPENDED') attention.push({ text: 'Tenant is suspended — the store is offline.', tab: 'overview', action: 'Review' });
  if (tenant.status === 'PAST_DUE') attention.push({ text: 'Subscription is past due.', tab: 'billing', action: 'Open billing' });
  if (provisioningJob?.status === 'FAILED') attention.push({ text: 'Provisioning failed — retry from the banner above.', tab: 'overview', action: 'Review' });
  if (openInvoices.length > 0)
    attention.push({ text: `${openInvoices.length} open invoice${openInvoices.length === 1 ? '' : 's'} · ${formatMoney(amountDue, openInvoices[0]?.currency || 'BDT')} due.`, tab: 'billing', action: 'Open billing' });
  else if ((tenant._count?.invoices ?? 0) > (tenant._count?.payments ?? 0))
    attention.push({ text: `${tenant._count?.invoices ?? 0} invoice(s), ${tenant._count?.payments ?? 0} payment(s) — check Billing.`, tab: 'billing', action: 'Open billing' });
  if (tenant.trialEndsAt && new Date(tenant.trialEndsAt).getTime() > Date.now() && new Date(tenant.trialEndsAt).getTime() - Date.now() < 3 * 86400000)
    attention.push({ text: `Trial ends ${formatDate(tenant.trialEndsAt)}.`, tab: 'billing', action: 'Open billing' });
  for (const metric of usage?.metrics ?? []) {
    if (metric.over) attention.push({ text: `${metric.label} is over its limit.`, tab: 'usage', action: 'Open usage' });
    else if (metric.warning) attention.push({ text: `${metric.label} is near its limit.`, tab: 'usage', action: 'Open usage' });
  }
  for (const binding of tenant.externalStoreBindings ?? []) {
    if (binding.lastError)
      attention.push({ text: `${providerLabel(binding.provider)} sync error: ${binding.lastError.slice(0, 80)}`, tab: 'domains', action: 'Open stores' });
  }
  if (!tenant.ownerPhone) attention.push({ text: 'Owner phone is missing.', tab: 'overview', action: 'Review' });
  const tabs = [
    ['overview', 'Overview'],
    ['billing', 'Billing'],
    ['addons', 'Add-ons'],
    ['usage', 'Usage & credits'],
    ['domains', 'Domains & stores'],
    ['activity', 'Activity'],
  ] as const;

  async function confirmAction() {
    const kind = confirm;
    const storeId = unbindStoreId;
    setConfirm(null);
    setUnbindStoreId(null);
    if (kind === 'impersonate') await impersonateTenant();
    else if (kind === 'delete') await deleteTenant();
    else if (kind === 'suspend') await toggleSuspension();
    else if (kind === 'cancel') await cancelTenant();
    else if (kind === 'plan') await changePlan();
    else if (kind === 'unbind' && storeId) {
      await forceUnbindExternalStore(storeId);
    }
  }

  const suspending = tenant.status !== 'SUSPENDED';
  const unbindTarget = unbindStoreId
    ? tenant.externalStoreBindings?.find(
        (binding) => binding.storeId === unbindStoreId,
      )
    : undefined;
  const confirmCopy: Record<
    Exclude<ConfirmKind, null>,
    { title: string; body: string; confirmLabel: string; danger: boolean }
  > = {
    impersonate: {
      title: 'Impersonate tenant',
      body: `Sign in to "${tenant.name}" as its owner for 15 minutes? This is audited.`,
      confirmLabel: 'Impersonate',
      danger: false,
    },
    delete: {
      title: 'Soft-delete tenant',
      body: `Soft-delete "${tenant.name}"? Data stays recoverable for 30 days, then the purge job removes it.`,
      confirmLabel: 'Soft-delete',
      danger: true,
    },
    suspend: suspending
      ? {
          title: 'Suspend tenant',
          body: `Suspend "${tenant.name}"? The store stops immediately and the owner is emailed.`,
          confirmLabel: 'Suspend',
          danger: true,
        }
      : {
          title: 'Reactivate tenant',
          body: `Reactivate "${tenant.name}"? The store and its subscription resume.`,
          confirmLabel: 'Reactivate',
          danger: false,
        },
    cancel: {
      title: 'Cancel subscription',
      body: cancelAtPeriodEnd
        ? 'The subscription cancels at the end of the current period; the tenant keeps access until then.'
        : 'Cancels immediately — the tenant loses access now.',
      confirmLabel: 'Cancel subscription',
      danger: true,
    },
    plan: {
      title: 'Change plan',
      body: selectedPlan
        ? planEffectiveAt === 'next_period'
          ? `Switch "${tenant.name}" to ${selectedPlan.planName} v${selectedPlan.version.version} at the next billing period. Nothing changes until renewal.`
          : `Switch "${tenant.name}" to ${selectedPlan.planName} v${selectedPlan.version.version} immediately. Unused paid days become credit and a new billing period starts.`
        : 'Switch the plan for this tenant.',
      confirmLabel: 'Change plan',
      danger: false,
    },
    unbind: {
      title: 'Force-unbind external store',
      body: unbindTarget
        ? `Release the ${providerLabel(unbindTarget.provider)} binding for "${unbindTarget.domainNormalised ?? unbindTarget.providerStoreId ?? unbindTarget.storeId}"? The store's identity becomes claimable by another tenant and its webhooks stop resolving. The tenant's store data is untouched.`
        : 'Release this external-store binding? The store identity becomes claimable by another tenant.',
      confirmLabel: 'Force-unbind',
      danger: true,
    },
  };

  return (
    <>
      <div className="td-sticky">
        <p className="breadcrumb td-breadcrumb">
          <Link to="/tenants">Tenants</Link>
          <span>/</span>
          <span>{tenant.name}</span>
        </p>
        <div className="td-head">
          <div className="td-identity">
            <span className="td-avatar" aria-hidden="true">
              {tenant.name.trim().charAt(0).toUpperCase() || 'T'}
            </span>
            <div>
              <h1>{tenant.name}</h1>
              <p>
                {tenant.slug} · {tenant.ownerEmail}
                {currentPlanName ? ` · ${currentPlanName} ${planLabel(version)}` : ''}
                {nextBill ? ` · Next bill ${formatDate(nextBill)}` : ''}
              </p>
            </div>
            <StatusBadge status={tenant.status} />
          </div>
          <div className="head-actions">
            {primaryDomain ? (
              <a
                className="button button--ghost"
                href={`https://${primaryDomain.host}`}
                target="_blank"
                rel="noreferrer"
              >
                Open store
              </a>
            ) : null}
            <button
              type="button"
              className="button button--ghost"
              onClick={exportTenant}
              disabled={!!busy}
            >
              {busy === 'export' ? 'Exporting…' : 'Export'}
            </button>
            {deleted ? (
              <button
                type="button"
                className="button"
                onClick={restoreTenant}
                disabled={!!busy}
              >
                {busy === 'restore' ? 'Restoring…' : 'Restore'}
              </button>
            ) : (
              <button
                type="button"
                className="button"
                onClick={() => setConfirm('impersonate')}
                disabled={!!busy}
                title="Sign in as the owner for 15 minutes — audited"
              >
                {busy === 'impersonate' ? 'Issuing…' : 'Impersonate'}
              </button>
            )}
            {!deleted ? (
              <details className="td-menu">
                <summary className="button button--ghost" aria-label="More tenant actions">
                  ⋯
                </summary>
                <div className="td-menu-list">
                  <button
                    type="button"
                    onClick={(e) => { e.currentTarget.closest('details')?.removeAttribute('open'); setConfirm('suspend'); }}
                    disabled={!!busy}
                  >
                    {tenant.status === 'SUSPENDED'
                      ? 'Reactivate tenant'
                      : 'Suspend tenant'}
                  </button>
                  <button
                    type="button"
                    className="td-menu-danger"
                    onClick={(e) => { e.currentTarget.closest('details')?.removeAttribute('open'); setConfirm('delete'); }}
                    disabled={!!busy}
                  >
                    Soft-delete tenant
                  </button>
                </div>
              </details>
            ) : null}
          </div>
        </div>
        <nav className="tabs td-tabs" role="tablist" aria-label="Tenant sections">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="tab"
              role="tab"
              aria-selected={tab === key}
              data-active={tab === key}
              onClick={() => setTab(key)}
            >
              {label}
              {key === 'overview' && attention.length > 0 ? (
                <span>{attention.length}</span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>

      {actionError ? <ErrorNote message={actionError} /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
          {impersonationUrl ? (
            <>
              {' '}
              <a href={impersonationUrl} target="_blank" rel="noreferrer">
                Open the impersonated admin
              </a>
              .
            </>
          ) : null}
        </div>
      ) : null}

      {provisioningJob && provisioningJob.status !== 'SUCCEEDED' ? (
        <div
          className={`provision-banner${provisioningJob.status === 'FAILED' ? ' provision-banner--failed' : ''}`}
          role={provisioningJob.status === 'FAILED' ? 'alert' : 'status'}
        >
          <p>
            {provisioningJob.status === 'FAILED'
              ? `Provisioning failed at step "${provisioningJob.step}"${provisioningJob.error ? `: ${provisioningJob.error}` : ''} The store is not live yet — retry to resume.`
              : `Provisioning is ${provisioningJob.status.toLowerCase()} (step: ${provisioningJob.step}). The store becomes live once it succeeds.`}
          </p>
          {provisioningJob.status === 'FAILED' ? (
            <button
              type="button"
              className="button"
              onClick={retryProvisioning}
              disabled={!!busy}
            >
              {busy === 'provision' ? 'Retrying…' : 'Retry provisioning'}
            </button>
          ) : null}
        </div>
      ) : tenant.status === 'PROVISIONING' ? (
        <div className="provision-banner" role="status">
          <p>
            This tenant is still provisioning. The store becomes live once
            provisioning succeeds.
          </p>
        </div>
      ) : null}

      {confirm ? (
        <ConfirmDialog
          open
          title={confirmCopy[confirm].title}
          body={confirmCopy[confirm].body}
          confirmLabel={confirmCopy[confirm].confirmLabel}
          danger={confirmCopy[confirm].danger}
          busy={!!busy}
          onConfirm={confirmAction}
          onClose={() => setConfirm(null)}
        />
      ) : null}

      {tab === 'overview' ? (
        <>
          <dl className="tenant-summary" aria-label="Tenant summary">
            <div>
              <dt>Plan</dt>
              <dd>
                {currentPlanName ? `${currentPlanName} ` : ''}
                {planLabel(version)}
              </dd>
            </div>
            <div>
              <dt>Next bill</dt>
              <dd>{formatDate(nextBill)}</dd>
            </div>
            <div>
              <dt>Amount due</dt>
              <dd>
                {openInvoices.length > 0
                  ? formatMoney(amountDue, openInvoices[0]?.currency || 'BDT')
                  : formatMoney(0, version?.currency || 'BDT')}
              </dd>
            </div>
            <div>
              <dt>Usage</dt>
              <dd>
                {usage
                  ? usage.metrics
                      .filter((metric) => metric.used !== null)
                      .slice()
                      .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))
                      .slice(0, 3)
                      .map(
                        (metric) =>
                          `${metric.label} ${formatLimit(metric.used)}`,
                      )
                      .join(' · ') || 'No counters yet'
                  : '—'}
              </dd>
            </div>
          </dl>
          <section className="card td-attention" aria-label="Needs attention">
            <div className="card-head">
              <div>
                <h2>{attention.length > 0 ? 'Needs attention' : 'Healthy'}</h2>
                <p>
                  {attention.length > 0
                    ? 'The fastest path to what needs a decision.'
                    : 'No open invoice, limit, sync or lifecycle warning right now.'}
                </p>
              </div>
            </div>
            {attention.length > 0 ? (
              <ul className="td-attention-list">
                {attention.map((item) => (
                  <li key={item.text}><span>{item.text}</span>
                    <button type="button" className="button button--ghost button--sm" onClick={() => setTab(item.tab)}>{item.action}</button>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
      <CollapsibleCard title="Operations" description="Plan, trial and owner-access actions — audited on the platform">
        {plansError ? <ErrorNote message={`Plans could not be loaded: ${plansError}`} /> : null}
        <div className="action-grid">
          <div className="action-block">
            <h3>Change plan</h3>
            <p className="muted-note">
              Immediate changes prorate the unused days as credit and start a
              new billing period. Next-period changes apply at renewal.
            </p>
            <SearchableSelect value={planVersionId} onChange={setPlanVersionId} disabled={!!busy} ariaLabel="Plan version" placeholder="Select a plan version" options={plans.map((option) => ({ value: option.version.id, label: `${option.planName} · v${option.version.version} · ${formatMoney(option.version.price, option.version.currency)}` }))} />
            <select
              value={planEffectiveAt}
              onChange={(event) =>
                setPlanEffectiveAt(
                  event.target.value as 'immediate' | 'next_period',
                )
              }
              disabled={!!busy}
              aria-label="When the plan change takes effect"
            >
              <option value="immediate">Effective immediately</option>
              <option value="next_period">Effective next period</option>
            </select>
            <button
              type="button"
              className="button"
              onClick={() => setConfirm('plan')}
              disabled={!!busy || !planVersionId || planVersionId === version?.id}
            >
              {busy === 'plan' ? 'Changing…' : 'Change plan'}
            </button>
          </div>

          <div className="action-block action-block--danger">
            <h3>Cancel subscription</h3>
            <p className="muted-note">
              At period end the tenant keeps access until the period closes.
              Immediate cancellation stops access now.
            </p>
            <select
              value={cancelAtPeriodEnd ? 'period' : 'immediate'}
              onChange={(event) =>
                setCancelAtPeriodEnd(event.target.value === 'period')
              }
              disabled={!!busy}
              aria-label="When the cancellation takes effect"
            >
              <option value="period">Cancel at period end</option>
              <option value="immediate">Cancel immediately</option>
            </select>
            <button
              type="button"
              className="button button--danger"
              onClick={() => setConfirm('cancel')}
              disabled={
                !!busy ||
                !tenant?.subscription ||
                tenant.subscription.status === 'CANCELLED' ||
                tenant.subscription.cancelAtPeriodEnd
              }
            >
              {busy === 'cancel' ? 'Cancelling…' : 'Cancel subscription'}
            </button>
          </div>

          {tenant.status === 'TRIAL' ? (
          <div className="action-block">
            <h3>Extend trial</h3>
            <p className="muted-note">Add days to the current trial window.</p>
            <label className="inline-field">
              <span>Days</span>
              <input
                type="number"
                min={1}
                max={365}
                value={days}
                onChange={(event) => setDays(event.target.value)}
                disabled={!!busy}
              />
            </label>
            <button
              type="button"
              className="button"
              onClick={extendTrial}
              disabled={!!busy}
            >
              {busy === 'trial' ? 'Extending…' : 'Extend trial'}
            </button>
          </div>
          ) : null}

          <div className="action-block">
            <h3>Owner access</h3>
            <p className="muted-note">
              Sends the tenant&apos;s 6-digit reset code to the owner email. No
              password is set from the platform.
            </p>
            <button
              type="button"
              className="button"
              onClick={resetOwnerPassword}
              disabled={!!busy}
            >
              {busy === 'reset' ? 'Sending…' : 'Send password reset'}
            </button>
            <p className="muted-note">
              Owner cannot sign in at all (no account / staff 0)? Repair
              creates the owner account + organization and relinks it.
              Optionally set the owner password here.
            </p>
            <label className="inline-field"><span>Owner password (optional)</span>
            <input
              type="password"
              value={repairPassword}
              onChange={(event) => setRepairPassword(event.target.value)}
              placeholder="Owner password (optional)"
              autoComplete="new-password"
            /></label>
            <button
              type="button"
              className="button"
              onClick={repairOwner}
              disabled={!!busy}
            >
              {busy === 'repair-owner' ? 'Repairing…' : 'Repair owner access'}
            </button>
          </div>

          <div className="action-block action-block--danger">
            <h3>Delete tenant</h3>
            <p className="muted-note">
              Soft-deletes the workspace and stops routing immediately. The
              export/purge window is 30 days.
            </p>
            <button
              type="button"
              className="button button--danger"
              onClick={() => setConfirm('delete')}
              disabled={!!busy || deleted}
            >
              {busy === 'delete' ? 'Deleting…' : 'Soft-delete tenant'}
            </button>
          </div>
        </div>
      </CollapsibleCard>

      <section className="detail-grid">
        <article className="card">
          <h2>Workspace</h2>
          <dl className="facts">
            <div>
              <dt>Tenant ID</dt>
              <dd className="mono">
                {tenant.id}{' '}
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(tenant.id).then(() => {
                      setCopied('id'); window.setTimeout(() => setCopied(null), 2000);
                    }).catch(() => setActionError('Copy failed — select the ID manually.'));
                  }}
                >
                  {copied === 'id' ? 'Copied' : 'Copy'}
                </button>
              </dd>
            </div>
            <div>
              <dt>Store address</dt>
              <dd>{tenant.slug}</dd>
            </div>
            <div>
              <dt>Owner phone</dt>
              <dd>{tenant.ownerPhone || '—'}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDateTime(tenant.createdAt)}</dd>
            </div>
            {tenant.deletedAt ? (<div><dt>Deleted</dt><dd>{formatDateTime(tenant.deletedAt)}</dd></div>) : null}
            <div><dt>Owner email</dt><dd className="td-copy-row">{tenant.ownerEmail}
              <button type="button" className="button button--ghost button--sm" onClick={() => { void navigator.clipboard?.writeText(tenant.ownerEmail).then(() => { setCopied('email'); window.setTimeout(() => setCopied(null), 2000); }).catch(() => setActionError('Copy failed.')); }}>{copied === 'email' ? 'Copied' : 'Copy'}</button>
            </dd></div>
          </dl>
        </article>

        <article className="card">
          <h2>Subscription</h2>
          <dl className="facts">
            <div>
              <dt>Plan</dt>
              <dd>{currentPlanName ? `${currentPlanName} ` : ''}{planLabel(version)}</dd>
            </div>
            <div>
              <dt>Subscription</dt>
              <dd>
                {tenant.subscription?.status ? (
                  <StatusBadge status={tenant.subscription.status} />
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div>
              <dt>Price</dt>
              <dd>{formatMoney(version?.price, version?.currency || 'BDT')}</dd>
            </div>
            {tenant.trialEndsAt ? (<div><dt>Trial ends</dt><dd>{formatDate(tenant.trialEndsAt)}</dd></div>) : null}
            <div>
              <dt>Period ends</dt>
              <dd>
                {formatDate(
                  tenant.subscription?.currentPeriodEnd ??
                    tenant.currentPeriodEnd,
                )}
              </dd>
            </div>
            <div>
              <dt>Features</dt>
              <dd>{version?.features.length ?? 0}</dd>
            </div>
            {tenant.subscription?.pendingPlanVersionId ? (
              <div>
                <dt>Pending plan</dt>
                <dd>
                  Change scheduled for{' '}
                  {formatDate(tenant.subscription.pendingPlanEffectiveAt)}
                </dd>
              </div>
            ) : null}
            {tenant.subscription?.cancelAtPeriodEnd ? (
              <div>
                <dt>Cancels</dt>
                <dd>
                  At period end (
                  {formatDate(tenant.subscription.currentPeriodEnd)})
                </dd>
              </div>
            ) : null}
          </dl>
        </article>
      </section>

        </>
      ) : null}
      {tab === 'addons' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Add-ons</h2>
            <p>
              Attached subtotal{' '}
              <strong>{formatMoney(addOnSubtotal, addOnCurrency)}/month billed</strong>.
              Trial add-ons are free during the trial and are never billed
              until the tenant confirms them at conversion — or you
              confirm one here. Ended rows are history only.
            </p>
          </div>
        </div>
        {addOnsError ? <ErrorNote message={`Add-ons could not be loaded: ${addOnsError}`} /> : null}
        {addOnsLoading ? (
          <Skeleton />
        ) : attachedAddOns.length === 0 && !addOnsError ? (
          <p className="muted-note">No add-ons attached.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Add-on</th>
                  <th className="td-num">Monthly price</th>
                  <th>Status</th>
                  <th>Since</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {attachedAddOns.map((row) => {
                  const ended = row.endedAt
                    ? new Date(row.endedAt).getTime() <= Date.now()
                    : false;
                  const unconfirmedTrial =
                    row.trialGranted && !row.confirmedAt;
                  return (
                    <tr key={row.id}>
                      <td>{row.addOn?.name ?? row.addOnId}</td>
                      <td>
                        {row.addOn
                          ? formatMoney(row.addOn.price, row.addOn.currency)
                          : '—'}
                      </td>
                      <td>
                        {ended ? (
                          <span className="badge badge--neutral">Ended</span>
                        ) : unconfirmedTrial ? (
                          <span className="badge badge--warning">
                            Trial — not billed
                          </span>
                        ) : row.trialGranted ? (
                          <span className="badge badge--accent">
                            Trial — confirmed
                          </span>
                        ) : (
                          <span className="badge badge--neutral">
                            Attached
                          </span>
                        )}
                      </td>
                      <td>{formatDate(row.startedAt)}</td>
                      <td>
                        {!ended && unconfirmedTrial ? (
                          <button
                            type="button"
                            className="button button--ghost"
                            disabled={!!busy}
                            onClick={() =>
                              void runAction(
                                `confirm-addon:${row.addOnId}`,
                                async () => {
                                  await api(
                                    `/tenants/${tenantId}/add-ons/${row.addOnId}/confirm`,
                                    { method: 'POST' },
                                  ).then((r) => readJson(r));
                                },
                                `${row.addOn?.name ?? 'Add-on'} confirmed — it bills from the next renewal.`,
                              )
                            }
                          >
                            {busy === `confirm-addon:${row.addOnId}`
                              ? 'Confirming…'
                              : 'Confirm'}
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

        </>
      ) : null}
      {tab === 'domains' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Domains</h2>
            <p>Main host, redirect aliases and verified custom hosts.</p>
          </div>
        </div>
        {tenant.domains && tenant.domains.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Host</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>TLS</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {tenant.domains.map((domain) => (
                  <tr key={domain.id}>
                    <td className="mono"><a href={`https://${domain.host}`} target="_blank" rel="noreferrer">{domain.host}</a></td>
                    <td>{formatStatus(domain.type)}</td>
                    <td>
                      <StatusBadge status={domain.status} />
                    </td>
                    <td>
                      {domain.tlsStatus
                        ? formatStatus(domain.tlsStatus)
                        : 'Not issued yet'}
                    </td>
                    <td>{domain.isPrimary ? 'Main' : domain.role === 'REDIRECT' ? `Redirects to ${domain.redirectToHost ?? 'main'}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted-note">No domains recorded.</p>
        )}
      </section>

        </>
      ) : null}
      {tab === 'usage' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Usage &amp; limits</h2>
            <p>
              Counters are collected from the tenant runtime. Overrides apply on
              top of the plan and reach the tenant through its registry refresh.
            </p>
          </div>
          <div className="head-actions">
            <span className="muted-note">
              {usage?.lastCollectedAt
                ? `Last collected ${formatDateTime(usage.lastCollectedAt)}`
                : 'No snapshot yet'}
            </span>
            <button
              type="button"
              className="button button--ghost"
              onClick={refreshUsage}
              disabled={!!usageBusy}
            >
              {usageBusy === 'refresh' ? 'Collecting…' : 'Collect live usage'}
            </button>
          </div>
        </div>
        {usageError ? <ErrorNote message={usageError} /> : null}
        {usageNotice ? (
          <div className="notice notice--success" role="status">
            {usageNotice}
          </div>
        ) : null}
        {usageLoading ? (
          <Skeleton />
        ) : !usage ? (
          <p className="muted-note">
            Usage is unavailable right now.{' '}
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => setUsageReload((value) => value + 1)}
            >
              Try again
            </button>
          </p>
        ) : (
          <div className="table-wrap">
            <table className="usage-detail-table">
              <thead>
                <tr>
                  <th>Limit</th>
                  <th>Plan</th>
                  <th>Override</th>
                  <th>Effective</th>
                  <th>Used</th>
                  <th>Consumption</th><th>14-day trend</th>
                </tr>
              </thead>
              <tbody>
                {usage.metrics.map((metric) => {
                  const tone = usageTone(metric);
                  return (
                    <tr key={metric.key}>
                      <td>{metric.label}</td>
                      <td>{formatLimit(metric.planLimit)}</td>
                      <td>
                        <div className="usage-override-form">
                          <input
                            type="number"
                            min={0}
                            step={1}
                            aria-label={`${metric.label} override`}
                            value={overrideInputs[metric.key] ?? ''}
                            placeholder="—"
                            onChange={(event) =>
                              setOverrideInputs((current) => ({
                                ...current,
                                [metric.key]: event.target.value,
                              }))
                            }
                            disabled={!!usageBusy}
                          />
                          <button
                            type="button"
                            className="button button--ghost button--sm"
                            onClick={() => saveOverride(metric)}
                            disabled={
                              !!usageBusy ||
                              (overrideInputs[metric.key] ?? '').trim() === '' ||
                              (overrideInputs[metric.key] ?? '').trim() ===
                                (metric.override === null
                                  ? ''
                                  : String(metric.override))
                            }
                          >
                            {usageBusy === `save:${metric.key}`
                              ? 'Saving…'
                              : 'Save'}
                          </button>
                          {metric.override !== null ? (
                            <button
                              type="button"
                              className="button button--danger button--sm"
                              onClick={() => clearOverride(metric)}
                              disabled={!!usageBusy}
                            >
                              {usageBusy === `clear:${metric.key}`
                                ? 'Clearing…'
                                : 'Clear'}
                            </button>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <strong>{formatLimit(metric.limit)}</strong>
                      </td>
                      <td>
                        {metric.used === null ? '—' : formatLimit(metric.used)}
                      </td>
                      <td>
                        <div className={`usage-cell usage-cell--${tone}`}>
                          <div className="usage-cell-top">
                            <span className="usage-percent">
                              {formatUsagePercent(metric.percent)}
                            </span>
                            {metric.over ? (
                              <span className="badge badge--danger">Over</span>
                            ) : metric.warning ? (
                              <span className="badge badge--warning">Near</span>
                            ) : null}
                          </div>
                          <span className="usage-bar" aria-hidden>
                            <span
                              style={{ width: `${barWidth(metric.percent)}%` }}
                            />
                          </span>
                        </div>
                      </td>
                      <td>{(() => {
                        const pts = (usage.history?.[metric.key] ?? []).slice(-14);
                        if (pts.length < 2) return <span className="muted-note">—</span>;
                        const max = Math.max(...pts.map((pt) => pt.value), 1);
                        const d = pts.map((pt, i) => `${(i / (pts.length - 1)) * 72},${22 - (pt.value / max) * 20}`).join(' ');
                        return (<svg className="td-spark" width="72" height="24" viewBox="0 0 72 24" role="img" aria-label={`${metric.label} trend, latest ${formatLimit(pts[pts.length-1].value)}`}><polyline points={d} fill="none" stroke="var(--em-accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" /></svg>);
                      })()}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted-note usage-footnote">
          Every override change is audited. Clearing an override restores the
          plan value; a missing plan limit means unlimited.
        </p>
      </section>

      <TenantEmailBalanceCard tenantId={tenantId} />

      <TenantSmsBalanceCard tenantId={tenantId} />

        </>
      ) : null}
      {tab === 'billing' ? (
        <>
      <TenantTrustedPostpaidCard tenantId={tenantId} />

      <TenantMediaRetentionCard
        tenant={tenant}
        onChanged={() => setRefresh((value) => value + 1)}
      />

      <TenantPricingCard tenant={tenant} />

        </>
      ) : null}
      {tab === 'domains' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>External Stores</h2>
            <p>
              Platform bindings for the tenant&apos;s connected WooCommerce,
              Shopify, and custom-bridge stores. A binding claims the store
              identity for this tenant — disconnect keeps it, force-unbind
              releases it. No credentials are ever shown here.
            </p>
          </div>
        </div>
        {!tenant.externalStoreBindings ||
        tenant.externalStoreBindings.length === 0 ? (
          <p className="muted-note">
            No external stores bound. Bindings appear when the tenant connects
            a store from Sales Channels.
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Domain</th>
                  <th>Status</th>
                  <th>Last sync</th>
                  <th>Last error</th>
                  <th>Bound</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {tenant.externalStoreBindings.map((binding) => (
                  <tr key={binding.storeId}>
                    <td>{providerLabel(binding.provider)}</td>
                    <td className="mono">
                      {binding.domainNormalised ??
                        binding.providerStoreId ??
                        '—'}
                    </td>
                    <td>
                      <StatusBadge status={binding.status} />
                    </td>
                    <td>
                      {binding.lastSyncAt
                        ? formatDateTime(binding.lastSyncAt)
                        : '—'}
                    </td>
                    <td>
                      {binding.lastError ? (
                        <span
                          className="muted-note"
                          title={binding.lastError}
                        >
                          {binding.lastError.length > 80
                            ? `${binding.lastError.slice(0, 80)}…`
                            : binding.lastError}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{formatDateTime(binding.createdAt)}</td>
                    <td>
                      <button
                        type="button"
                        className="button button--danger button--sm"
                        disabled={!!busy}
                        onClick={() => {
                          setUnbindStoreId(binding.storeId);
                          setConfirm('unbind');
                        }}
                      >
                        {busy === `unbind:${binding.storeId}`
                          ? 'Unbinding…'
                          : 'Force-unbind'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted-note usage-footnote">
          Last sync and last error are reported by the tenant runtime on sync
          completion; they stay empty until the first sync. A pending binding
          that never completes expires after 10 minutes.
        </p>
      </section>

        </>
      ) : null}
      {tab === 'billing' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Billing footprint</h2>
            <p>
              {openInvoices.length > 0
                ? `${formatMoney(amountDue, openInvoices[0]?.currency || 'BDT')} due across ${openInvoices.length} open invoice(s).`
                : 'No open invoice in the tenant payload.'}{' '}
              <Link to="/billing">Open billing queue</Link>
            </p>
          </div>
        </div>
        {openInvoices.length > 0 ? (
          <ul className="td-invoice-list">
            {openInvoices.slice(0, 5).map((invoice) => (
              <li key={invoice.id}>
                <span>{invoice.number ?? invoice.id} · <StatusBadge status={invoice.status} /></span>
                <span>Due {formatDate(invoice.dueAt)} · <strong>{formatMoney(invoice.remaining ?? invoice.total, invoice.currency)}</strong></span>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="metric-grid metric-grid--compact">
          <div className="metric metric--tint-1">
            <span className="metric-icon" aria-hidden="true">
              <Receipt size={16} strokeWidth={2} />
            </span>
            <span>Invoices</span>
            <strong>{tenant._count?.invoices ?? 0}</strong>
          </div>
          <div className="metric metric--tint-2">
            <span className="metric-icon" aria-hidden="true">
              <Banknote size={16} strokeWidth={2} />
            </span>
            <span>Payments</span>
            <strong>{tenant._count?.payments ?? 0}</strong>
          </div>
        </div>
      </section>
        </>
      ) : null}
      {tab === 'activity' ? (
        <section className="card" aria-label="Tenant activity">
          <div className="card-head">
            <div>
              <h2>Activity</h2>
              <p>Audited platform actions for this tenant, newest first.</p>
            </div>
            <Link className="button button--ghost" to="/audit">
              Full audit log
            </Link>
          </div>
          {activityState === 'loading' || activityState === 'idle' ? (
            <Skeleton />
          ) : activityState === 'error' ? (
            <p className="muted-note">
              Activity could not be loaded.{' '}
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => { setActivityPage(1); setRefresh((v) => v + 1); }}
              >
                Try again
              </button>
            </p>
          ) : activity.length === 0 ? (
            <p className="muted-note">No audited activity for this tenant yet.</p>
          ) : (
            <ol className="td-timeline">
              {activity.map((entry) => (
                <li key={entry.id}>
                  <span className="td-timeline-dot" aria-hidden="true" />
                  <div>
                    <strong>{formatStatus(entry.action)}</strong>
                    <span>
                      {entry.actor?.email ?? entry.actorType}
                      {entry.entity ? ` · ${formatStatus(entry.entity)}` : ''}
                    </span>
                  </div>
                  <time>{formatDateTime(entry.createdAt)}</time>
                </li>
              ))}
            </ol>
          )}
          {activityState === 'ready' && activity.length < activityTotal ? (
            <button type="button" className="button button--ghost" onClick={() => setActivityPage((v) => v + 1)}>
              Load more ({activity.length} of {activityTotal})
            </button>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
