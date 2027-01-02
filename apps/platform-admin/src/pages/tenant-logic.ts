/**
 * Pure tenant-console logic (Lane B, 2026-12-26 audit fixes):
 * derived lifecycle state, tenants-list sorting + plan-name join,
 * single TLS summary, activity human labels, and new-tenant form
 * validation. Kept side-effect free so every rule is unit-tested;
 * pages only render what these return.
 */
import type { Plan, Tenant } from '../types';

/* ------------------------------------------------------------------ */
/* Derived lifecycle state                                             */
/* ------------------------------------------------------------------ */

export type DerivedTenantStateKind =
  | 'suspended'
  | 'trial-expired'
  | 'period-ended'
  | 'cancelled'
  | 'deleted'
  | null;

export interface DerivedTenantState {
  kind: DerivedTenantStateKind;
  /** Short badge/banner heading, e.g. "Trial expired". */
  label: string;
  /** One-line explanation with the date that proves it. */
  detail: string;
  /** ISO date the state derives from, when there is one. */
  since: string | null;
}

function pastDate(value: string | null | undefined, now: number): string | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time < now ? value : null;
}

/**
 * The stored status alone lied on the audit tenant: TRIAL with a
 * trial end (and next bill) in the past showed no expired state, and
 * a SUSPENDED tenant still led with Open store / Impersonate.
 * Derive the operator-facing state from status + dates:
 *  - DELETED / CANCELLED subscription: terminal, as stored.
 *  - SUSPENDED: suspended (reactivate is the primary action), even
 *    when a date is also past — the detail line names that too.
 *  - TRIAL past trialEndsAt: trial expired.
 *  - ACTIVE/TRIAL past the billing period end: period ended —
 *    renewal is overdue, so the tenant is effectively expired
 *    until billing catches up. A future trial end wins over a past
 *    period end (trial tenants bill at trial end, not period end).
 */
export function derivedTenantState(
  tenant: Pick<Tenant, 'status' | 'trialEndsAt' | 'currentPeriodEnd'> & {
    subscription?: {
      status?: string | null;
      currentPeriodEnd?: string | null;
      trialEndsAt?: string | null;
      cancelAtPeriodEnd?: boolean;
    } | null;
  },
  now: number = Date.now(),
): DerivedTenantState {
  const trialEndsAt =
    tenant.trialEndsAt ?? tenant.subscription?.trialEndsAt ?? null;
  const periodEnd =
    tenant.subscription?.currentPeriodEnd ?? tenant.currentPeriodEnd ?? null;
  const trialPast = pastDate(trialEndsAt, now);
  const periodPast = pastDate(periodEnd, now);

  if (tenant.status === 'DELETED') {
    return {
      kind: 'deleted',
      label: 'Deleted',
      detail: 'This tenant is soft-deleted. Restore it to bring the store back.',
      since: null,
    };
  }
  if (tenant.subscription?.status === 'CANCELLED') {
    return {
      kind: 'cancelled',
      label: 'Subscription cancelled',
      detail: periodPast
        ? 'The subscription is cancelled and the paid period has ended.'
        : 'The subscription is cancelled.',
      since: periodPast,
    };
  }
  if (tenant.status === 'SUSPENDED') {
    return {
      kind: 'suspended',
      label: 'Suspended',
      detail: trialPast
        ? 'The store is offline and the trial end date has also passed. Reactivate to resume the store and its subscription.'
        : periodPast
          ? 'The store is offline and the billing period has also ended. Reactivate to resume the store and its subscription.'
          : 'The store is offline. Reactivate to resume the store and its subscription.',
      since: trialPast ?? periodPast,
    };
  }
  if (tenant.status === 'TRIAL' && trialPast) {
    return {
      kind: 'trial-expired',
      label: 'Trial expired',
      detail:
        'The trial end date has passed but the tenant is still marked Trial. Extend the trial, move it to a paid plan, or suspend it.',
      since: trialPast,
    };
  }
  const trialStillRunning =
    trialEndsAt !== null && !trialPast && tenant.status === 'TRIAL';
  if (
    periodPast &&
    !trialStillRunning &&
    (tenant.status === 'ACTIVE' || tenant.status === 'TRIAL' || tenant.status === 'PAST_DUE')
  ) {
    return {
      kind: 'period-ended',
      label: 'Billing period ended',
      detail:
        'The current billing period end (next bill date) has passed. Renewal is overdue — check Billing before treating this tenant as active.',
      since: periodPast,
    };
  }
  return { kind: null, label: '', detail: '', since: null };
}

