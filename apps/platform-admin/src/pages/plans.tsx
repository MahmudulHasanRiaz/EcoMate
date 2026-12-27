import { useEffect, useState } from 'react';
import { Layers } from 'lucide-react';
import { useAuth } from '../auth';
import { errorMessage, readJson } from '../lib/api';
import { formatDate, formatStatus, planLabel } from '../lib/format';
import { parsePricingDocument, pricingSummary } from '../lib/pricing';
import type { Plan, PlanVersion } from '../types';
import {
  buildPricingBody,
  EMPTY_PRICING_FORM,
  PricingFields,
  pricingFormFrom,
  type PricingForm,
} from './plans-pricing';
import {
  FeaturePicker,
  type FeaturePickerState,
} from '../components/feature-picker';
import {
  archiveBlockReason,
  isArchivedOrTestPlan,
  planCardAction,
  signupDefaultBlockReason,
} from '../lib/plan-guards';

export { isArchivedOrTestPlan, signupDefaultBlockReason };
import { LimitsFields } from '../components/limits-fields';
import {
  emptyLimitValues,
  exampleLimitsForSlug,
  fillBlankStoreLimits,
  limitsToBody,
  splitLimits,
} from '../lib/limits';
import {
  CollapsibleCard,
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  Modal,
  PageHeader,
  ReadOnlyNotice,
  Skeleton,
  StatusBadge,
} from '../components/ui';

interface VersionForm {
  price: string;
  currency: string;
  trialDays: string;
  graceDays: string;
  features: string[];
  /** Slice 3: plan media-retention extension in days ('' = 30-day default). */
  mediaRetentionDays: string;
  /** Per-limit input strings; '' = unlimited. */
  limits: Record<string, string>;
  /** Stored keys outside the catalogue, preserved verbatim on save. */
  limitsExtra: Record<string, number>;
}

const EMPTY_VERSION: VersionForm = {
  price: '0',
  currency: 'BDT',
  trialDays: '',
  graceDays: '',
  features: [],
  limits: emptyLimitValues(),
  limitsExtra: {},
  mediaRetentionDays: '',
};

function versionFormFrom(version: PlanVersion): VersionForm {
  const { values, extra } = splitLimits(
    (version.limits ?? {}) as Record<string, unknown>,
  );
  const limits = (version.limits ?? {}) as Record<string, unknown>;
  const mediaRetentionDays =
    typeof limits.mediaRetentionDays === 'number'
      ? String(limits.mediaRetentionDays)
      : '';
  return {
    price: String(version.price),
    currency: version.currency,
    trialDays: String(version.trialDays ?? ''),
    graceDays:
      version.graceDays === null || version.graceDays === undefined
        ? ''
        : String(version.graceDays),
    features: [...(version.features ?? [])],
    limits: values,
    limitsExtra: extra,
    mediaRetentionDays,
  };
}

/** Parses the version form into an API body; returns a message on bad input. */
function parseVersionForm(
  form: VersionForm,
  pricing: PricingForm,
): { body: Record<string, unknown> } | { error: string } {
  const price = Number(form.price);
  if (!Number.isFinite(price) || price < 0) {
    return { error: 'Price must be a number of 0 or more.' };
  }
  const currency = form.currency.trim() || 'BDT';
  // The pricing document drives price (baseFee) and interval
  // (billingCycle) on the server — the interval fields here are derived
  // from the cycle, never typed separately, so they cannot disagree.
  const priced = buildPricingBody(pricing, price, currency);
  if ('error' in priced) return priced;
  const body: Record<string, unknown> = {
    price,
    currency,
    ...priced.body,
  };
  if (form.trialDays.trim() !== '') {
    const days = Number(form.trialDays);
    if (!Number.isInteger(days) || days < 0) {
      return { error: 'Trial days must be a whole number of 0 or more.' };
    }
    body.trialDays = days;
  }
  if (form.graceDays.trim() !== '') {
    const days = Number(form.graceDays);
    if (!Number.isInteger(days) || days < 0) {
      return { error: 'Grace days must be a whole number of 0 or more.' };
    }
    body.graceDays = days;
  }
  body.features = [...form.features];
  // Structured limits (Boss D2): the form is fully explicit — the body
  // always carries the limits object, even when empty, so a save means
  // exactly what the form shows (blank = unlimited).
  const parsedLimits = limitsToBody(form.limits, form.limitsExtra);
  if ('error' in parsedLimits) return parsedLimits;
  body.limits = parsedLimits.body;
  // Slice 3: plan media-retention extension — a dedicated field merged
  // into limits.mediaRetentionDays so operators never hand-edit JSON
  // for it. Empty = no plan value (30-day default, unless a tenant
  // override applies). Must be 30–3650: retention can only be extended.
  if (form.mediaRetentionDays.trim() !== '') {
    const days = Number(form.mediaRetentionDays);
    if (!Number.isInteger(days) || days < 30 || days > 3650) {
      return {
        error: 'Media retention must be a whole number between 30 and 3650 days.',
      };
    }
    body.limits = {
      ...(body.limits as Record<string, number>),
      mediaRetentionDays: days,
    };
  }
  return { body };
}

