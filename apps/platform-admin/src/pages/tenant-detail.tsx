import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  AlertTriangle,
  Banknote,
  CalendarClock,
  CheckCircle2,
  Gauge,
  HeartPulse,
  Infinity as InfinityIcon,
  Loader2,
  Puzzle,
  Receipt,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../auth';
import { plainActionError, readJson } from '../lib/api';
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
  InfoTip,
  Modal,
  SearchableSelect,
  Skeleton,
  StatusBadge,
} from '../components/ui';
import { addOnCounts, addOnCountsLabel } from '../lib/add-on-counts';
import { typedConfirmMatches } from '../lib/danger-confirm';
import {
  activityLabel,
  actorLabel,
  derivedTenantState,
  isCompTenant,
  tlsSummary,
  tlsTone,
} from './tenant-logic';
const TenantEmailBalanceCard = lazy(() => import('./tenant-email-balance').then((m) => ({ default: m.TenantEmailBalanceCard })));
const TenantMediaRetentionCard = lazy(() => import('./tenant-media-retention').then((m) => ({ default: m.TenantMediaRetentionCard })));
const TenantPricingCard = lazy(() => import('./tenant-pricing').then((m) => ({ default: m.TenantPricingCard })));
const TenantDetailAddOnsSection = lazy(() =>
  import('./tenant-detail-addons-section').then((m) => ({
    default: m.TenantDetailAddOnsSection,
  })),
);
const TenantSmsBalanceCard = lazy(() => import('./tenant-sms-balance').then((m) => ({ default: m.TenantSmsBalanceCard })));
const TenantDetailFeaturesSection = lazy(() =>
  import('./tenant-detail-features-section').then((m) => ({
    default: m.TenantDetailFeaturesSection,
  })),
);
const TenantTrustedPostpaidCard = lazy(() => import('./tenant-trusted-postpaid').then((m) => ({ default: m.TenantTrustedPostpaidCard })));

type TabKey =
  | 'overview'
  | 'billing'
  | 'features'
  | 'addons'
  | 'usage'
  | 'domains'
  | 'activity';

type AttentionTone = 'danger' | 'warning' | 'info';

interface AttentionItem {
  text: string;
  tone: AttentionTone;
  tab?: TabKey;
}

/** Activity action → badge tone: destructive red, granting green,
 *  mutating amber, everything else neutral. */
function actionTone(action: string): string {
  const value = action.toUpperCase();
  if (/DELETE|SUSPEND|CANCEL|REVOKE|FAIL|REMOVE|UNBIND|DISABLE/.test(value)) return 'danger';
  if (/CREATE|APPROVE|ACTIVATE|RESTORE|EXTEND|GRANT|ENABLE|CONFIRM|PAID/.test(value)) return 'success';
  if (/UPDATE|CHANGE|OVERRIDE|RESET|IMPERSONATE|REPAIR|RETRY/.test(value)) return 'warning';
  return 'neutral';
}