/* ------------------------------------------------------------------ */
/* Tenants list: plan-name join + sorting                              */
/* ------------------------------------------------------------------ */

/**
 * planVersionId → plan name, from the /plans catalogue. The tenants
 * list payload only sometimes joins planVersion.plan (it dropped to
 * a bare "v1" after filtering), so the name is resolved from the
 * catalogue by version id — stable whatever the list query returns.
 */
export function planNameByVersionId(plans: Plan[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const plan of plans) {
    for (const version of plan.versions ?? []) {
      if (version.id) map.set(version.id, plan.name);
    }
    if (plan.currentVersion?.id) map.set(plan.currentVersion.id, plan.name);
  }
  return map;
}

export function tenantPlanName(
  tenant: Tenant,
  names: Map<string, string>,
): string | null {
  const version = tenant.subscription?.planVersion ?? tenant.planVersion ?? null;
  const versionId =
    version?.id ?? tenant.subscription?.planVersionId ?? null;
  if (versionId && names.has(versionId)) return names.get(versionId) ?? null;
  return version?.plan?.name ?? null;
}

export type TenantSortKey =
  | 'name'
  | 'owner'
  | 'status'
  | 'plan'
  | 'trialEndsAt'
  | 'createdAt';
export type SortDirection = 'asc' | 'desc';

function sortValue(
  tenant: Tenant,
  key: TenantSortKey,
  names: Map<string, string>,
): string {
  switch (key) {
    case 'name':
      return tenant.name.toLowerCase();
    case 'owner':
      return (tenant.ownerEmail ?? '').toLowerCase();
    case 'status':
      return tenant.status;
    case 'plan':
      return (tenantPlanName(tenant, names) ?? '').toLowerCase();
    case 'trialEndsAt':
      return tenant.trialEndsAt ?? '';
    case 'createdAt':
      return tenant.createdAt ?? '';
  }
}

/**
 * Sort the loaded page. The /tenants API takes no sort parameter
 * (page/limit/status/search only), so this orders the rows on
 * screen; missing dates always sink to the bottom either way.
 */