function VersionFields({
  form,
  onChange,
  pricing,
  onPricingChange,
  onPickerState,
}: {
  form: VersionForm;
  onChange: (next: VersionForm) => void;
  pricing: PricingForm;
  onPricingChange: (next: PricingForm) => void;
  onPickerState?: (state: FeaturePickerState) => void;
}) {
  const set = (patch: Partial<VersionForm>) => onChange({ ...form, ...patch });
  return (
    <>
      <div className="inline-form">
        <label>
          Base fee
          <input
            type="number"
            min={0}
            step="0.01"
            value={form.price}
            onChange={(event) => set({ price: event.target.value })}
            required
          />
        </label>
        <label>
          Currency
          <input
            value={form.currency}
            onChange={(event) => set({ currency: event.target.value })}
            placeholder="BDT"
          />
        </label>
        <label>
          Trial days
          <input
            type="number"
            min={0}
            step={1}
            value={form.trialDays}
            onChange={(event) => set({ trialDays: event.target.value })}
            placeholder="Platform default"
          />
        </label>
        <label>
          Grace days
          <input
            type="number"
            min={0}
            step={1}
            value={form.graceDays}
            onChange={(event) => set({ graceDays: event.target.value })}
            placeholder="Platform default"
          />
        </label>
        <label>
          Media retention (days)
          <input
            type="number"
            min={30}
            max={3650}
            step={1}
            value={form.mediaRetentionDays}
            onChange={(event) =>
              set({ mediaRetentionDays: event.target.value })
            }
            placeholder="30-day default"
          />
        </label>
        <div className="feature-picker-field">
          <span className="field-label">Features</span>
          <FeaturePicker
            value={form.features}
            onChange={(features) => set({ features })}
            onStateChange={onPickerState}
          />
        </div>
        <LimitsFields
          values={form.limits}
          extra={form.limitsExtra}
          onChange={(limits) => set({ limits })}
        />
      </div>
      <PricingFields
        form={pricing}
        onChange={onPricingChange}
        currency={form.currency.trim() || 'BDT'}
        baseFee={Number.isFinite(Number(form.price)) ? Number(form.price) : undefined}
      />
    </>
  );
}