type ConfirmKind =
  | 'impersonate'
  | 'delete'
  | 'suspend'
  | 'cancel'
  | 'plan'
  | 'unbind'
  | 'extend'
  | 'comp'
  | 'reset'
  | 'repair'
  | 'owner-email'
  | 'restore'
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
  const { api, session } = useAuth();
  const canWriteFeatures =
    session?.user.role === 'SUPERADMIN' || session?.user.role === 'BILLING';
  const navigate = useNavigate();
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [plans, setPlans] = useState<PlanOption[]>([]);
  const [planVersionId, setPlanVersionId] = useState('');
  const [planEffectiveAt, setPlanEffectiveAt] = useState<'immediate' | 'next_period'>('next_period');
  const [cancelAtPeriodEnd, setCancelAtPeriodEnd] = useState(true);
  const [days, setDays] = useState('14');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [impersonationUrl, setImpersonationUrl] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Export failure is its own dismissible banner: sanitized plain
  // text only, cleared on tab/tenant switch so it never follows the
  // operator around (2026-12-27 P0).
  const [exportError, setExportError] = useState<string | null>(null);
  const [usageConfirm, setUsageConfirm] = useState<{
    metric: UsageMetricRow;
    kind: 'save' | 'clear';
  } | null>(null);
  const [usageUndo, setUsageUndo] = useState<{
    label: string;
    run: () => Promise<void>;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [usage, setUsage] = useState<TenantUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageBusy, setUsageBusy] = useState<string | null>(null);
  const [usageReload, setUsageReload] = useState(0);
  const [confirm, setConfirm] = useState<ConfirmKind>(null);
  const [typedConfirm, setTypedConfirm] = useState('');
  const openConfirm = (kind: ConfirmKind) => {
    setTypedConfirm('');
    setConfirm(kind);
  };
  const [repairPassword, setRepairPassword] = useState('');
  const [correctedOwnerEmail, setCorrectedOwnerEmail] = useState('');
  const [unbindStoreId, setUnbindStoreId] = useState<string | null>(null);
  const [overrideInputs, setOverrideInputs] = useState<
    Record<string, string>
  >({});
  const [usageNotice, setUsageNotice] = useState<string | null>(null);
  const [attachedAddOns, setAttachedAddOns] = useState<SubscriptionAddOn[]>(
    [],
  );
  const [tab, setTab] = useState<TabKey>('overview');

  // Tab switch always lands at the top of the new section. Without the
  // reset, switching from a deep-scrolled Overview to a shorter tab
  // left the viewport mid-page (or clamped past the new content).
  function switchTab(next: TabKey) {
    setMenuOpen(false);
    setExportError(null);
    setActionError(null);
    setNotice(null);
    setImpersonationUrl(null);
    setTab(next);
    requestAnimationFrame(() => {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    });
  }
  const [activity, setActivity] = useState<AuditLogEntry[]>([]);
  const [activityState, setActivityState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('idle');
  // Reload is a counter, never activityState itself: depending on the
  // state the effect sets ('loading') self-cancelled the fetch and
  // left the tab spinning forever.
  const [activityReload, setActivityReload] = useState(0);
  const [activityPage, setActivityPage] = useState(1);
  const [activityTotal, setActivityTotal] = useState(0);
  const [activityLoadingMore, setActivityLoadingMore] = useState(false);
  const [activityMoreError, setActivityMoreError] = useState(false);
  const [activityQuery, setActivityQuery] = useState('');
  const [activityEntity, setActivityEntity] = useState('');
  const [activityEntities, setActivityEntities] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const activityLoadedFor = useRef<string | null>(null);
  const [usageQuery, setUsageQuery] = useState('');
  const [usageStatus, setUsageStatus] = useState<
    'all' | 'over' | 'near' | 'healthy' | 'unlimited' | 'override'
  >('all');
  const [addOnsLoading, setAddOnsLoading] = useState(true);

  // ⋯ menu closes on Escape, outside click, tab switch (above)
  // and route change (tenantId) — it used to stay open over Billing.
  useEffect(() => {
    setMenuOpen(false);
    setExportError(null);
    setActionError(null);
    setNotice(null);
  }, [tenantId]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    const onPointer = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [menuOpen]);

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
        if (!cancelled) setError(plainActionError(err, 'Tenant could not be loaded. Please try again.'));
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
        if (!cancelled) setAttachedAddOns(result);
      })
      .catch(() => {
        if (!cancelled) setAttachedAddOns([]);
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
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    const current =
      tenant?.subscription?.planVersion ?? tenant?.planVersion ?? null;
    if (current && !planVersionId) setPlanVersionId(current.id);
  }, [tenant, planVersionId]);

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
        if (!cancelled) setUsageError(plainActionError(err));
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, usageReload]);

  // Activity: server-side type (entity) + search filters — the
  // /audit API supports action/entity/search (lib/audit.ts), so
  // filtering covers the whole log, not only the loaded 30.
  const [activitySearch, setActivitySearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setActivitySearch(activityQuery.trim()), 400);
    return () => clearTimeout(timer);
  }, [activityQuery]);

  function activityUrl(page: number) {
    const params = new URLSearchParams({
      tenantId,
      page: String(page),
      limit: '30',
    });
    if (activityEntity) params.set('entity', activityEntity);
    if (activitySearch) params.set('search', activitySearch);
    return `/audit?${params.toString()}`;
  }

  useEffect(() => {
    if (tab !== 'activity') return;
    const key = `${tenantId}:${activityReload}:${activityEntity}:${activitySearch}`;
    if (activityLoadedFor.current === key) return;
    let cancelled = false;
    setActivityState('loading');
    setActivityMoreError(false);
    api(activityUrl(1))
      .then((response) => readJson<Page<AuditLogEntry>>(response))
      .then((result) => {
        if (cancelled) return;
        activityLoadedFor.current = key;
        setActivity(result.data);
        setActivityPage(result.meta?.page ?? 1);
        setActivityTotal(result.meta?.total ?? result.data.length);
        setActivityEntities((current) => {
          const seen = new Set(current);
          for (const entry of result.data) {
            if (entry.entity) seen.add(entry.entity);
          }
          return [...seen].sort();
        });
        setActivityState('ready');
      })
      .catch(() => {
        if (!cancelled) setActivityState('error');
      });
    return () => {
      cancelled = true;
    };
    // activityUrl reads the filter state named in the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, tab, tenantId, activityReload, activityEntity, activitySearch]);

  async function loadMoreActivity() {
    if (activityLoadingMore) return;
    setActivityLoadingMore(true);
    setActivityMoreError(false);
    try {
      const nextPage = activityPage + 1;
      const response = await api(activityUrl(nextPage));
      const result = await readJson<Page<AuditLogEntry>>(response);
      setActivity((current) => {
        const seen = new Set(current.map((entry) => entry.id));
        return [...current, ...result.data.filter((entry) => !seen.has(entry.id))];
      });
      setActivityPage(result.meta?.page ?? nextPage);
      setActivityTotal(result.meta?.total ?? activityTotal);
    } catch {
      setActivityMoreError(true);
    } finally {
      setActivityLoadingMore(false);
    }
  }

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
      setActionError(plainActionError(err));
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
      setUsageError(plainActionError(err));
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

    const previousOverride = metric.override;
    setUsageBusy(`save:${metric.key}`);
    setUsageError(null);
    setUsageNotice(null);
    setUsageUndo(null);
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
      setUsageUndo({
        label: 'Undo override',
        run: async () => {
          if (previousOverride === null) {
            await api(`/usage/tenants/${tenantId}/overrides/${metric.key}`, {
              method: 'DELETE',
            }).then((r) => readJson(r));
          } else {
            await api(`/usage/tenants/${tenantId}/overrides/${metric.key}`, {
              method: 'PUT',
              body: JSON.stringify({ value: previousOverride }),
            }).then((r) => readJson(r));
          }
          setUsageNotice(`${metric.label} override restored.`);
          setUsageReload((current) => current + 1);
        },
      });
      setUsageReload((current) => current + 1);
    } catch (err) {
      setUsageError(plainActionError(err));
    } finally {
      setUsageBusy(null);
    }
  }

  async function clearOverride(metric: UsageMetricRow) {
    if (usageBusy) return;
    const previousOverride = metric.override;
    setUsageBusy(`clear:${metric.key}`);
    setUsageError(null);
    setUsageNotice(null);
    setUsageUndo(null);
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
      if (previousOverride !== null) {
        setUsageUndo({
          label: 'Undo clear',
          run: async () => {
            await api(`/usage/tenants/${tenantId}/overrides/${metric.key}`, {
              method: 'PUT',
              body: JSON.stringify({ value: previousOverride }),
            }).then((r) => readJson(r));
            setUsageNotice(`${metric.label} override restored.`);
            setUsageReload((current) => current + 1);
          },
        });
      }
      setUsageReload((current) => current + 1);
    } catch (err) {
      setUsageError(plainActionError(err));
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

  async function compActivate() {
    await runAction(
      'comp',
      async () => {
        const response = await api(`/tenants/${tenantId}/comp-activate`, {
          method: 'POST',
        });
        await readJson<unknown>(response);
      },
      'Comp activated — this tenant no longer expires and is not billed.',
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

  async function correctOwnerEmail() {
    if (!tenant) return;
    const ownerEmail = correctedOwnerEmail.trim().toLowerCase();
    await runAction(
      'owner-email',
      async () => {
        const response = await api(`/tenants/${tenantId}/owner-email`, {
          method: 'PATCH',
          body: JSON.stringify(
            repairPassword ? { ownerEmail, ownerPassword: repairPassword } : { ownerEmail },
          ),
        });
        await readJson<unknown>(response);
        setRepairPassword('');
        setCorrectedOwnerEmail('');
      },
      `Owner email corrected to ${ownerEmail}. The owner signs in with it now.`,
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
      setActionError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function exportTenant() {
    if (!tenant || busy) return;
    setBusy('export');
    setExportError(null);
    setNotice(null);
    try {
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
      setNotice('Export downloaded.');
    } catch (err) {
      // Plain message only — backend internals (encryption key /
      // porting state) never reach the banner.
      setExportError(
        plainActionError(
          err,
          'Export is unavailable right now. Please try again later.',
        ),
      );
    } finally {
      setBusy(null);
    }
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
  if (error) return <ErrorNote message={error} />;
  if (!tenant) return null;

  const version = tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
  const deleted = tenant.status === 'DELETED';
  const provisioningJob = tenant.provisioningJobs?.[0];
  // Backend reclaim threshold (STALE_RUNNING_MS = 10 min): a RUNNING
  // job untouched longer is an orphaned run, retryable like FAILED.
  const provisioningStaleRunning =
    provisioningJob?.status === 'RUNNING' &&
    Date.now() - new Date(provisioningJob.updatedAt).getTime() > 10 * 60 * 1000;
  const provisioningRetryable =
    provisioningJob?.status === 'FAILED' || provisioningStaleRunning;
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
  const liveAddOns = attachedAddOns.filter(
    (row) => !row.endedAt || new Date(row.endedAt).getTime() > Date.now(),
  );
  const billedAddOns = liveAddOns.filter(
    (row) => !(row.trialGranted && !row.confirmedAt),
  );
  const trialAddOns = liveAddOns.filter(
    (row) => row.trialGranted && !row.confirmedAt,
  );
  // One labelled count model for badge/footprint/KPIs (see
  // lib/add-on-counts) — never three unlabelled numbers again.
  const counts = addOnCounts(attachedAddOns);
  const addOnSubtotal = billedAddOns.reduce(
    (sum, row) => sum + Number(row.addOn?.price ?? 0), 0);
  const trialPipeline = trialAddOns.reduce(
    (sum, row) => sum + Number(row.addOn?.price ?? 0), 0);
  // Trial urgency: whole days left, so "ends tomorrow" reads as
  // tomorrow (red) instead of a bare date nobody converts mentally.
  const trialMsLeft = tenant.trialEndsAt
    ? new Date(tenant.trialEndsAt).getTime() - Date.now()
    : null;
  const trialDaysLeft =
    trialMsLeft === null ? null : Math.ceil(trialMsLeft / 86400000);
  // A past trialEndsAt on a converted (non-TRIAL) tenant is history,
  // not urgency; a past date while still TRIAL means expired.
  const trialRelevant =
    trialDaysLeft !== null &&
    (trialDaysLeft >= 0 || tenant.status === 'TRIAL');
  const trialTone: AttentionTone | null = !trialRelevant
    ? null
    : (trialDaysLeft as number) <= 1
      ? 'danger'
      : (trialDaysLeft as number) <= 3
        ? 'warning'
        : null;
  const trialLabel =
    !trialRelevant || trialDaysLeft === null
      ? null
      : trialDaysLeft < 0
        ? `Trial ended ${formatDate(tenant.trialEndsAt)}`
        : trialDaysLeft === 0
          ? `Trial ends today · ${formatDate(tenant.trialEndsAt)}`
          : trialDaysLeft === 1
            ? `Trial ends tomorrow · ${formatDate(tenant.trialEndsAt)}`
            : `Trial ends in ${trialDaysLeft} days · ${formatDate(tenant.trialEndsAt)}`;

  const badTlsDomains = (tenant.domains ?? []).filter(
    (domain) => tlsTone(domain.tlsStatus) !== 'success',
  );
  const creditMetrics = (usage?.metrics ?? []).filter((metric) =>
    /credit|sms|email|balance/i.test(`${metric.key} ${metric.label}`),
  );
  const lowCreditMetrics = creditMetrics.filter((metric) => {
    if (metric.limit === null || metric.used === null) return false;
    const remaining = metric.limit - metric.used;
    return remaining <= 0 || (metric.percent ?? 0) >= 75;
  });

  const attention: AttentionItem[] = [];
  if (tenant.status === 'SUSPENDED')
    attention.push({ text: 'Tenant is suspended — the store is offline.', tone: 'danger' });
  if (tenant.status === 'PAST_DUE')
    attention.push({ text: 'Subscription is past due.', tone: 'danger', tab: 'billing' });
  if (provisioningJob?.status === 'FAILED')
    attention.push({ text: 'Provisioning failed — retry from the banner above.', tone: 'danger' });
  if (openInvoices.length > 0)
    attention.push({
      text: `${openInvoices.length} open invoice${openInvoices.length === 1 ? '' : 's'} · ${formatMoney(amountDue, openInvoices[0]?.currency)} due.`,
      tone: amountDue > 0 ? 'danger' : 'warning',
      tab: 'billing',
    });
  else if ((tenant._count?.invoices ?? 0) > (tenant._count?.payments ?? 0))
    attention.push({
      text: `${tenant._count?.invoices ?? 0} invoices, ${tenant._count?.payments ?? 0} payments — check Billing.`,
      tone: 'warning',
      tab: 'billing',
    });
  if (trialLabel && trialTone)
    attention.push({ text: `${trialLabel}.`, tone: trialTone });
  if (trialAddOns.length > 0 && trialTone)
    attention.push({
      text: `${trialAddOns.length} trial add-on${trialAddOns.length === 1 ? '' : 's'} unconfirmed · ${formatMoney(trialPipeline, 'BDT')}/month pipeline at risk when the trial ends.`,
      tone: trialTone === 'danger' ? 'danger' : 'warning',
      tab: 'addons',
    });
  for (const metric of usage?.metrics ?? []) {
    const isCredit = creditMetrics.includes(metric);
    if (isCredit && metric.limit !== null && metric.used !== null) {
      // Credit/balance metrics speak in "left", not percent consumed:
      // 0 SMS left is red even though nothing looks "over".
      const remaining = metric.limit - metric.used;
      if (remaining <= 0)
        attention.push({
          text: `${metric.label} exhausted — 0 left. Top up or raise the limit.`,
          tone: 'danger',
          tab: 'usage',
        });
      else if ((metric.percent ?? 0) >= 90)
        attention.push({
          text: `${metric.label} almost out — ${formatLimit(remaining)} left.`,
          tone: 'danger',
          tab: 'usage',
        });
      else if ((metric.percent ?? 0) >= 75)
        attention.push({
          text: `${metric.label} running low — ${formatLimit(remaining)} left.`,
          tone: 'warning',
          tab: 'usage',
        });
      continue;
    }
    if (metric.over)
      attention.push({ text: `${metric.label} is over its limit.`, tone: 'danger', tab: 'usage' });
    else if (metric.warning)
      attention.push({ text: `${metric.label} is near its limit.`, tone: 'warning', tab: 'usage' });
  }
  for (const domain of badTlsDomains) {
    const tone = tlsTone(domain.tlsStatus);
    attention.push({
      text: !domain.tlsStatus
        ? `${domain.host} TLS not checked yet — Re-check probes HTTPS and records the result.`
        : tone === 'warning'
          ? `${domain.host} TLS ${formatStatus(domain.tlsStatus)} — HTTPS not ready yet.`
          : `${domain.host} TLS ${formatStatus(domain.tlsStatus)} — HTTPS may fail for customers.`,
      tone: tone === 'warning' ? 'warning' : 'danger',
      tab: 'domains',
    });
  }
  for (const binding of tenant.externalStoreBindings ?? []) {
    if (binding.lastError)
      attention.push({
        text: `${providerLabel(binding.provider)} sync error: ${binding.lastError.slice(0, 80)}`,
        tone: 'danger',
        tab: 'domains',
      });
  }
  if (!tenant.ownerPhone)
    attention.push({ text: 'Owner phone is missing.', tone: 'warning' });
  // Red items cost more health than amber ones, so one exhausted
  // balance never reads the same as one missing phone number.
  const healthScore = Math.max(
    0,
    100 -
      attention.reduce(
        (sum, item) => sum + (item.tone === 'danger' ? 20 : item.tone === 'warning' ? 10 : 5),
        0,
      ),
  );
  const healthTone =
    healthScore < 50 ? 'danger' : healthScore < 80 ? 'warning' : 'success';
  const usageAlertCount = (usage?.metrics ?? []).filter(
    (metric) => metric.over || metric.warning,
  ).length;

  const cappedMetrics = (usage?.metrics ?? []).filter(
    (metric) => metric.limit !== null,
  );
  const unlimitedMetrics = (usage?.metrics ?? []).filter(
    (metric) => metric.limit === null,
  );
  const usageFiltering = usageQuery.trim() !== '' || usageStatus !== 'all';
  const matchesUsage = (metric: UsageMetricRow) => {
    const query = usageQuery.trim().toLowerCase();
    if (query && !`${metric.label} ${metric.key}`.toLowerCase().includes(query))
      return false;
    switch (usageStatus) {
      case 'over': return metric.over;
      case 'near': return metric.warning && !metric.over;
      case 'healthy': return !metric.over && !metric.warning;
      case 'unlimited': return metric.limit === null;
      case 'override': return metric.override !== null;
      default: return true;
    }
  };
  const visibleCappedMetrics = cappedMetrics.filter(matchesUsage);
  const visibleUnlimitedMetrics = unlimitedMetrics.filter(matchesUsage);

  const visibleActivity = activity;

  const tls = tlsSummary(tenant.domains);
  const derived = derivedTenantState(tenant);
  const suspended = tenant.status === 'SUSPENDED';
  const syncErrorCount = (tenant.externalStoreBindings ?? []).filter(
    (binding) => binding.lastError,
  ).length;

  const tabs = [
    ['overview', 'Overview'],
    ['billing', 'Billing'],
    ['features', 'Features'],
    ['addons', 'Add-ons'],
    ['usage', 'Usage & credits'],
    ['domains', 'Domains & stores'],
    ['activity', 'Activity'],
  ] as const;


  function renderUsageRow(metric: UsageMetricRow) {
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
                            onClick={() => setUsageConfirm({ metric, kind: 'save' })}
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
                              onClick={() => setUsageConfirm({ metric, kind: 'clear' })}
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
                        {metric.limit !== null &&
                        metric.used !== null &&
                        /credit|sms|email|balance/i.test(
                          `${metric.key} ${metric.label}`,
                        ) ? (
                          <span
                            className={`sub td-sem td-sem--${metric.limit - metric.used <= 0 ? 'danger' : (metric.percent ?? 0) >= 75 ? 'warning' : 'success'}`}
                          >
                            {formatLimit(Math.max(0, metric.limit - metric.used))} left
                          </span>
                        ) : null}
                      </td>
                      <td>
                        {metric.limit === null ? (
                          <span className="badge badge--success">
                            <InfinityIcon size={13} aria-hidden="true" />
                            Unlimited
                          </span>
                        ) : (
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
                        )}
                      </td>
                    </tr>
    );
  }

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
    } else if (kind === 'extend') await extendTrial();
    else if (kind === 'comp') await compActivate();
    else if (kind === 'reset') await resetOwnerPassword();
    else if (kind === 'repair') await repairOwner();
    else if (kind === 'owner-email') await correctOwnerEmail();
    else if (kind === 'restore') await restoreTenant();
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
          body: `Reactivate "${tenant.name}"? The store and its subscription resume${nextBill ? `; next bill ${formatDate(nextBill)}` : ''}.`,
          confirmLabel: 'Reactivate',
          danger: false,
        },
    cancel: {
      title: 'Cancel subscription',
      body: cancelAtPeriodEnd
        ? `The subscription cancels at the end of the current period${nextBill ? ` (${formatDate(nextBill)})` : ''}; the tenant keeps access until then and is not billed again.`
        : 'Cancels immediately — the tenant loses access now and no further period is billed.',
      confirmLabel: 'Cancel subscription',
      danger: true,
    },
    plan: {
      title: 'Change plan',
      body: selectedPlan
        ? planEffectiveAt === 'next_period'
          ? `Switch "${tenant.name}" to ${selectedPlan.planName} v${selectedPlan.version.version} (${formatMoney(selectedPlan.version.price, selectedPlan.version.currency)}) at the next billing period${nextBill ? ` on ${formatDate(nextBill)}` : ''}. Nothing changes until renewal.`
          : `Switch "${tenant.name}" to ${selectedPlan.planName} v${selectedPlan.version.version} (${formatMoney(selectedPlan.version.price, selectedPlan.version.currency)}) immediately. Unused paid days become credit and a new billing period starts.`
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
    extend: {
      title: 'Extend trial',
      body: (() => {
        const value = Math.floor(Number(days));
        const base = Math.max(
          tenant.trialEndsAt ? new Date(tenant.trialEndsAt).getTime() : 0,
          Date.now(),
        );
        const next = new Date(base + value * 86400000);
        return `Extend "${tenant.name}" trial by ${value} day${value === 1 ? '' : 's'}? The trial then ends ${formatDate(next.toISOString())}. No charge now; billing starts when the trial converts.`;
      })(),
      confirmLabel: 'Extend trial',
      danger: false,
    },
    comp: {
      title: 'Activate comp (non-expiring)',
      body: `Make "${tenant.name}" a comp tenant? It becomes Active with no trial end and no billing period end — it never expires and no invoice is created. Plan and features stay as they are. Change plan later to return it to billing.`,
      confirmLabel: 'Activate comp',
      danger: false,
    },
    reset: {
      title: 'Send password reset',
      body: `Send a 6-digit reset code to ${tenant.ownerEmail}? The owner can set a new password with it; the current password keeps working until they do.`,
      confirmLabel: 'Send reset code',
      danger: false,
    },
    repair: {
      title: 'Repair owner access',
      body: repairPassword
        ? `Repair owner access for "${tenant.name}" and set the owner password you entered? The owner signs in with it immediately.`
        : `Repair owner access for "${tenant.name}"? This creates/relinks the owner account and organization so the owner can sign in.`,
      confirmLabel: 'Repair owner access',
      danger: true,
    },
    'owner-email': {
      title: 'Correct owner email',
      body: `Change the owner login email from ${tenant.ownerEmail} to ${correctedOwnerEmail.trim().toLowerCase()}?${repairPassword ? ' The owner password you entered will also be set.' : ''} This is audited and the old email stops working.`,
      confirmLabel: 'Correct owner email',
      danger: true,
    },
    restore: {
      title: 'Restore tenant',
      body: `Restore "${tenant.name}"? Routing and the subscription resume${nextBill ? `; next bill ${formatDate(nextBill)}` : ''}.`,
      confirmLabel: 'Restore tenant',
      danger: false,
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
                {nextBill
                  ? derived.kind === 'period-ended' || derived.kind === 'trial-expired'
                    ? ` · Period ended ${formatDate(nextBill)}`
                    : ` · Next bill ${formatDate(nextBill)}`
                  : ''}
              </p>
            </div>
            <StatusBadge status={tenant.status} />
            {isCompTenant(tenant) ? (
              <span className="badge badge--success">Non-expiring (comp)</span>
            ) : null}
            {derived.kind === 'trial-expired' || derived.kind === 'period-ended' ? (
              <span className="badge badge--danger">{derived.label}</span>
            ) : null}
            {trialLabel && trialTone ? (
              <span className={`badge badge--${trialTone === 'danger' ? 'danger' : 'warning'}`}>
                <CalendarClock size={13} aria-hidden="true" />
                {trialLabel}
              </span>
            ) : null}
          </div>
          <div className="head-actions">
            {suspended ? (
              <button
                type="button"
                className="button button--primary"
                onClick={() => setConfirm('suspend')}
                disabled={!!busy}
              >
                {busy === 'status' ? 'Reactivating…' : 'Reactivate tenant'}
              </button>
            ) : null}
            {primaryDomain && !suspended ? (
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
                onClick={() => setConfirm('restore')}
                disabled={!!busy}
              >
                {busy === 'restore' ? 'Restoring…' : 'Restore'}
              </button>
            ) : suspended ? null : (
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
              <div className="td-menu" ref={menuRef}>
                <button
                  type="button"
                  className="button button--ghost"
                  aria-label="More tenant actions"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen((open) => !open)}
                >
                  ⋯
                </button>
                {menuOpen ? (
                  <div className="td-menu-list" role="menu">
                    {!suspended ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          setConfirm('suspend');
                        }}
                        disabled={!!busy}
                      >
                        Suspend tenant
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      className="td-menu-danger"
                      onClick={() => {
                        setMenuOpen(false);
                        openConfirm('delete');
                      }}
                      disabled={!!busy}
                    >
                      Soft-delete tenant
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
        <nav className="tabs td-tabs" aria-label="Tenant sections">
          {tabs.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="tab"
              data-active={tab === key}
              aria-current={tab === key ? 'page' : undefined}
              onClick={() => switchTab(key)}
            >
              {label}
              {key === 'overview' && attention.length > 0 ? (
                <span className="td-tab-badge td-tab-badge--danger">
                  {attention.length}
                </span>
              ) : key === 'billing' && openInvoices.length > 0 ? (
                <span className="td-tab-badge td-tab-badge--danger">
                  {openInvoices.length}
                </span>
              ) : key === 'addons' && counts.live > 0 ? (
                <span
                  className={
                    counts.trial > 0
                      ? 'td-tab-badge td-tab-badge--warning'
                      : 'td-tab-badge'
                  }
                  title={`${counts.live} live add-ons (${addOnCountsLabel(counts)})`}
                  aria-label={`${counts.live} live add-ons: ${addOnCountsLabel(counts)}`}
                >
                  {counts.live}
                </span>
              ) : key === 'usage' && usageAlertCount > 0 ? (
                <span className="td-tab-badge td-tab-badge--warning">
                  {usageAlertCount}
                </span>
              ) : key === 'domains' && badTlsDomains.length > 0 ? (
                <span className="td-tab-badge td-tab-badge--danger">
                  {badTlsDomains.length}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>

      {derived.kind ? (
        <div
          className={`notice ${derived.kind === 'suspended' || derived.kind === 'trial-expired' || derived.kind === 'period-ended' ? 'notice--error' : 'notice--warning'}`}
          role="alert"
        >
          <strong>{derived.label}</strong>
          {derived.since ? ` since ${formatDate(derived.since)}` : ''} —{' '}
          {derived.detail}
          {suspended ? (
            <>
              {' '}
              <button
                type="button"
                className="button button--primary button--sm"
                onClick={() => setConfirm('suspend')}
                disabled={!!busy}
              >
                Reactivate tenant
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {exportError ? (
        <div className="notice notice--error" role="alert">
          {exportError}{' '}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setExportError(null)}
          >
            ×
          </button>
        </div>
      ) : null}
      {actionError ? (
        <div className="notice notice--error" role="alert">
          {actionError}{' '}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setActionError(null)}
          >
            ×
          </button>
        </div>
      ) : null}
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
          ) : null}{' '}
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => {
              setNotice(null);
              setImpersonationUrl(null);
            }}
          >
            ×
          </button>
        </div>
      ) : null}

      {provisioningJob && provisioningJob.status !== 'SUCCEEDED' ? (
        <div
          className={`provision-banner${provisioningRetryable ? ' provision-banner--failed' : ''}`}
          role={provisioningRetryable ? 'alert' : 'status'}
        >
          <p>
            {provisioningJob.status === 'FAILED'
              ? `Provisioning failed at step "${provisioningJob.step}"${provisioningJob.error ? `: ${provisioningJob.error}` : ''} The store is not live yet — retry to resume.`
              : provisioningStaleRunning
                ? `Provisioning appears interrupted (step: ${provisioningJob.step}, no progress since ${formatDateTime(provisioningJob.updatedAt)}). The store is not live yet — retry to resume.`
                : `Provisioning is ${provisioningJob.status.toLowerCase()} (step: ${provisioningJob.step}). The store becomes live once it succeeds.`}
          </p>
          {provisioningRetryable ? (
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
            {'This tenant is still provisioning. The store becomes live once provisioning succeeds.'}
          </p>
        </div>
      ) : null}

      {confirm === 'delete' || confirm === 'cancel' ? (
        <Modal
          open
          title={confirmCopy[confirm].title}
          onClose={() => setConfirm(null)}
        >
          <p>{confirmCopy[confirm].body}</p>
          <label>
            Type <strong className="mono">{tenant.slug}</strong> to confirm
            <input
              value={typedConfirm}
              onChange={(event) => setTypedConfirm(event.target.value)}
              placeholder={tenant.slug}
              aria-label={`Type ${tenant.slug} to confirm`}
              autoComplete="off"
            />
          </label>
          <div className="form-actions">
            <button
              type="button"
              className="button"
              onClick={() => setConfirm(null)}
              disabled={!!busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button button--danger-solid"
              onClick={() => void confirmAction()}
              disabled={
                !!busy || !typedConfirmMatches(typedConfirm, tenant.slug)
              }
            >
              {busy ? 'Working…' : confirmCopy[confirm].confirmLabel}
            </button>
          </div>
        </Modal>
      ) : confirm ? (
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
          <div className="td-kpis" aria-label="Tenant analytics">
            <div className="td-kpi td-kpi--1" data-tone={healthTone}>
              <span className="td-kpi-label"><HeartPulse size={14} aria-hidden="true" /> Health</span>
              <strong>{healthScore}%</strong>
              <div className="td-bar" role="progressbar" aria-valuenow={healthScore} aria-valuemin={0} aria-valuemax={100} aria-label="Tenant health">
                <i style={{ width: `${healthScore}%` }} />
              </div>
              <small>{attention.length ? `${attention.length} item${attention.length === 1 ? '' : 's'} need attention` : 'No open warnings'}</small>
            </div>
            <div className="td-kpi td-kpi--2">
              <span className="td-kpi-label"><Puzzle size={14} aria-hidden="true" /> Billed add-ons</span>
              <strong>{addOnsLoading ? '…' : formatMoney(addOnSubtotal, 'BDT')}</strong>
              <div className="td-bar" aria-hidden="true">
                <i style={{ width: `${addOnSubtotal + trialPipeline > 0 ? Math.round((addOnSubtotal / (addOnSubtotal + trialPipeline)) * 100) : 0}%` }} />
              </div>
              <small>{`/month · ${counts.billed} billed`}</small>
            </div>
            <div className="td-kpi td-kpi--3" data-tone={trialAddOns.length > 0 ? 'warning' : 'success'}>
              <span className="td-kpi-label"><CalendarClock size={14} aria-hidden="true" /> Trial pipeline</span>
              <strong>{addOnsLoading ? '…' : formatMoney(trialPipeline, 'BDT')}</strong>
              <div className="td-bar" aria-hidden="true">
                <i style={{ width: `${addOnSubtotal + trialPipeline > 0 ? Math.round((trialPipeline / (addOnSubtotal + trialPipeline)) * 100) : 0}%` }} />
              </div>
              <small>{`/month at risk · ${counts.trial} trial unconfirmed`}</small>
            </div>
            <div className="td-kpi td-kpi--4" data-tone={amountDue > 0 ? 'danger' : 'success'}>
              <span className="td-kpi-label"><Banknote size={14} aria-hidden="true" /> Amount due</span>
              <strong>{formatMoney(amountDue, openInvoices[0]?.currency ?? version?.currency ?? 'BDT')}</strong>
              <div className="td-bar" aria-hidden="true">
                <i style={{ width: amountDue > 0 ? '100%' : '0%' }} />
              </div>
              <small>{`${openInvoices.length} open invoice${openInvoices.length === 1 ? '' : 's'}${nextBill ? ` · next ${formatDate(nextBill)}` : ''}`}</small>
            </div>
          </div>
          {/* No Amount due / Next bill cells here: the KPI strip above
              owns those numbers (the old row disagreed with it). */}
          <dl className="tenant-summary" aria-label="Tenant summary">
            <div>
              <dt>Plan</dt>
              <dd>
                {currentPlanName ? `${currentPlanName} ` : ''}
                {planLabel(version)}
              </dd>
            </div>
            <div>
              <dt>Trial</dt>
              <dd>
                {trialLabel ? (
                  <span className={trialTone ? `td-sem td-sem--${trialTone}` : undefined}>
                    {trialLabel}
                  </span>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div>
              <dt>Primary domain</dt>
              <dd>
                {primaryDomain ? (
                  <>
                    {primaryDomain.host}{' '}
                    <span className={`badge badge--${tlsTone(primaryDomain.tlsStatus) === 'success' ? 'success' : tlsTone(primaryDomain.tlsStatus) === 'warning' ? 'warning' : 'danger'}`}>
                      {tlsTone(primaryDomain.tlsStatus) === 'success' ? (
                        <ShieldCheck size={13} aria-hidden="true" />
                      ) : (
                        <ShieldAlert size={13} aria-hidden="true" />
                      )}
                      TLS {primaryDomain.tlsStatus ? formatStatus(primaryDomain.tlsStatus) : 'not checked'}
                    </span>
                  </>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div>
              <dt>Usage</dt>
              <dd>
                {usage
                  ? usage.metrics
                      .filter((metric) => metric.used !== null)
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
                <h2>
                  {attention.length > 0 ? 'Needs attention' : 'Healthy'}
                  <InfoTip
                    text={
                      attention.length > 0
                        ? 'The fastest path to what needs a decision.'
                        : 'No open invoice, limit, sync or lifecycle warning right now.'
                    }
                  />
                </h2>
              </div>
            </div>
            {attention.length > 0 ? (
              <ul className="td-attention-list">
                {attention.map((item) => (
                  <li key={item.text} className={`td-attention-item td-attention-item--${item.tone}`}>
                    <AlertTriangle size={15} aria-hidden="true" />
                    <span>{item.text}</span>
                    {item.tab ? (
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => switchTab(item.tab as TabKey)}
                      >
                        Open
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="td-healthy">
                <CheckCircle2 size={16} aria-hidden="true" />
                All clear.
              </p>
            )}
          </section>
      <CollapsibleCard
        title="Operations"
        description="Plan, trial and owner-access actions — audited on the platform"
        summary={
          <>
            <StatusBadge status={tenant.status} />
            {currentPlanName ? (
              <span className="badge badge--neutral">
                {currentPlanName} {planLabel(version)}
              </span>
            ) : null}
            {trialLabel ? (
              <span className={`badge badge--${trialTone === 'danger' ? 'danger' : trialTone === 'warning' ? 'warning' : 'neutral'}`}>
                {trialLabel}
              </span>
            ) : null}
          </>
        }
      >
        <div className="action-grid">
          {suspended ? (
            <div className="action-block">
              <h3>Reactivate tenant <InfoTip text="The store is offline while suspended. Reactivating resumes the store and its subscription." /></h3>
              <button
                type="button"
                className="button button--primary"
                onClick={() => setConfirm('suspend')}
                disabled={!!busy}
              >
                {busy === 'status' ? 'Reactivating…' : 'Reactivate tenant'}
              </button>
            </div>
          ) : null}
          <div className="action-block">
            <h3>Change plan <InfoTip text="Immediate changes prorate the unused days as credit and start a new billing period. Next-period changes apply at renewal." /></h3>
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
              title={
                planVersionId === version?.id
                  ? 'This is already the current plan — pick a different version'
                  : undefined
              }
            >
              {busy === 'plan' ? 'Changing…' : 'Change plan'}
            </button>
          </div>

          {tenant.status === 'TRIAL' || tenant.trialEndsAt ? (
          <div className="action-block">
            <h3>Extend trial</h3>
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
              onClick={() => {
                const value = Number(days);
                if (!Number.isFinite(value) || value < 1 || value > 365) {
                  setActionError('Trial extension must be between 1 and 365 days.');
                  return;
                }
                setConfirm('extend');
              }}
              disabled={!!busy}
            >
              {busy === 'trial' ? 'Extending…' : 'Extend trial'}
            </button>
          </div>
          ) : null}

          {canWriteFeatures && tenant.subscription?.status !== 'CANCELLED' ? (
          <div className="action-block">
            <h3>Comp (non-expiring)</h3>
            {isCompTenant(tenant) ? (
              <p className="muted-note">
                Non-expiring (comp) — no trial end, no billing period end, no invoice.
              </p>
            ) : (
              <button
                type="button"
                className="button"
                onClick={() => setConfirm('comp')}
                disabled={!!busy}
              >
                {busy === 'comp' ? 'Activating…' : 'Activate comp'}
              </button>
            )}
          </div>
          ) : null}

          <div className="action-block">
            <h3>Owner access <InfoTip text="Sends the tenant's 6-digit reset code to the owner email. No password is set from the platform." /></h3>
            <button
              type="button"
              className="button"
              onClick={() => setConfirm('reset')}
              disabled={!!busy}
            >
              {busy === 'reset' ? 'Sending…' : 'Send password reset'}
            </button>
            <p className="muted-note">
              Owner cannot sign in at all? <InfoTip text="Repair creates the owner account + organization and relinks it. Optionally set the owner password here." />
            </p>
            <input
              type="password"
              aria-label="Owner password (optional)"
              value={repairPassword}
              onChange={(event) => setRepairPassword(event.target.value)}
              placeholder="Owner password (optional)"
              autoComplete="new-password"
            />
            <button
              type="button"
              className="button"
              onClick={() => setConfirm('repair')}
              disabled={!!busy}
            >
              {busy === 'repair-owner' ? 'Repairing…' : 'Repair owner access'}
            </button>
            <p className="muted-note">
              Owner email misspelled? <InfoTip text="Corrects the owner login email everywhere (Super Admin only, audited). The optional password above is set in the same action when entered." />
            </p>
            <input
              type="email"
              aria-label="Corrected owner email"
              value={correctedOwnerEmail}
              onChange={(event) => setCorrectedOwnerEmail(event.target.value)}
              placeholder={tenant.ownerEmail}
              autoComplete="off"
            />
            <button
              type="button"
              className="button"
              onClick={() => setConfirm('owner-email')}
              disabled={!!busy || !correctedOwnerEmail.trim()}
            >
              {busy === 'owner-email' ? 'Correcting…' : 'Correct owner email'}
            </button>
          </div>

        </div>
        <section className="action-block action-block--danger" aria-label="Danger zone" style={{ marginTop: 16 }}>
          <h3>Danger zone</h3>
          <div className="action-grid">
          <div className="action-block action-block--danger">
            <h3>Cancel subscription <InfoTip text="At period end the tenant keeps access until the period closes. Immediate cancellation stops access now." /></h3>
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
              className={suspended ? 'button button--ghost' : 'button button--danger'}
              onClick={() => openConfirm('cancel')}
              disabled={
                !!busy ||
                !tenant?.subscription ||
                tenant.subscription.status === 'CANCELLED' ||
                tenant.subscription.cancelAtPeriodEnd
              }
              title={
                tenant.subscription?.cancelAtPeriodEnd
                  ? 'Already cancelling at period end'
                  : tenant.subscription?.status === 'CANCELLED'
                    ? 'Subscription is already cancelled'
                    : undefined
              }
            >
              {busy === 'cancel' ? 'Cancelling…' : 'Cancel subscription'}
            </button>
          </div>

          <div className="action-block action-block--danger">
            <h3>Delete tenant <InfoTip text="Soft-deletes the workspace and stops routing immediately. The export/purge window is 30 days." /></h3>
            <button
              type="button"
              className={suspended ? 'button button--ghost' : 'button button--danger'}
              onClick={() => openConfirm('delete')}
              disabled={!!busy || deleted}
            >
              {busy === 'delete' ? 'Deleting…' : 'Soft-delete tenant'}
            </button>
          </div>
          </div>
        </section>
      </CollapsibleCard>

      <section className="detail-grid">
        <article className="card">
          <h2>Workspace</h2>
          <dl className="facts facts--tiles">
            <div>
              <dt>Status</dt>
              <dd>
                <StatusBadge status={tenant.status} />
              </dd>
            </div>
            <div>
              <dt>Tenant ID</dt>
              <dd className="mono">
                {tenant.id}{' '}
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() =>
                    void navigator.clipboard?.writeText(tenant.id)
                  }
                >
                  Copy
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
            {tenant.deletedAt ? (
              <div>
                <dt>Deleted</dt>
                <dd>{formatDateTime(tenant.deletedAt)}</dd>
              </div>
            ) : null}
          </dl>
        </article>

        <article className="card">
          <h2>Subscription</h2>
          <dl className="facts facts--tiles">
            <div>
              <dt>Plan</dt>
              <dd>
                {currentPlanName ? `${currentPlanName} · ` : ''}
                {planLabel(version)}
              </dd>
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
              <dd>{formatMoney(version?.price, version?.currency)}</dd>
            </div>
            <div>
              <dt>Trial ends</dt>
              <dd>
                {trialLabel ? (
                  <span className={trialTone ? `td-sem td-sem--${trialTone}` : undefined}>
                    {trialLabel}
                  </span>
                ) : (
                  formatDate(tenant.trialEndsAt)
                )}
              </dd>
            </div>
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
                  {`Change scheduled for ${formatDate(tenant.subscription.pendingPlanEffectiveAt)}`}
                </dd>
              </div>
            ) : null}
            {tenant.subscription?.cancelAtPeriodEnd ? (
              <div>
                <dt>Cancels</dt>
                <dd>
                  {`At period end (${formatDate(tenant.subscription.currentPeriodEnd)})`}
                </dd>
              </div>
            ) : null}
          </dl>
        </article>
      </section>

        </>
      ) : null}
      {tab === 'features' ? (
        <Suspense fallback={<Skeleton />}><TenantDetailFeaturesSection
          tenantId={tenantId}
          canWrite={canWriteFeatures}
          api={api}
          onNotice={setNotice}
        /></Suspense>
      ) : null}
      {tab === 'addons' ? (
        <Suspense fallback={<Skeleton />}><TenantDetailAddOnsSection
          tenantId={tenantId}
          rows={attachedAddOns}
          loading={addOnsLoading}
          canWrite
          api={api}
          onChanged={() => setRefresh((n) => n + 1)}
          onNotice={setNotice}
        /></Suspense>
      ) : null}
      {tab === 'domains' ? (
        <>
      <div className="td-kpis" aria-label="Domains and stores">
        <div className="td-kpi td-kpi--1">
          <span className="td-kpi-label">Domains</span>
          <strong>{tenant.domains?.length ?? 0}</strong>
          <small>{primaryDomain?.host ?? '—'}</small>
        </div>
        <div className="td-kpi td-kpi--2" data-tone={tls.tone}>
          <span className="td-kpi-label">TLS</span>
          <strong>{tls.label.replace(/^TLS /, '')}</strong>
          <small>{tls.detail}</small>
        </div>
        <div className="td-kpi td-kpi--4" data-tone={syncErrorCount > 0 ? 'danger' : 'success'}>
          <span className="td-kpi-label">External stores</span>
          <strong>{tenant.externalStoreBindings?.length ?? 0}</strong>
          <small>{syncErrorCount > 0 ? `${syncErrorCount} sync errors` : 'No sync errors'}</small>
        </div>
      </div>
      {!tenant.externalStoreBindings ||
      tenant.externalStoreBindings.length === 0 ? (
        <details className="card" style={{ padding: '10px 14px' }}>
          <summary style={{ cursor: 'pointer' }}>
            External stores — none bound
          </summary>
          <p className="muted-note">
            {'No WooCommerce, Shopify or custom-bridge store is bound to this tenant. Bindings appear here once the tenant connects one.'}
          </p>
        </details>
      ) : (
      <section className="card">
        <div className="card-head">
          <div>
            <h2>
              External Stores
              <InfoTip text="Platform bindings for the tenant's connected WooCommerce, Shopify, and custom-bridge stores. A binding claims the store identity for this tenant — disconnect keeps it, force-unbind releases it. No credentials are ever shown here. Last sync and last error are reported by the tenant runtime on sync completion; they stay empty until the first sync. A pending binding that never completes expires after 10 minutes." />
            </h2>
          </div>
        </div>
        {(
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
                          className="td-sem td-sem--danger"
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
      </section>
      )}

        </>
      ) : null}
      {tab === 'usage' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>
              Usage &amp; limits
              <InfoTip text="Counters are collected from the tenant runtime. Overrides apply on top of the plan and reach the tenant through its registry refresh. Every override change is audited. Clearing an override restores the plan value; a missing plan limit means unlimited." />
            </h2>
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
            {usageNotice}{' '}
            {usageUndo ? (
              <button
                type="button"
                className="button button--ghost button--sm"
                disabled={!!usageBusy}
                onClick={() => {
                  const action = usageUndo;
                  setUsageUndo(null);
                  void action
                    .run()
                    .catch((err) => setUsageError(plainActionError(err)));
                }}
              >
                {usageUndo.label}
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => {
                setUsageNotice(null);
                setUsageUndo(null);
              }}
            >
              ×
            </button>
          </div>
        ) : null}
        {usageConfirm ? (
          <ConfirmDialog
            open
            title={
              usageConfirm.kind === 'save'
                ? `Set ${usageConfirm.metric.label} override?`
                : `Clear ${usageConfirm.metric.label} override?`
            }
            body={
              usageConfirm.kind === 'save'
                ? `${usageConfirm.metric.label} limit becomes ${formatLimit(Number(overrideInputs[usageConfirm.metric.key]))} for this tenant (plan: ${formatLimit(usageConfirm.metric.planLimit)}), effective on the next registry refresh.`
                : `${usageConfirm.metric.label} returns to the plan limit (${formatLimit(usageConfirm.metric.planLimit)}) on the next registry refresh.`
            }
            confirmLabel={
              usageConfirm.kind === 'save' ? 'Save override' : 'Clear override'
            }
            danger={usageConfirm.kind === 'clear'}
            busy={!!usageBusy}
            onConfirm={() => {
              const target = usageConfirm;
              setUsageConfirm(null);
              if (target.kind === 'save') void saveOverride(target.metric);
              else void clearOverride(target.metric);
            }}
            onClose={() => setUsageConfirm(null)}
          />
        ) : null}
        {usageLoading ? (
          <p className="td-loading" role="status">
            <Loader2 size={16} className="td-spin" aria-hidden="true" />
            Loading usage &amp; credits…
          </p>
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
          <>
            {/* One summary line instead of "Unlimited" repeated down
                every column: capped rows stay in the table, unlimited
                rows collapse into a single named group below. */}
            <div className="td-usage-summary" role="status">
              <span className="badge badge--neutral">
                <Gauge size={13} aria-hidden="true" />
                {`${cappedMetrics.length} capped`}
              </span>
              <span className="badge badge--success">
                <InfinityIcon size={13} aria-hidden="true" />
                {`${unlimitedMetrics.length} unlimited${unlimitedMetrics.length > 0 ? `: ${unlimitedMetrics.map((metric) => metric.label).join(', ')}` : ''}`}
              </span>
              {cappedMetrics.some((metric) => metric.over) ? (
                <span className="badge badge--danger">
                  {`${cappedMetrics.filter((metric) => metric.over).length} over limit`}
                </span>
              ) : cappedMetrics.some((metric) => metric.warning) ? (
                <span className="badge badge--warning">
                  {`${cappedMetrics.filter((metric) => metric.warning).length} near limit`}
                </span>
              ) : cappedMetrics.length > 0 ? (
                <span className="badge badge--success">All capped limits healthy</span>
              ) : null}
              {lowCreditMetrics.length > 0 ? (
                <span className="badge badge--danger">
                  {`${lowCreditMetrics.length} credit balance${lowCreditMetrics.length === 1 ? '' : 's'} low`}
                </span>
              ) : null}
            </div>
            <div className="td-toolbar">
              <label className="td-search">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  value={usageQuery}
                  onChange={(event) => setUsageQuery(event.target.value)}
                  placeholder="Search usage"
                  aria-label="Search usage"
                />
              </label>
              <select
                value={usageStatus}
                onChange={(event) =>
                  setUsageStatus(event.target.value as typeof usageStatus)
                }
                aria-label="Usage status"
              >
                <option value="all">All statuses</option>
                <option value="over">Over limit</option>
                <option value="near">Near limit</option>
                <option value="healthy">Healthy</option>
                <option value="unlimited">Unlimited</option>
                <option value="override">With override</option>
              </select>
              <span className="td-toolbar-count">
                {visibleCappedMetrics.length + visibleUnlimitedMetrics.length}
                {' / '}
                {(usage?.metrics ?? []).length}
              </span>
            </div>
            {visibleCappedMetrics.length === 0 &&
            visibleUnlimitedMetrics.length === 0 ? (
              <p className="muted-note">No usage limits match.</p>
            ) : null}
            {visibleCappedMetrics.length > 0 ? (
              <div className="table-wrap">
                <table className="usage-detail-table">
                  <thead>
                    <tr>
                      <th>Limit</th>
                      <th>Plan</th>
                      <th>Override</th>
                      <th>Effective</th>
                      <th className="num">Used</th>
                      <th>Consumption</th>
                    </tr>
                  </thead>
                  <tbody>{visibleCappedMetrics.map(renderUsageRow)}</tbody>
                </table>
              </div>
            ) : cappedMetrics.length === 0 && !usageFiltering ? (
              <p className="td-healthy">
                <CheckCircle2 size={16} aria-hidden="true" />
                Every limit on this plan is unlimited.
              </p>
            ) : null}
            {visibleUnlimitedMetrics.length > 0 ? (
              <details
                className="td-unlimited"
                key={usageFiltering ? 'filtering' : 'all'}
                open={usageFiltering}
              >
                <summary>
                  {`Unlimited limits (${visibleUnlimitedMetrics.length}) — set an override to cap one`}
                </summary>
                <div className="table-wrap">
                  <table className="usage-detail-table">
                    <thead>
                      <tr>
                        <th>Limit</th>
                        <th>Plan</th>
                        <th>Override</th>
                        <th>Effective</th>
                        <th className="num">Used</th>
                        <th>Consumption</th>
                      </tr>
                    </thead>
                    <tbody>{visibleUnlimitedMetrics.map(renderUsageRow)}</tbody>
                  </table>
                </div>
              </details>
            ) : null}
          </>
        )}
      </section>

      <Suspense fallback={null}><TenantEmailBalanceCard tenantId={tenantId} /></Suspense>

      <Suspense fallback={null}><TenantSmsBalanceCard tenantId={tenantId} /></Suspense>

        </>
      ) : null}
      {tab === 'billing' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Billing footprint</h2>
          </div>
          <div className="head-actions">
            <Link className="button button--ghost" to="/billing">
              Open billing queue
            </Link>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => switchTab('addons')}
            >
              View add-ons
            </button>
          </div>
        </div>
        {/* Status strip first on Billing (audit: it sat at the
            bottom). Add-on money lives in the Add-ons tab and the
            preview bill — here only a count + link, no duplicate. */}
        <div className="td-kpis" aria-label="Billing footprint">
          <div className="td-kpi td-kpi--4" data-tone={amountDue > 0 ? 'danger' : 'success'}>
            <span className="td-kpi-label"><Banknote size={14} aria-hidden="true" /> Amount due</span>
            <strong>{formatMoney(amountDue, openInvoices[0]?.currency ?? version?.currency ?? 'BDT')}</strong>
            <small>{nextBill ? `next ${formatDate(nextBill)}` : '—'}</small>
          </div>
          <div className="td-kpi td-kpi--3" data-tone={openInvoices.length > 0 ? 'warning' : 'success'}>
            <span className="td-kpi-label"><Receipt size={14} aria-hidden="true" /> Open invoices</span>
            <strong>{openInvoices.length}</strong>
            <small>{`${tenant._count?.invoices ?? 0} invoices total`}</small>
          </div>
          <div className="td-kpi td-kpi--1">
            <span className="td-kpi-label"><Banknote size={14} aria-hidden="true" /> Payments</span>
            <strong>{tenant._count?.payments ?? 0}</strong>
            <small>{`${tenant._count?.invoices ?? 0} invoices total`}</small>
          </div>
          <div className="td-kpi td-kpi--2">
            <span className="td-kpi-label"><Puzzle size={14} aria-hidden="true" /> Live add-ons</span>
            <strong>{addOnsLoading ? '…' : counts.live}</strong>
            <small>
              {addOnCountsLabel(counts) || 'none attached'}{' '}
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => switchTab('addons')}
              >
                Manage in Add-ons tab
              </button>
            </small>
          </div>
        </div>
      </section>

      <Suspense fallback={null}><TenantTrustedPostpaidCard tenantId={tenantId} /></Suspense>

      <Suspense fallback={null}>
        <TenantMediaRetentionCard
          tenant={tenant}
          onChanged={() => setRefresh((value) => value + 1)}
        />
      </Suspense>

      <Suspense fallback={null}><TenantPricingCard tenant={tenant} onOpenAddOns={() => switchTab('addons')} /></Suspense>

        </>
      ) : null}
      {tab === 'domains' ? (
        <>
      <section className="card">
        <div className="card-head">
          <div>
            <h2>
              Domains
              <InfoTip text="Main host, redirect aliases and verified custom hosts." />
            </h2>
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
                      <span
                        className={`badge badge--${tlsTone(domain.tlsStatus) === 'success' ? 'success' : tlsTone(domain.tlsStatus) === 'warning' ? 'warning' : 'danger'}`}
                      >
                        {tlsTone(domain.tlsStatus) === 'success' ? (
                          <ShieldCheck size={13} aria-hidden="true" />
                        ) : (
                          <ShieldAlert size={13} aria-hidden="true" />
                        )}
                        {domain.tlsStatus
                          ? formatStatus(domain.tlsStatus)
                          : 'Not issued yet'}
                      </span>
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
      {tab === 'activity' ? (
        <section className="card" aria-label="Tenant activity">
          <div className="card-head">
            <div>
              <h2>
                Activity
                <InfoTip text="Audited platform actions for this tenant, newest first." />
              </h2>
            </div>
            <div className="head-actions">
              <button
                type="button"
                className="button button--ghost"
                disabled={activityState === 'loading'}
                onClick={() => setActivityReload((value) => value + 1)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Refresh
              </button>
              <Link className="button button--ghost" to="/audit">
                Full audit log
              </Link>
            </div>
          </div>
          {activityState === 'loading' || activityState === 'idle' ? (
            <div aria-busy="true">
              <p className="td-loading" role="status">
                <Loader2 size={16} className="td-spin" aria-hidden="true" />
                Loading activity…
              </p>
              <Skeleton />
            </div>
          ) : activityState === 'error' ? (
            <div className="td-activity-error" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>Activity could not be loaded.</span>
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => setActivityReload((value) => value + 1)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Retry
              </button>
            </div>
          ) : activity.length === 0 && !activityEntity && !activitySearch ? (
            <p className="muted-note">
              No audited activity for this tenant yet.{' '}
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => setActivityReload((value) => value + 1)}
              >
                Refresh
              </button>
            </p>
          ) : (
            <>
              <div className="td-toolbar">
                <label className="td-search">
                  <Search size={15} aria-hidden="true" />
                  <input
                    type="search"
                    value={activityQuery}
                    onChange={(event) => setActivityQuery(event.target.value)}
                    placeholder="Search activity"
                    aria-label="Search activity"
                  />
                </label>
                <select
                  value={activityEntity}
                  onChange={(event) => setActivityEntity(event.target.value)}
                  aria-label="Activity type"
                >
                  <option value="">All types</option>
                  {activityEntities.map((entity) => (
                    <option key={entity} value={entity}>
                      {activityLabel(entity)}
                    </option>
                  ))}
                </select>
                <span className="td-toolbar-count">
                  {visibleActivity.length}
                  {' / '}
                  {activityTotal}
                </span>
              </div>
              {visibleActivity.length === 0 ? (
                <p className="muted-note">
                  No activity matches this filter.{' '}
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => {
                      setActivityEntity('');
                      setActivityQuery('');
                    }}
                  >
                    Clear filter
                  </button>
                </p>
              ) : (
                <ol className="td-timeline">
                  {visibleActivity.map((entry) => (
                    <li key={entry.id}>
                      <span className="td-timeline-dot" aria-hidden="true" />
                      <div className="td-timeline-main">
                        <span className={`badge badge--${actionTone(entry.action)}`}>
                          {activityLabel(entry.action, entry.entity)}
                        </span>
                        <span className="td-timeline-meta">
                          <span className="badge badge--neutral">
                            {actorLabel(entry)}
                          </span>{' '}
                          {entry.entity ? (
                            <span className="badge badge--neutral">
                              {activityLabel(entry.entity)}
                            </span>
                          ) : null}
                        </span>
                      </div>
                      <time>{formatDateTime(entry.createdAt)}</time>
                    </li>
                  ))}
                </ol>
              )}
              {activity.length < activityTotal ? (
                <div className="td-load-more">
                  <button
                    type="button"
                    className="button button--ghost"
                    disabled={activityLoadingMore}
                    onClick={() => void loadMoreActivity()}
                  >
                    {activityLoadingMore ? 'Loading…' : 'Load more'}
                  </button>
                  <span className="td-toolbar-count">
                    {activity.length}
                    {' / '}
                    {activityTotal}
                  </span>
                  {activityMoreError ? (
                    <span className="td-sem td-sem--danger" role="alert">
                      Activity could not be loaded.
                    </span>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </>
  );
}