export function sortTenants(
  tenants: Tenant[],
  key: TenantSortKey,
  direction: SortDirection,
  names: Map<string, string>,
): Tenant[] {
  const sign = direction === 'asc' ? 1 : -1;
  return [...tenants].sort((a, b) => {
    const av = sortValue(a, key, names);
    const bv = sortValue(b, key, names);
    if (av === '' && bv !== '') return 1;
    if (bv === '' && av !== '') return -1;
    const compared = av.localeCompare(bv);
    if (compared !== 0) return compared * sign;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

/* ------------------------------------------------------------------ */
/* TLS: one consistent state                                           */
/* ------------------------------------------------------------------ */

export type TlsTone = 'success' | 'warning' | 'danger';

export function tlsTone(status: string | null | undefined): TlsTone {
  // NULL = never probed. That is unknown (warning), not proof a
  // certificate was never issued — demo.faah.net served HTTPS
  // while the console claimed "Not issued" from a NULL row.
  if (!status) return 'warning';
  const value = status.toUpperCase();
  if (/ACTIVE|ISSUED|VALID|READY|ENABLED|OK/.test(value)) return 'success';
  if (/PENDING|PROVISION|ISSUING|REQUESTED|CHECKING/.test(value)) return 'warning';
  return 'danger';
}

/**
 * Comp / non-expiring tenant: ACTIVE with no trial end and no
 * billing period end on tenant or subscription. That NULL period
 * end is exactly what comp-activate persists; a paid tenant always
 * carries a period end, so this never mislabels one.
 */
export function isCompTenant(tenant: {
  status?: string | null;
  trialEndsAt?: string | null;
  currentPeriodEnd?: string | null;
  subscription?: {
    status?: string | null;
    trialEndsAt?: string | null;
    currentPeriodEnd?: string | null;
  } | null;
}): boolean {
  return (
    tenant.status === 'ACTIVE' &&
    !tenant.trialEndsAt &&
    !tenant.currentPeriodEnd &&
    tenant.subscription?.status === 'ACTIVE' &&
    !tenant.subscription?.trialEndsAt &&
    !tenant.subscription?.currentPeriodEnd
  );
}

export interface TlsSummary {
  total: number;
  healthy: number;
  pending: number;
  issues: number;
  tone: TlsTone;
  /** The single headline every surface must agree on. */
  label: string;
  detail: string;
}

/**
 * One TLS truth for the tenant Domains tab. The audit screen showed
 * "TLS healthy 0/1", "TLS issues 1" and a "Not issued yet" row as
 * three competing statements; this collapses them into one label:
 * all healthy, issuing (pending only), or not issued / failed.
 */
export function tlsSummary(
  domains: Array<{ host: string; tlsStatus?: string | null }> | null | undefined,
): TlsSummary {
  const rows = domains ?? [];
  const healthy = rows.filter((d) => tlsTone(d.tlsStatus) === 'success').length;
  const unchecked = rows.filter((d) => !d.tlsStatus).length;
  const pending = rows.filter(
    (d) => d.tlsStatus && tlsTone(d.tlsStatus) === 'warning',
  ).length;
  const issues = rows.length - healthy - pending - unchecked;
  if (rows.length === 0) {
    return {
      total: 0, healthy: 0, pending: 0, issues: 0, tone: 'warning',
      label: 'No domains',
      detail: 'No domain is recorded for this tenant yet.',
    };
  }
  if (issues === 0 && pending === 0 && unchecked === 0) {
    return {
      total: rows.length, healthy, pending, issues, tone: 'success',
      label: `TLS healthy ${healthy}/${rows.length}`,
      detail: 'HTTPS is serving on every domain.',
    };
  }
  if (issues === 0 && unchecked > 0 && pending === 0) {
    return {
      total: rows.length, healthy, pending, issues, tone: 'warning',
      label: `TLS not checked ${healthy}/${rows.length}`,
      detail: `${unchecked} domain${unchecked === 1 ? '' : 's'} not checked yet — Re-check probes HTTPS and records the result.`,
    };
  }
  if (issues === 0) {
    return {
      total: rows.length, healthy, pending, issues, tone: 'warning',
      label: `TLS issuing ${healthy}/${rows.length}`,
      detail: `${pending} domain${pending === 1 ? '' : 's'} still issuing — HTTPS is not ready there yet.`,
    };
  }
  const firstBad = rows.find((d) => tlsTone(d.tlsStatus) === 'danger');
  return {
    total: rows.length, healthy, pending, issues, tone: 'danger',
    label: `TLS failed ${healthy}/${rows.length}`,
    detail: `${issues} domain${issues === 1 ? '' : 's'} without working HTTPS${firstBad ? ` — first: ${firstBad.host}` : ''}.`,
  };
}

/* ------------------------------------------------------------------ */
/* Activity: human labels                                              */
/* ------------------------------------------------------------------ */

const ACTION_VERBS: Record<string, string> = {
  create: 'Created',
  created: 'Created',
  update: 'Updated',
  updated: 'Updated',
  delete: 'Deleted',
  deleted: 'Deleted',
  remove: 'Removed',
  removed: 'Removed',
  suspend: 'Suspended',
  suspended: 'Suspended',
  reactivate: 'Reactivated',
  reactivated: 'Reactivated',
  cancel: 'Cancelled',
  cancelled: 'Cancelled',
  approve: 'Approved',
  approved: 'Approved',
  reject: 'Rejected',
  rejected: 'Rejected',
  confirm: 'Confirmed',
  confirmed: 'Confirmed',
  attach: 'Attached',
  attached: 'Attached',
  detach: 'Detached',
  detached: 'Detached',
  extend: 'Extended',
  extended: 'Extended',
  impersonate: 'Impersonated',
  impersonated: 'Impersonated',
  reset: 'Reset',
  repair: 'Repaired',
  retry: 'Retried',
  restore: 'Restored',
  change: 'Changed',
  grant: 'Granted',
  revoke: 'Revoked',
  enable: 'Enabled',
  disable: 'Disabled',
  convert: 'Converted',
  export: 'Exported',
  login: 'Signed in',
  override: 'Overrode',
};

function humanWords(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[._\s-]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (lower === 'sms') return 'SMS';
      if (lower === 'api') return 'API';
      if (lower === 'tls') return 'TLS';
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

/**
 * Audit action key → sentence label. Keys arrive as "tenants.suspend",
 * "TENANT_SUSPENDED", "addOn.confirm" etc.; the raw key never shows.
 * "tenants.suspend" → "Tenant suspended", "feature.override" →
 * "Feature overrode" (verb last when the key is noun.verb).
 */
export function activityLabel(action: string, entity?: string | null): string {
  const parts = action.split(/[._]/).filter(Boolean);
  if (parts.length === 0) return entity ? humanWords(entity) : 'Activity';
  const last = parts[parts.length - 1].toLowerCase();
  const verb = ACTION_VERBS[last];
  if (verb && parts.length > 1) {
    const subject = humanWords(parts.slice(0, -1).join(' '));
    // Singularise a plain trailing "s" on the subject's last word
    // ("Tenants" → "Tenant"); leave words like "Status" alone.
    const singular = subject.replace(/([a-z])s$/i, (match, before: string) =>
      /ss$/i.test(subject) ? match : before,
    );
    return `${singular} ${verb.toLowerCase()}`;
  }
  if (verb) return verb;
  return humanWords(action);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Recorded-by: actor name/email, else a short id chip — never a raw UUID wall. */
export function actorLabel(entry: {
  actor?: { name?: string | null; email?: string | null } | null;
  actorId?: string | null;
  actorType?: string | null;
}): string {
  if (entry.actor?.name) return entry.actor.name;
  if (entry.actor?.email) return entry.actor.email;
  if (entry.actorId && UUID_RE.test(entry.actorId)) {
    return `Operator ${entry.actorId.slice(0, 8)}`;
  }
  if (entry.actorId) return entry.actorId;
  return entry.actorType ? humanWords(entry.actorType) : 'System';
}

/* ------------------------------------------------------------------ */
/* New tenant: slug + form validation                                  */
/* ------------------------------------------------------------------ */

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;

export function slugProblem(slug: string): string | null {
  const value = slug.trim().toLowerCase();
  if (!value) return 'Slug is required — it becomes the store address.';
  if (value.length < 3) return 'Slug must be at least 3 characters.';
  if (value.length > 30) return 'Slug must be at most 30 characters.';
  if (!SLUG_PATTERN.test(value)) {
    return 'Use lowercase letters, numbers or hyphens, starting and ending with a letter or number.';
  }
  return null;
}

export interface TenantCreateValues {
  name: string;
  slug: string;
  ownerEmail: string;
  ownerPhone: string;
  ownerPassword: string;
  /** Owner email already has a central account: link it,
   * password field does not apply and is never sent. */
  ownerExistingAccount?: boolean;
  planVersionId: string;
  trialDays: string;
}

export type TenantCreateErrors = Partial<
  Record<keyof TenantCreateValues, string>
>;

/** Inline validation for the new-tenant form (no native bubbles). */
export function validateTenantCreate(
  values: TenantCreateValues,
): TenantCreateErrors {
  const errors: TenantCreateErrors = {};
  if (values.name.trim().length < 2) {
    errors.name = 'Store name must be at least 2 characters.';
  }
  const slug = slugProblem(values.slug);
  if (slug) errors.slug = slug;
  const email = values.ownerEmail.trim();
  if (!email) errors.ownerEmail = 'Owner email is required.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.ownerEmail = 'Enter a valid owner email address.';
  }
  const phone = values.ownerPhone.trim();
  if (phone && !/^\+?[0-9][0-9\s-]{6,}$/.test(phone)) {
    errors.ownerPhone = 'Enter a valid phone number, or leave it empty.';
  }
  if (values.ownerExistingAccount) {
    // Existing account: current password stays; nothing to set.
  } else if (values.ownerPassword.length < 8) {
    errors.ownerPassword = 'Owner password must be at least 8 characters.';
  } else if (values.ownerPassword.length > 72) {
    errors.ownerPassword = 'Owner password must be at most 72 characters.';
  }
  if (!values.planVersionId) {
    errors.planVersionId = 'Choose a plan for this tenant.';
  }
  const trial = values.trialDays.trim();
  if (trial) {
    const days = Number(trial);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      errors.trialDays = 'Trial days must be a whole number, 1–365.';
    }
  }
  return errors;
}

/* Tenants-list row/bulk actions (Lane D, cycle-next §2.2/§4) */
export type TenantStatusAction = 'suspend' | 'reactivate';
/** One-click lifecycle action; null = absent (hidden), never disabled. */
export function tenantStatusAction(status: string): TenantStatusAction | null {
  if (status === 'SUSPENDED') return 'reactivate';
  if (status === 'ACTIVE' || status === 'TRIAL' || status === 'PAST_DUE') return 'suspend';
  return null;
}
/** Selected tenants eligible for a bulk action (skips already-in-state/terminal). */
export function bulkStatusTargets<T extends { id: string; status: string }>(
  tenants: T[], selected: string[], action: TenantStatusAction,
): T[] {
  return tenants.filter((t) => selected.includes(t.id) && tenantStatusAction(t.status) === action);
}