export function PlansPage() {
  const { api, session } = useAuth();
  const canWrite = session?.user.role === 'SUPERADMIN' || session?.user.role === 'BILLING';
  const [planSearch, setPlanSearch] = useState('');
  const [plans, setPlans] = useState<Plan[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    planId: string;
    versionId: string;
    affected: number;
    tenants: { tenantName: string; tenantSlug: string; status: string }[];
  } | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Plan | null>(null);
  const [newVersionFor, setNewVersionFor] = useState<Plan | null>(null);
  const [archiving, setArchiving] = useState<Plan | null>(null);
  const [restoring, setRestoring] = useState<Plan | null>(null);
  const [defaultWarning, setDefaultWarning] = useState<{
    plan: Plan;
    version: PlanVersion;
  } | null>(null);

  // Create-plan form state.
  const [createSlug, setCreateSlug] = useState('');
  const [createName, setCreateName] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createPublic, setCreatePublic] = useState(false);
  const [createFree, setCreateFree] = useState(false);
  const [createBadge, setCreateBadge] = useState('');
  const [createSortOrder, setCreateSortOrder] = useState('');
  const [createVersion, setCreateVersion] = useState<VersionForm>(EMPTY_VERSION);
  const [createPricing, setCreatePricing] =
    useState<PricingForm>(EMPTY_PRICING_FORM);

  // Edit-plan form state.
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editActive, setEditActive] = useState(true);
  const [editPublic, setEditPublic] = useState(true);
  const [editFree, setEditFree] = useState(false);
  const [editBadge, setEditBadge] = useState('');
  const [editSortOrder, setEditSortOrder] = useState('');

  // New-version form state.
  const [versionForm, setVersionForm] = useState<VersionForm>(EMPTY_VERSION);
  const [versionPricing, setVersionPricing] =
    useState<PricingForm>(EMPTY_PRICING_FORM);
  // §34 unchanged = disabled: snapshot of the prefilled version form;
  // Create version stays disabled until something actually differs.
  const [versionSnapshot, setVersionSnapshot] = useState('');

  // Feature-picker load/stale state per form: Create stays
  // disabled while the catalogue loads and while stale keys
  // would make the save fail.
  const [createPicker, setCreatePicker] = useState<FeaturePickerState>({
    loading: true,
    unknown: [],
  });
  const [versionPicker, setVersionPicker] = useState<FeaturePickerState>({
    loading: true,
    unknown: [],
  });

  // §34 enabled-empty / unchanged gating (one untouched click must
  // never create a near-empty plan or a silent duplicate version).
  const createPlanValid =
    createName.trim().length >= 2 &&
    /^[a-z0-9]+(-[a-z0-9]+)*$/.test(createSlug.trim()) &&
    (createFree || Number(createVersion.price) > 0);
  const editPlanDirty =
    editing !== null &&
    (editName.trim() !== editing.name ||
      editDescription.trim() !== (editing.description ?? '') ||
      editActive !== editing.isActive ||
      editPublic !== editing.isPublic ||
      editFree !== editing.isFree ||
      editBadge.trim() !== (editing.badge ?? '') ||
      editSortOrder.trim() !== String(editing.sortOrder ?? 0));
  const versionChanged =
    versionSnapshot !== '' &&
    JSON.stringify({ form: versionForm, pricing: versionPricing }) !==
      versionSnapshot;

  const load = () => {
    setLoading(true);
    api('/plans')
      .then((response) => readJson<Plan[]>(response))
      .then((result) => setPlans(result))
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function previewApply(planId: string, versionId: string) {
    setBusy(`preview:${versionId}`);
    setError(null);
    setNotice(null);
    try {
      const response = await api(`/plans/${planId}/versions/${versionId}/apply`, {
        method: 'POST',
        body: JSON.stringify({ dryRun: true }),
      });
      const result = await readJson<{
        affected: number;
        tenants: { tenantName: string; tenantSlug: string; status: string }[];
      }>(response);
      setPreview({ planId, versionId, ...result });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function applyVersion() {
    if (!preview) return;
    setBusy(`apply:${preview.versionId}`);
    setError(null);
    try {
      const response = await api(
        `/plans/${preview.planId}/versions/${preview.versionId}/apply`,
        { method: 'POST', body: JSON.stringify({ dryRun: false }) },
      );
      const result = await readJson<{ affected: number }>(response);
      setNotice(
        `Plan version applied to ${result.affected} subscription${result.affected === 1 ? '' : 's'}.`,
      );
      setPreview(null);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function setDefaultVersion(planId: string, versionId: string) {
    setBusy(`default:${versionId}`);
    setError(null);
    setNotice(null);
    try {
      await api(`/plans/${planId}/versions/${versionId}/set-default`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      setNotice('Signup default updated. New signups provision onto this version.');
      setDefaultWarning(null);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function requestDefaultVersion(plan: Plan, version: PlanVersion) {
    const blocked = signupDefaultBlockReason(plan, version);
    if (blocked) {
      setError(blocked);
      return;
    }
    // A private plan as the signup default is allowed but usually a
    // mistake (new signups land on a plan nobody can see) — warn first.
    if (!plan.isPublic) {
      setDefaultWarning({ plan, version });
      return;
    }
    void setDefaultVersion(plan.id, version.id);
  }

  function openCreate() {
    setCreateSlug('');
    setCreateName('');
    setCreateDescription('');
    setCreatePublic(false);
    setCreateFree(false);
    setCreateBadge('');
    setCreateSortOrder('');
    setCreateVersion(EMPTY_VERSION);
    setCreatePricing(EMPTY_PRICING_FORM);
    setError(null);
    setCreatePicker({ loading: true, unknown: [] });
    setCreating(true);
  }

  function handleCreateSlugChange(value: string) {
    const slug = value.toLowerCase();
    setCreateSlug(slug);
    // Boss D2: a known package slug prefills the per-provider store
    // limits with the EXAMPLE defaults (Starter 1 / Growth 2 / Scale 3
    // per integration, PAYG + trial 0) — blank fields only, never
    // overwriting a value the operator already typed. Every value
    // stays editable; these are starting points, not fixed rules.
    const example = exampleLimitsForSlug(slug);
    if (example) {
      setCreateVersion((current) => ({
        ...current,
        limits: fillBlankStoreLimits(current.limits, example),
      }));
    }
  }

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseVersionForm(createVersion, createPricing);
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy('create');
    setError(null);
    try {
      const body: Record<string, unknown> = {
        slug: createSlug.trim().toLowerCase(),
        name: createName.trim(),
        description: createDescription.trim() || undefined,
        isPublic: createPublic,
        isFree: createFree,
        badge: createBadge.trim() || undefined,
        ...parsed.body,
      };
      if (createSortOrder.trim() !== '') {
        body.sortOrder = Number(createSortOrder);
      }
      await api('/plans', { method: 'POST', body: JSON.stringify(body) }).then(
        (r) => readJson(r),
      );
      setNotice(`Plan "${createName.trim()}" created with its first version.`);
      setCreating(false);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function openEdit(plan: Plan) {
    setEditName(plan.name);
    setEditDescription(plan.description ?? '');
    setEditActive(plan.isActive);
    setEditPublic(plan.isPublic);
    setEditFree(plan.isFree);
    setEditBadge(plan.badge ?? '');
    setEditSortOrder(String(plan.sortOrder ?? 0));
    setError(null);
    setEditing(plan);
  }

  async function submitEdit(event: React.FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setBusy('edit');
    setError(null);
    try {
      const body: Record<string, unknown> = {
        name: editName.trim(),
        description: editDescription.trim(),
        isActive: editActive,
        isPublic: editPublic,
        isFree: editFree,
        badge: editBadge.trim(),
      };
      if (editSortOrder.trim() !== '') body.sortOrder = Number(editSortOrder);
      await api(`/plans/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }).then((r) => readJson(r));
      setNotice(`Plan "${editName.trim()}" updated.`);
      setEditing(null);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function openNewVersion(plan: Plan) {
    const current = plan.currentVersion ?? plan.versions[0] ?? null;
    const form = current ? versionFormFrom(current) : EMPTY_VERSION;
    const pricing = current
      ? pricingFormFrom(
          parsePricingDocument(current.pricing),
          current.interval,
          current.intervalDays,
        )
      : EMPTY_PRICING_FORM;
    setVersionForm(form);
    setVersionPricing(pricing);
    setVersionSnapshot(JSON.stringify({ form, pricing }));
    setError(null);
    setVersionPicker({ loading: true, unknown: [] });
    setNewVersionFor(plan);
  }

  async function submitNewVersion(event: React.FormEvent) {
    event.preventDefault();
    if (!newVersionFor) return;
    const parsed = parseVersionForm(versionForm, versionPricing);
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy('version');
    setError(null);
    try {
      await api(`/plans/${newVersionFor.id}/versions`, {
        method: 'POST',
        body: JSON.stringify(parsed.body),
      }).then((r) => readJson(r));
      setNotice(
        `New version created for "${newVersionFor.name}". Existing subscriptions stay on their version until you apply it.`,
      );
      setNewVersionFor(null);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function archivePlan() {
    if (!archiving) return;
    setBusy(`archive:${archiving.id}`);
    setError(null);
    try {
      await api(`/plans/${archiving.id}/archive`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      setNotice(`Plan "${archiving.name}" archived.`);
      setArchiving(null);
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function restorePlan(plan: Plan) {
    setBusy(`restore:${plan.id}`);
    setError(null);
    setNotice(null);
    try {
      await api(`/plans/${plan.id}/restore`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      setNotice(
        plan.isPublic
          ? `Plan "${plan.name}" restored and active.`
          : `Plan "${plan.name}" restored and active — still private; publish it via Edit plan when ready.`,
      );
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Catalog"
        title="Plans"
        description="Versioned pricing and feature sets. New versions never move existing subscriptions until you apply them."
        actions={
          <button
            type="button"
            className="button button--primary"
            onClick={openCreate}
            disabled={!canWrite}
          >
            New plan
          </button>
        }
      />
      {error ? <ErrorNote message={error} /> : null}
      {!canWrite ? <ReadOnlyNotice text="Read-only for your role — SUPERADMIN or BILLING can change plans." /> : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}
      <div className="toolbar">
        <label className="toolbar-search">
          <span className="sr-only">Search plans</span>
          <input value={planSearch} onChange={(event) => setPlanSearch(event.target.value)} placeholder="Search plans" aria-label="Search plans" />
        </label>
      </div>
      {loading && plans.length === 0 ? <Skeleton /> : null}
      {!loading && plans.length === 0 ? (
        <EmptyState icon={Layers} title="No plans yet">
          Create the first plan — signups and admin-created tenants need
          one.
        </EmptyState>
      ) : null}
      {preview ? (
        <section className="card">
          <div className="card-head">
            <div>
              <h2>Apply this version to existing subscriptions?</h2>
              <p>
                {preview.affected} subscription
                {preview.affected === 1 ? '' : 's'} on older versions of this
                plan will move to the selected version. New signups follow the
                signup-default version; this only moves existing tenants.
              </p>
            </div>
            <div className="button-row">
              <button
                type="button"
                className="button button--accent"
                onClick={() => void applyVersion()}
                disabled={!!busy || preview.affected === 0}
              >
                {busy === `apply:${preview.versionId}`
                  ? 'Applying…'
                  : `Apply to ${preview.affected}`}
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setPreview(null)}
              >
                Cancel
              </button>
            </div>
          </div>
          {preview.tenants.length > 0 ? (
            <ul className="muted-note">
              {preview.tenants.slice(0, 10).map((tenant) => (
                <li key={tenant.tenantSlug}>
                  {tenant.tenantName} ({tenant.tenantSlug}) — {formatStatus(tenant.status)}
                </li>
              ))}
              {preview.tenants.length > 10 ? (
                <li>…and {preview.tenants.length - 10} more</li>
              ) : null}
            </ul>
          ) : (
            <p className="muted-note">
              No existing subscriptions are on an older version of this plan.
            </p>
          )}
        </section>
      ) : null}
      {(() => {
        const searched = plans.filter((plan) =>
          `${plan.name} ${plan.slug}`.toLowerCase().includes(planSearch.trim().toLowerCase()),
        );
        const mainPlans = searched.filter((plan) => !isArchivedOrTestPlan(plan));
        const archivedPlans = searched.filter(isArchivedOrTestPlan);
        const renderPlanCard = (plan: Plan) => {
          const version = plan.currentVersion ?? plan.versions[0] ?? null;
          return (
            <article className="card plan-card" key={plan.id}>
              <div className="plan-head">
                <div>
                  <p className="eyebrow">{plan.slug}</p>
                  {/* R-PLANS: the heading opens the edit dialog, same as the
                      card's Edit plan button — a heading that does nothing
                      on click reads as broken. */}
                  <h2>
                    <button
                      type="button"
                      className="plan-title"
                      onClick={() => openEdit(plan)}
                      disabled={!canWrite || !!busy}
                      aria-label={`Edit plan ${plan.name}`}
                    >
                      {plan.name}
                    </button>
                  </h2>
                </div>
                {plan.badge ? <span className="badge">{plan.badge}</span> : null}
              </div>
              <p className="muted-note">{plan.description || 'No description'}</p>
              <dl className="facts">
                <div>
                  <dt>Current</dt>
                  <dd>{planLabel(version)}</dd>
                </div>
                <div>
                  <dt>Pricing</dt>
                  <dd>
                    {version
                      ? pricingSummary(parsePricingDocument(version.pricing), {
                          price: version.price,
                          currency: version.currency,
                          interval: version.interval,
                          intervalDays: version.intervalDays,
                        })
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt>Trial</dt>
                  <dd>{version?.trialDays ?? 0} days</dd>
                </div>
                <div>
                  <dt>Features</dt>
                  <dd>{version?.features.length ?? 0}</dd>
                </div>
                <div>
                  <dt>Visibility</dt>
                  <dd>
                    <span className="badge badge--neutral">
                      {plan.isPublic ? 'Public' : 'Private'}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd>
                    <StatusBadge
                      status={plan.isActive ? 'ACTIVE' : 'INACTIVE'}
                    />
                  </dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>{formatDate(plan.createdAt)}</dd>
                </div>
              </dl>
              <p className="muted-note">
                {plan.versions.length} version{plan.versions.length === 1 ? '' : 's'}
              </p>
              <ul className="muted-note">
                {plan.versions.map((v) => (
                  <li key={v.id}>
                    v{v.version} —{' '}
                    {pricingSummary(parsePricingDocument(v.pricing), {
                      price: v.price,
                      currency: v.currency,
                      interval: v.interval,
                      intervalDays: v.intervalDays,
                    })}
                    {v.archivedAt ? ' (archived)' : ''}
                    {v.isDefault ? (
                      <span className="badge badge--accent">Signup default</span>
                    ) : !v.archivedAt ? (
                      <>
                        <button
                          type="button"
                          className="button button--ghost button--sm"
                          onClick={() => requestDefaultVersion(plan, v)}
                          disabled={
                            !canWrite ||
                            !!busy ||
                            signupDefaultBlockReason(plan, v) !== null
                          }
                          title={signupDefaultBlockReason(plan, v) ?? undefined}
                        >
                          {busy === `default:${v.id}`
                            ? 'Setting…'
                            : 'Set as signup default'}
                        </button>
                        {signupDefaultBlockReason(plan, v) ? (
                          <span className="sub">
                            {signupDefaultBlockReason(plan, v)}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
              <div className="button-row">
                <button
                  type="button"
                  className="button"
                  onClick={() => openEdit(plan)}
                  disabled={!canWrite || !!busy}
                >
                  Edit plan
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() => openNewVersion(plan)}
                  disabled={!canWrite || !!busy}
                >
                  New version
                </button>
                {planCardAction(plan) === 'restore' ? (
                  <button
                    type="button"
                    className="button button--accent"
                    onClick={() => setRestoring(plan)}
                    disabled={!canWrite || !!busy}
                  >
                    {busy === `restore:${plan.id}` ? 'Restoring…' : 'Restore'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button button--danger"
                    onClick={() => setArchiving(plan)}
                    disabled={
                      !canWrite || !!busy || archiveBlockReason(plan) !== null
                    }
                    title={archiveBlockReason(plan) ?? undefined}
                  >
                    Archive
                  </button>
                )}
              </div>
              {archiveBlockReason(plan) && plan.isActive ? (
                <p className="muted-note">{archiveBlockReason(plan)}</p>
              ) : null}
              {plan.versions.length > 1 && version ? (
                <div className="button-row">
                  <button
                    type="button"
                    className="button"
                    onClick={() => void previewApply(plan.id, version.id)}
                    disabled={!canWrite || !!busy}
                  >
                    {busy === `preview:${version.id}`
                      ? 'Checking…'
                      : `Apply v${version.version} to existing subscriptions`}
                  </button>
                </div>
              ) : null}
            </article>
          );
        };
        return (
          <>
            <section className="plan-grid">{mainPlans.map(renderPlanCard)}</section>
            {archivedPlans.length > 0 ? (
              <CollapsibleCard
                title={`Archived / test plans (${archivedPlans.length})`}
                description="Inactive and test plans are kept out of the main list."
              >
                <section className="plan-grid">
                  {archivedPlans.map(renderPlanCard)}
                </section>
              </CollapsibleCard>
            ) : null}
          </>
        );
      })()}

      <Modal
        open={creating}
        title="New plan"
        wide
        onClose={() => setCreating(false)}
      >
        <form onSubmit={submitCreate}>
          <div className="inline-form">
            <label>
              Name
              <input
                value={createName}
                onChange={(event) => setCreateName(event.target.value)}
                placeholder="Growth"
                required
                minLength={2}
              />
            </label>
            <label>
              Slug
              <input
                value={createSlug}
                onChange={(event) =>
                  handleCreateSlugChange(event.target.value)
                }
                placeholder="growth"
                required
                pattern="[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])"
                title="3–60 lowercase letters, numbers or hyphens"
              />
            </label>
            <label>
              Description
              <input
                value={createDescription}
                onChange={(event) => setCreateDescription(event.target.value)}
                placeholder="For growing stores"
              />
            </label>
            <label>
              Badge (optional)
              <input
                value={createBadge}
                onChange={(event) => setCreateBadge(event.target.value)}
                placeholder="Most popular"
              />
            </label>
            <label>
              Sort order
              <input
                type="number"
                min={0}
                value={createSortOrder}
                onChange={(event) => setCreateSortOrder(event.target.value)}
                placeholder="0"
              />
            </label>
          </div>
          <div className="domain-flags">
            <label>
              <input
                type="checkbox"
                checked={createPublic}
                onChange={(event) => setCreatePublic(event.target.checked)}
              />
              Public (shown on signup)
            </label>
            <label>
              <input
                type="checkbox"
                checked={createFree}
                onChange={(event) => setCreateFree(event.target.checked)}
              />
              Free plan
            </label>
          </div>
          <h3 className="subhead">First version</h3>
          <VersionFields
            form={createVersion}
            onChange={setCreateVersion}
            pricing={createPricing}
            onPricingChange={setCreatePricing}
            onPickerState={setCreatePicker}
          />
          {createPicker.unknown.length > 0 ? (
            <p className="muted-note" role="alert">
              Remove stale feature keys before creating:{' '}
              {createPicker.unknown.join(', ')}
            </p>
          ) : null}
          <div className="form-actions">
            <button
              type="submit"
              className="button button--accent"
              disabled={
                busy === 'create' ||
                createPicker.loading ||
                createPicker.unknown.length > 0 ||
                !createPlanValid
              }
              title={
                createPlanValid
                  ? undefined
                  : 'Name, slug and a price (or Free) are required'
              }
            >
              {busy === 'create'
                ? 'Creating…'
                : createPicker.loading
                  ? 'Loading features…'
                  : 'Create plan'}
            </button>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={editing !== null}
        title={editing ? `Edit ${editing.name}` : 'Edit plan'}
        wide
        onClose={() => setEditing(null)}
      >
        {editing ? (
          <form onSubmit={submitEdit}>
            <div className="inline-form">
              <label>
                Name
                <input
                  value={editName}
                  onChange={(event) => setEditName(event.target.value)}
                  required
                  minLength={2}
                />
              </label>
              <label>
                Description
                <input
                  value={editDescription}
                  onChange={(event) => setEditDescription(event.target.value)}
                />
              </label>
              <label>
                Badge
                <input
                  value={editBadge}
                  onChange={(event) => setEditBadge(event.target.value)}
                />
              </label>
              <label>
                Sort order
                <input
                  type="number"
                  min={0}
                  value={editSortOrder}
                  onChange={(event) => setEditSortOrder(event.target.value)}
                />
              </label>
            </div>
            <div className="domain-flags">
              <label>
                <input
                  type="checkbox"
                  checked={editActive}
                  onChange={(event) => setEditActive(event.target.checked)}
                />
                Active
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={editPublic}
                  onChange={(event) => setEditPublic(event.target.checked)}
                />
                Public (shown on signup)
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={editFree}
                  onChange={(event) => setEditFree(event.target.checked)}
                />
                Free plan
              </label>
            </div>
            <p className="muted-note muted-note--gap-top">
              Price, features and limits live on versions — create a new
              version to change them.
            </p>
            <div className="form-actions">
              <button
                type="submit"
                className="button button--accent"
                disabled={busy === 'edit' || !editPlanDirty}
                title={editPlanDirty ? undefined : 'Nothing changed yet'}
              >
                {busy === 'edit' ? 'Saving…' : 'Save changes'}
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setEditing(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal
        open={newVersionFor !== null}
        title={
          newVersionFor ? `New version — ${newVersionFor.name}` : 'New version'
        }
        wide
        onClose={() => setNewVersionFor(null)}
      >
        {newVersionFor ? (
          <form onSubmit={submitNewVersion}>
            <VersionFields
              form={versionForm}
              onChange={setVersionForm}
              pricing={versionPricing}
              onPricingChange={setVersionPricing}
              onPickerState={setVersionPicker}
            />
            {versionPicker.unknown.length > 0 ? (
              <p className="muted-note" role="alert">
                Remove stale feature keys before creating:{' '}
                {versionPicker.unknown.join(', ')}
              </p>
            ) : null}
            <div className="form-actions">
              <button
                type="submit"
                className="button button--accent"
                disabled={
                  busy === 'version' ||
                  versionPicker.loading ||
                  versionPicker.unknown.length > 0 ||
                  !versionChanged
                }
                title={
                  versionChanged
                    ? undefined
                    : 'Change something first — an identical copy is never created silently'
                }
              >
                {busy === 'version'
                  ? 'Creating…'
                  : versionPicker.loading
                    ? 'Loading features…'
                    : 'Create version'}
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setNewVersionFor(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}
      </Modal>

      {restoring ? (
        <ConfirmDialog
          open
          title={`Restore ${restoring.name}?`}
          body={
            restoring.isPublic
              ? 'The plan becomes active and visible on signup again.'
              : 'The plan becomes active again and stays private until published.'
          }
          confirmLabel="Restore plan"
          busy={busy === `restore:${restoring.id}`}
          onConfirm={async () => {
            const plan = restoring;
            setRestoring(null);
            await restorePlan(plan);
          }}
          onClose={() => setRestoring(null)}
        />
      ) : null}

      {archiving ? (
        <ConfirmDialog
          open
          title={`Archive ${archiving.name}?`}
          body="The plan stops being offered to new signups. Existing subscriptions are not moved."
          confirmLabel="Archive plan"
          danger
          busy={busy === `archive:${archiving.id}`}
          onConfirm={() => void archivePlan()}
          onClose={() => setArchiving(null)}
        />
      ) : null}

      {defaultWarning ? (
        <ConfirmDialog
          open
          title="Private plan as signup default?"
          body={`"${defaultWarning.plan.name}" is private — it is not shown on signup. Making v${defaultWarning.version.version} the signup default means new signups provision onto a plan nobody can see. That is allowed, but usually a mistake.`}
          confirmLabel="Set as signup default anyway"
          busy={busy === `default:${defaultWarning.version.id}`}
          onConfirm={() =>
            void setDefaultVersion(
              defaultWarning.plan.id,
              defaultWarning.version.id,
            )
          }
          onClose={() => setDefaultWarning(null)}
        />
      ) : null}
    </>
  );
}
