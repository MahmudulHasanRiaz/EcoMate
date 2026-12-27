import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Puzzle } from 'lucide-react';
import { useAuth } from '../auth';
import { plainActionError, readJson } from '../lib/api';
import { formatDate, formatMoney } from '../lib/format';
import type {
  AddOn,
  ConvertFeatureResult,
  Page,
  SubscriptionAddOn,
  Tenant,
} from '../types';
import {
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  Modal,
  PageHeader,
  ReadOnlyNotice,
  SearchableSelect,
  Skeleton,
  StatusBadge,
} from '../components/ui';
import {
  FeaturePicker,
  type FeaturePickerState,
} from '../components/feature-picker';
import { placeholderPricedAddOnIds } from '../lib/add-on-placeholder';
import { LimitsFields } from '../components/limits-fields';
import {
  emptyLimitValues,
  limitsToBody,
  splitLimits,
} from '../lib/limits';

interface AddOnForm {
  slug: string;
  name: string;
  description: string;
  price: string;
  currency: string;
  interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';
  intervalDays: string;
  features: string[];
  /** Per-limit input strings; '' = unlimited. */
  limits: Record<string, string>;
  /** Stored keys outside the catalogue, preserved verbatim on save. */
  limitsExtra: Record<string, number>;
  isPublic: boolean;
  sortOrder: string;
  meteringEnabled: boolean;
  meteringIncluded: string;
  meteringRate: string;
  meteringMinimum: string;
}

const EMPTY_FORM: AddOnForm = {
  slug: '',
  name: '',
  description: '',
  price: '',
  currency: 'BDT',
  interval: 'MONTHLY',
  intervalDays: '30',
  features: [],
  limits: emptyLimitValues(),
  limitsExtra: {},
  isPublic: false,
  sortOrder: '',
  meteringEnabled: false,
  meteringIncluded: '0',
  meteringRate: '',
  meteringMinimum: '',
};

function formFrom(addOn: AddOn): AddOnForm {
  const { values, extra } = splitLimits(
    (addOn.limits ?? {}) as Record<string, unknown>,
  );
  return {
    slug: addOn.slug,
    name: addOn.name,
    description: addOn.description ?? '',
    price: String(addOn.price),
    currency: addOn.currency,
    interval:
      addOn.interval === 'YEARLY' ||
      addOn.interval === 'CUSTOM' ||
      addOn.interval === 'ONE_TIME'
        ? addOn.interval
        : 'MONTHLY',
    intervalDays: String(addOn.intervalDays ?? 30),
    features: [...(addOn.features ?? [])],
    limits: values,
    limitsExtra: extra,
    isPublic: addOn.isPublic,
    sortOrder: String(addOn.sortOrder ?? 0),
    meteringEnabled: !!addOn.metering,
    meteringIncluded: String(addOn.metering?.included ?? 0),
    meteringRate:
      addOn.metering?.ratePerUnit !== undefined
        ? String(addOn.metering.ratePerUnit)
        : '',
    meteringMinimum:
      addOn.metering?.minimumMonthly !== undefined &&
      addOn.metering.minimumMonthly !== null
        ? String(addOn.metering.minimumMonthly)
        : '',
  };
}

function parseForm(
  form: AddOnForm,
  isCreate: boolean,
): { body: Record<string, unknown> } | { error: string } {
  const body: Record<string, unknown> = {};
  if (isCreate) {
    const slug = form.slug.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/.test(slug)) {
      return {
        error: 'Slug must be 3–60 lowercase letters, numbers or hyphens.',
      };
    }
    body.slug = slug;
  }
  if (form.name.trim().length < 2) {
    return { error: 'Name must be at least 2 characters.' };
  }
  body.name = form.name.trim();
  if (form.description.trim() !== '') body.description = form.description.trim();
  const price = Number(form.price);
  if (!Number.isFinite(price) || price < 0) {
    return { error: 'Price must be a number of 0 or more.' };
  }
  body.price = price;
  body.currency = form.currency.trim() || 'BDT';
  body.interval = form.interval;
  if (form.interval === 'CUSTOM') {
    const days = Number(form.intervalDays);
    if (!Number.isInteger(days) || days < 1) {
      return { error: 'Custom period needs days (1 or more).' };
    }
    body.intervalDays = days;
  }
  body.features = [...form.features];
  // Structured limits: the form is fully explicit — the body always
  // carries the limits object, even when empty, so a save means
  // exactly what the form shows (blank = unlimited).
  const parsedLimits = limitsToBody(form.limits, form.limitsExtra);
  if ('error' in parsedLimits) return parsedLimits;
  body.limits = parsedLimits.body;
  body.isPublic = form.isPublic;
  if (form.sortOrder.trim() !== '') {
    const order = Number(form.sortOrder);
    if (!Number.isInteger(order)) {
      return { error: 'Sort order must be a whole number.' };
    }
    body.sortOrder = order;
  }
  if (form.meteringEnabled) {
    const included = Number(form.meteringIncluded);
    const rate = Number(form.meteringRate);
    if (!Number.isInteger(included) || included < 0) {
      return { error: 'Included units must be a whole number of 0 or more.' };
    }
    if (!Number.isFinite(rate) || rate < 0) {
      return { error: 'Per-order rate must be a number of 0 or more.' };
    }
    let minimum: number | null = null;
    if (form.meteringMinimum.trim() !== '') {
      minimum = Number(form.meteringMinimum);
      if (!Number.isFinite(minimum) || minimum < 0) {
        return { error: 'Minimum monthly must be a number of 0 or more.' };
      }
    }
    body.metering = {
      metric: 'orders_per_month',
      included,
      ratePerUnit: rate,
      minimumMonthly: minimum,
    };
  }
  return { body };
}

/** Create needs slug+name+price; Edit Save needs an actual change. */
export function isAddOnFormValid(form: AddOnForm, isCreate: boolean): boolean {
  return !('error' in parseForm(form, isCreate));
}
export function isAddOnFormDirty(form: AddOnForm, editing: AddOn | null): boolean {
  if (!editing) return true;
  return JSON.stringify(form) !== JSON.stringify(formFrom(editing));
}

export function AddOnsPage() {
  const { api, session } = useAuth();
  const canWrite =
    session?.user.role === 'SUPERADMIN' || session?.user.role === 'BILLING';
  const [addOns, setAddOns] = useState<AddOn[]>([]);
  const [addOnSearch, setAddOnSearch] = useState('');
  const [placeholderOnly, setPlaceholderOnly] = useState(false);
  const [picker, setPicker] = useState<FeaturePickerState>({
    loading: true,
    unknown: [],
  });
  // Seed placeholder prices (flat ৳149 + template copy) are
  // flagged, never repriced here — see lib/add-on-placeholder.
  const placeholderIds = placeholderPricedAddOnIds(addOns);
  const visibleAddOns = addOns.filter(
    (addOn) =>
      `${addOn.name} ${addOn.slug} ${addOn.description ?? ''}`
        .toLowerCase()
        .includes(addOnSearch.trim().toLowerCase()) &&
      (!placeholderOnly || placeholderIds.has(addOn.id)),
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AddOn | null>(null);
  const [archiving, setArchiving] = useState<AddOn | null>(null);
  const [form, setForm] = useState<AddOnForm>(EMPTY_FORM);
  const [attachedFor, setAttachedFor] = useState<string | null>(null);
  const [attached, setAttached] = useState<
    Array<{ tenantId: string; tenantName: string; tenantSlug: string }>
  >([]);
  const [attachedLoading, setAttachedLoading] = useState(false);
  // Attach-to-tenant control (private add-ons are console-only unlocks:
  // the operator attaches them here, tenants never see them offered).
  const [attaching, setAttaching] = useState<AddOn | null>(null);
  const [attachTenantId, setAttachTenantId] = useState('');
  const [attachEffectiveAt, setAttachEffectiveAt] = useState<
    'immediate' | 'next_period'
  >('next_period');
  const [attachTenants, setAttachTenants] = useState<Tenant[]>([]);
  const [attachTenantsLoading, setAttachTenantsLoading] = useState(false);
  const [attachSearch, setAttachSearch] = useState('');

  // Convert-feature state.
  const [converting, setConverting] = useState(false);
  const [convertFeatureKey, setConvertFeatureKey] = useState('');
  const [convertPrice, setConvertPrice] = useState('');
  const [convertName, setConvertName] = useState('');
  const [convertDescription, setConvertDescription] = useState('');
  const [convertPreview, setConvertPreview] =
    useState<ConvertFeatureResult | null>(null);
  const [confirmConvert, setConfirmConvert] = useState(false);
  const [confirmPriceEdit, setConfirmPriceEdit] = useState(false);

  const load = () => {
    setLoading(true);
    api('/add-ons')
      .then((response) => readJson<AddOn[]>(response))
      .then((result) => setAddOns(result))
      .catch((err) => setError(plainActionError(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  function openCreate() {
    setForm(EMPTY_FORM);
    setPicker({ loading: true, unknown: [] });
    setError(null);
    setCreating(true);
  }

  function openEdit(addOn: AddOn) {
    setForm(formFrom(addOn));
    setPicker({ loading: true, unknown: [] });
    setError(null);
    setEditing(addOn);
  }

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseForm(form, true);
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy('create');
    setError(null);
    try {
      await api('/add-ons', {
        method: 'POST',
        body: JSON.stringify(parsed.body),
      }).then((r) => readJson(r));
      setNotice(`Add-on "${form.name.trim()}" created.`);
      setCreating(false);
      load();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function submitEdit(event: React.FormEvent) {
    event.preventDefault();
    if (!editing) return;
    // A catalogue price change reprices every attached tenant from
    // the next invoice — confirm the old → new price first.
    if (Number(form.price) !== Number(editing.price)) {
      const parsedCheck = parseForm(form, false);
      if ('error' in parsedCheck) {
        setError(parsedCheck.error);
        return;
      }
      setConfirmPriceEdit(true);
      return;
    }
    await doEdit();
  }

  async function doEdit() {
    if (!editing) return;
    const parsed = parseForm(form, false);
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setBusy('edit');
    setError(null);
    try {
      await api(`/add-ons/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify(parsed.body),
      }).then((r) => readJson(r));
      setNotice(`Add-on "${form.name.trim()}" updated.`);
      setEditing(null);
      load();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function archiveAddOn() {
    if (!archiving) return;
    setBusy(`archive:${archiving.id}`);
    setError(null);
    try {
      await api(`/add-ons/${archiving.id}/archive`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      setNotice(`Add-on "${archiving.name}" archived.`);
      setArchiving(null);
      load();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function showAttached(addOn: AddOn) {
    if (attachedFor === addOn.id) {
      setAttachedFor(null);
      return;
    }
    await fetchAttached(addOn);
  }

  async function fetchAttached(addOn: AddOn) {
    setAttachedFor(addOn.id);
    setAttached([]);
    setAttachedLoading(true);
    try {
      // Backend contract: { addOnId, count, tenants: [{ id, name, slug }] }.
      // The page previously typed this as a bare array, so `attached.map`
      // crashed the whole console on click. Normalize defensively so a
      // shape drift can never white-screen the page again.
      const result = await api(`/add-ons/${addOn.id}/attached-tenants`).then(
        (r) =>
          readJson<{
            tenants?: Array<{ id: string; name: string; slug: string }>;
          }>(r),
      );
      const tenants = Array.isArray(result?.tenants) ? result.tenants : [];
      setAttached(
        tenants.map((tenant) => ({
          tenantId: tenant.id,
          tenantName: tenant.name,
          tenantSlug: tenant.slug,
        })),
      );
    } catch (err) {
      setError(plainActionError(err));
      setAttachedFor(null);
    } finally {
      setAttachedLoading(false);
    }
  }

  async function loadAttachTenants(search: string) {
    setAttachTenantsLoading(true);
    try {
      const params = new URLSearchParams({ page: '1', limit: '50' });
      if (search.trim()) params.set('search', search.trim());
      const result = await api(`/tenants?${params.toString()}`).then((r) =>
        readJson<Page<Tenant>>(r),
      );
      setAttachTenants(Array.isArray(result?.data) ? result.data : []);
    } catch (err) {
      setError(plainActionError(err));
      setAttachTenants([]);
    } finally {
      setAttachTenantsLoading(false);
    }
  }

  function openAttach(addOn: AddOn) {
    setAttaching(addOn);
    setAttachTenantId('');
    setAttachEffectiveAt('immediate');
    setAttachSearch('');
    setError(null);
    void loadAttachTenants('');
    // Attached state must show in the picker (cycle-16: attached
    // tenants silently omitted). Load it even if the card list was
    // never expanded.
    void fetchAttached(addOn);
  }

  async function submitAttach(event: React.FormEvent) {
    event.preventDefault();
    if (!attaching) return;
    if (!attachTenantId) {
      setError('Pick a tenant to attach this add-on to.');
      return;
    }
    const tenant = attachTenants.find((row) => row.id === attachTenantId);
    setBusy('attach');
    setError(null);
    setNotice(null);
    try {
      const result = await api(
        `/tenants/${attachTenantId}/add-ons/${attaching.id}/attach`,
        {
          method: 'POST',
          body: JSON.stringify({ effectiveAt: attachEffectiveAt }),
        },
      ).then((r) => readJson<SubscriptionAddOn>(r));
      const effectiveAt = result.effectiveAt ?? attachEffectiveAt;
      const who = tenant ? `${tenant.name} (${tenant.slug})` : 'the tenant';
      if (effectiveAt === 'next_period') {
        setNotice(
          `${attaching.name} scheduled for ${who} — takes effect on ${formatDate(result.effectiveFrom ?? result.startedAt)}. No invoice now.`,
        );
      } else if (result.invoice) {
        setNotice(
          `${attaching.name} attached to ${who} and active now — prorated invoice ${result.invoice.number} (${formatMoney(result.invoice.total, attaching.currency)}) created.`,
        );
      } else {
        setNotice(
          `${attaching.name} attached to ${who} and active now — no invoice created${result.noInvoiceReason === 'zero_price' ? ' (price is 0, this is a console unlock)' : ''}.`,
        );
      }
      const attachedId = attaching.id;
      setAttaching(null);
      setAttachTenantId('');
      if (attachedFor === attachedId) {
        const addOn = addOns.find((row) => row.id === attachedId);
        if (addOn) void fetchAttached(addOn);
      }
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function convertDryRun(event: React.FormEvent) {
    event.preventDefault();
    const price = Number(convertPrice);
    if (!convertFeatureKey.trim()) {
      setError('Enter the feature key to convert.');
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      setError('Price must be a number of 0 or more.');
      return;
    }
    setBusy('convert-preview');
    setError(null);
    setConvertPreview(null);
    try {
      const result = await api('/add-ons/from-feature', {
        method: 'POST',
        body: JSON.stringify({
          featureKey: convertFeatureKey.trim(),
          price,
          name: convertName.trim() || undefined,
          description: convertDescription.trim() || undefined,
          dryRun: true,
        }),
      }).then((r) => readJson<ConvertFeatureResult>(r));
      setConvertPreview(result);
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  async function convertApply() {
    if (!convertPreview) return;
    const price = Number(convertPrice);
    setBusy('convert-apply');
    setError(null);
    try {
      const result = await api('/add-ons/from-feature', {
        method: 'POST',
        body: JSON.stringify({
          featureKey: convertFeatureKey.trim(),
          price,
          name: convertName.trim() || undefined,
          description: convertDescription.trim() || undefined,
          dryRun: false,
        }),
      }).then((r) => readJson<ConvertFeatureResult>(r));
      setNotice(
        `Feature "${result.featureKey}" converted to add-on "${result.slug}" — attached to ${result.attached ?? 0} tenant${result.attached === 1 ? '' : 's'}, ${(result.plans ?? []).length} plan version${(result.plans ?? []).length === 1 ? '' : 's'} re-versioned.`,
      );
      setConverting(false);
      setConvertPreview(null);
      setConvertFeatureKey('');
      setConvertPrice('');
      setConvertName('');
      setConvertDescription('');
      load();
    } catch (err) {
      setError(plainActionError(err));
    } finally {
      setBusy(null);
    }
  }

  const formFields = (
    <>
      <div className="inline-form">
        <label>
          Name
          <input
            value={form.name}
            onChange={(event) =>
              setForm({ ...form, name: event.target.value })
            }
            placeholder="Unified Inbox"
            required
            minLength={2}
          />
        </label>
        {creating ? (
          <label>
            Slug
            <input
              value={form.slug}
              onChange={(event) =>
                setForm({ ...form, slug: event.target.value.toLowerCase() })
              }
              placeholder="unified-inbox"
              required
              pattern="[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])"
              title="3–60 lowercase letters, numbers or hyphens"
            />
          </label>
        ) : null}
        <label>
          Description
          <input
            value={form.description}
            onChange={(event) =>
              setForm({ ...form, description: event.target.value })
            }
            placeholder="Messenger, WhatsApp and Instagram in one inbox"
          />
        </label>
        <label>
          Price
          <input
            type="number"
            min={0}
            step="0.01"
            value={form.price}
            onChange={(event) =>
              setForm({ ...form, price: event.target.value })
            }
            required
          />
        </label>
        <label>
          Currency
          <input
            value={form.currency}
            onChange={(event) =>
              setForm({ ...form, currency: event.target.value })
            }
            placeholder="BDT"
          />
        </label>
        <label>
          Billing interval
          <select
            value={form.interval}
            onChange={(event) =>
              setForm({
                ...form,
                interval: event.target.value as AddOnForm['interval'],
              })
            }
          >
            <option value="MONTHLY">Monthly</option>
            <option value="YEARLY">Yearly</option>
            <option value="CUSTOM">Custom (days)</option>
            <option value="ONE_TIME">One-time</option>
          </select>
        </label>
        {form.interval === 'CUSTOM' ? (
          <label>
            Period days
            <input
              type="number"
              min={1}
              step={1}
              value={form.intervalDays}
              onChange={(event) =>
                setForm({ ...form, intervalDays: event.target.value })
              }
              required
            />
          </label>
        ) : null}
        <div className="feature-picker-field">
          <span className="field-label">Features</span>
          <FeaturePicker
            value={form.features}
            onChange={(features) =>
              setForm({ ...form, features })
            }
            onStateChange={setPicker}
          />
        </div>
        <LimitsFields
          values={form.limits}
          extra={form.limitsExtra}
          onChange={(limits) => setForm({ ...form, limits })}
        />
        <label>
          Sort order
          <input
            type="number"
            min={0}
            value={form.sortOrder}
            onChange={(event) =>
              setForm({ ...form, sortOrder: event.target.value })
            }
            placeholder="0"
          />
        </label>
      </div>
      <div className="domain-flags">
        <label>
          <input
            type="checkbox"
            checked={form.isPublic}
            onChange={(event) =>
              setForm({ ...form, isPublic: event.target.checked })
            }
          />
          Public (visible to tenants)
        </label>
        <label>
          <input
            type="checkbox"
            checked={form.meteringEnabled}
            onChange={(event) =>
              setForm({ ...form, meteringEnabled: event.target.checked })
            }
          />
          Metered (bill per order on top of the price)
        </label>
      </div>
      {form.meteringEnabled ? (
        <div className="inline-form">
          <label>
            Included orders per period
            <input
              type="number"
              min={0}
              step={1}
              value={form.meteringIncluded}
              onChange={(event) =>
                setForm({ ...form, meteringIncluded: event.target.value })
              }
            />
          </label>
          <label>
            Rate per order (BDT)
            <input
              type="number"
              min={0}
              step="0.01"
              value={form.meteringRate}
              onChange={(event) =>
                setForm({ ...form, meteringRate: event.target.value })
              }
              placeholder="10"
              required
            />
          </label>
          <label>
            Minimum monthly (BDT, empty = none)
            <input
              type="number"
              min={0}
              step="0.01"
              value={form.meteringMinimum}
              onChange={(event) =>
                setForm({ ...form, meteringMinimum: event.target.value })
              }
              placeholder="500"
            />
          </label>
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <PageHeader
        eyebrow="Catalog"
        title="Add-ons"
        description="Billed monthly, prorated mid-period."
        actions={
          canWrite ? (
            <>
              <button
                type="button"
                className="button"
                onClick={() => {
                  setConvertPreview(null);
                  setConverting(true);
                }}
              >
                Convert feature to add-on
              </button>
              <button
                type="button"
                className="button button--primary"
                onClick={openCreate}
              >
                New add-on
              </button>
            </>
          ) : undefined
        }
      />
      {error ? <ErrorNote message={error} /> : null}
      {!canWrite ? (
        <ReadOnlyNotice text="Read-only for your role — SUPERADMIN or BILLING can change add-on prices." />
      ) : null}
      {notice ? (
        <div className="notice notice--success" role="status">
          {notice}
        </div>
      ) : null}
      <div className="toolbar">
        <label className="toolbar-search">
          <span className="sr-only">Search add-ons</span>
          <input value={addOnSearch} onChange={(event) => setAddOnSearch(event.target.value)} placeholder="Search add-ons" aria-label="Search add-ons" />
        </label>
        {!loading ? (
          <span className="muted-note" role="status">
            {`${visibleAddOns.length} of ${addOns.length} add-ons · ${addOns.filter((a) => a.isActive).length} active · ${addOns.filter((a) => !a.isActive).length} inactive`}
          </span>
        ) : null}
        {placeholderIds.size > 0 ? (
          <button
            type="button"
            className={
              placeholderOnly
                ? 'button button--accent-outline button--sm'
                : 'button button--sm'
            }
            aria-pressed={placeholderOnly}
            onClick={() => setPlaceholderOnly((on) => !on)}
            title="Flat ৳149 seed price with template description — price not yet approved"
          >
            Placeholder price ({placeholderIds.size})
          </button>
        ) : null}
      </div>
      {loading && addOns.length === 0 ? <Skeleton /> : null}
      {!loading && addOns.length > 0 && visibleAddOns.length === 0 ? (
        <p className="muted-note">No add-ons match this search.</p>
      ) : null}
      {!loading && addOns.length === 0 ? (
        <EmptyState icon={Puzzle} title="No add-ons yet">
          Create the first add-on, or convert an existing plan feature into
          one.
        </EmptyState>
      ) : null}
      <section className="plan-grid">
        {visibleAddOns.map((addOn) => (
          <article className="card plan-card" key={addOn.id}>
            <div className="plan-head">
              <div>
                <p className="eyebrow">{addOn.slug}</p>
                <h2>
                  <button
                    type="button"
                    className="plan-title"
                    onClick={() => openEdit(addOn)}
                    disabled={!canWrite || !!busy}
                    aria-label={`Edit add-on ${addOn.name}`}
                  >
                    {addOn.name}
                  </button>
                </h2>
              </div>
              <span className="badge badge--neutral">
                {addOn.isPublic ? 'Public' : 'Private'}
              </span>
              {placeholderIds.has(addOn.id) ? (
                <span
                  className="badge badge--warning"
                  title="Flat ৳149 seed price with template description — price not yet approved"
                >
                  Placeholder price
                </span>
              ) : null}
            </div>
            <p className="muted-note">
              {addOn.description || 'No description'}
            </p>
            <dl className="facts">
              <div>
                <dt>Price</dt>
                <dd>
                  {formatMoney(addOn.price, addOn.currency)}
                  {addOn.interval === 'ONE_TIME'
                    ? ' one-time'
                    : addOn.interval === 'CUSTOM'
                      ? `/${addOn.intervalDays ?? 30}d`
                      : addOn.interval === 'YEARLY'
                        ? '/yr'
                        : '/mo'}
                  {addOn.metering
                    ? ` + ${formatMoney(addOn.metering.ratePerUnit, addOn.currency)}/order`
                    : ''}
                </dd>
              </div>
              <div>
                <dt>Features</dt>
                <dd>{addOn.features.length}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>
                  <StatusBadge
                    status={addOn.isActive ? 'ACTIVE' : 'INACTIVE'}
                  />
                </dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>{formatDate(addOn.createdAt)}</dd>
              </div>
            </dl>
            {attachedFor === addOn.id ? (
              attachedLoading ? (
                <Skeleton />
              ) : attached.length === 0 ? (
                <p className="muted-note">No tenants have this add-on.</p>
              ) : (
                <ul className="muted-note">
                  {attached.map((tenant) => (
                    <li key={tenant.tenantId}>
                      <Link
                        to="/tenants/$tenantId"
                        params={{ tenantId: tenant.tenantId }}
                        className="table-link"
                      >
                        {tenant.tenantName}
                      </Link>{' '}
                      ({tenant.tenantSlug})
                    </li>
                  ))}
                </ul>
              )
            ) : null}
            <div className="button-row">
              <button
                type="button"
                className="button"
                onClick={() => void showAttached(addOn)}
                disabled={!!busy}
              >
                {attachedFor === addOn.id ? 'Hide tenants' : 'Attached tenants'}
              </button>
              {canWrite ? (
                <>
                  {addOn.isActive ? (
                    <button
                      type="button"
                      className="button button--accent"
                      onClick={() => openAttach(addOn)}
                      disabled={!!busy}
                    >
                      Attach to tenant
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="button"
                    onClick={() => openEdit(addOn)}
                    disabled={!!busy}
                  >
                    Edit
                  </button>
                  {addOn.isActive ? (
                    <button
                      type="button"
                      className="button button--danger"
                      onClick={() => setArchiving(addOn)}
                      disabled={!!busy}
                    >
                      Archive
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          </article>
        ))}
      </section>

      <Modal
        open={creating}
        title="New add-on"
        wide
        onClose={() => setCreating(false)}
      >
        <form onSubmit={submitCreate}>
          {formFields}
          <div className="form-actions">
            <button
              type="submit"
              className="button button--accent"
              disabled={
                busy === 'create' ||
                picker.loading ||
                picker.unknown.length > 0 ||
                !isAddOnFormValid(form, true)
              }
              title={isAddOnFormValid(form, true) ? undefined : 'Slug, name and price are required'}
            >
              {busy === 'create'
                ? 'Creating…'
                : picker.loading
                  ? 'Loading features…'
                  : 'Create add-on'}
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
        title={editing ? `Edit ${editing.name}` : 'Edit add-on'}
        wide
        onClose={() => setEditing(null)}
      >
        {editing ? (
          <form onSubmit={submitEdit}>
            {formFields}
            <p className="muted-note muted-note--gap-top">
              The slug cannot change after creation.
            </p>
            <div className="form-actions">
              <button
                type="submit"
                className="button button--accent"
                disabled={
                  busy === 'edit' ||
                  picker.loading ||
                  picker.unknown.length > 0 ||
                  !isAddOnFormDirty(form, editing) ||
                  !isAddOnFormValid(form, false)
                }
                title={!isAddOnFormDirty(form, editing) ? 'No changes yet' : undefined}
              >
                {busy === 'edit'
                  ? 'Saving…'
                  : picker.loading
                    ? 'Loading features…'
                    : 'Save changes'}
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
        open={converting}
        title="Convert feature to add-on"
        wide
        onClose={() => setConverting(false)}
      >
        <form onSubmit={convertDryRun}>
          <p className="muted-note muted-note--gap-bottom">
            Moves a feature out of plans into its own priced add-on: the
            feature leaves every plan version (new versions are created), and
            every tenant that had it gets the add-on attached. Preview first
            — nothing changes until you apply.
          </p>
          <div className="inline-form">
            <label>
              Feature key
              <input
                value={convertFeatureKey}
                onChange={(event) =>
                  setConvertFeatureKey(event.target.value)
                }
                placeholder="admin_analytics"
                required
              />
            </label>
            <label>
              Add-on price (BDT/month)
              <input
                type="number"
                min={0}
                step="0.01"
                value={convertPrice}
                onChange={(event) => setConvertPrice(event.target.value)}
                required
              />
            </label>
            <label>
              Name (optional — defaults to the feature key)
              <input
                value={convertName}
                onChange={(event) => setConvertName(event.target.value)}
                placeholder="Reports"
              />
            </label>
            <label>
              Description (optional)
              <input
                value={convertDescription}
                onChange={(event) =>
                  setConvertDescription(event.target.value)
                }
              />
            </label>
          </div>
          {convertPreview ? (
            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Dry-run preview</h2>
                  <p>
                    {convertPreview.affectedPlans?.length ?? 0} plan
                    {(convertPreview.affectedPlans?.length ?? 0) === 1
                      ? ''
                      : 's'}{' '}
                    and {convertPreview.affectedTenants ?? 0} tenant
                    {(convertPreview.affectedTenants ?? 0) === 1 ? '' : 's'}{' '}
                    affected. New add-on slug: {convertPreview.slug}.
                  </p>
                </div>
              </div>
              {(convertPreview.affectedPlans ?? []).length > 0 ? (
                <ul className="muted-note">
                  {convertPreview.affectedPlans?.map((plan) => (
                    <li key={plan.planId}>
                      Plan: {plan.planName} (new version will be created)
                    </li>
                  ))}
                  {(convertPreview.tenants ?? []).slice(0, 10).map((tenant) => (
                    <li key={tenant.tenantId}>
                      Tenant: {tenant.tenantName} ({tenant.tenantSlug})
                    </li>
                  ))}
                  {(convertPreview.tenants ?? []).length > 10 ? (
                    <li>
                      …and {(convertPreview.tenants ?? []).length - 10} more
                      tenants
                    </li>
                  ) : null}
                </ul>
              ) : (
                <p className="muted-note">
                  No plan currently includes this feature — the add-on will
                  be created but attached to nobody.
                </p>
              )}
            </section>
          ) : null}
          <div className="form-actions">
            {convertPreview ? (
              <button
                type="button"
                className="button button--accent"
                onClick={() => setConfirmConvert(true)}
                disabled={busy === 'convert-apply'}
              >
                {busy === 'convert-apply'
                  ? 'Applying…'
                  : `Apply conversion (${convertPreview.affectedTenants ?? 0} tenants)`}
              </button>
            ) : (
              <button
                type="submit"
                className="button button--accent"
                disabled={
                  busy === 'convert-preview' ||
                  !convertFeatureKey.trim() ||
                  convertPrice.trim() === '' ||
                  !Number.isFinite(Number(convertPrice)) ||
                  Number(convertPrice) < 0
                }
                title={!convertFeatureKey.trim() || convertPrice.trim() === '' ? 'Feature key and price are required' : undefined}
              >
                {busy === 'convert-preview' ? 'Checking…' : 'Preview impact'}
              </button>
            )}
            <button
              type="button"
              className="button button--ghost"
              onClick={() => setConverting(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={attaching !== null}
        title={attaching ? `Attach ${attaching.name} to a tenant` : 'Attach add-on'}
        onClose={() => setAttaching(null)}
      >
        {attaching ? (
          <form onSubmit={submitAttach}>
            <p className="muted-note muted-note--gap-bottom">
              {attaching.isPublic
                ? 'Attaches this add-on to the tenant subscription.'
                : 'Private add-on: tenants never see it offered — attaching here is the console unlock.'}{' '}
              {formatMoney(attaching.price, attaching.currency)}
              {attaching.interval === 'ONE_TIME'
                ? ' one-time'
                : attaching.interval === 'YEARLY'
                  ? '/yr'
                  : attaching.interval === 'CUSTOM'
                    ? `/${attaching.intervalDays ?? 30}d`
                    : '/mo'}
              {Number(attaching.price) === 0
                ? ' — no invoice will be created.'
                : attachEffectiveAt === 'immediate'
                  ? ' Attaching now creates a prorated invoice for the tenant immediately.'
                  : ' Scheduled for the next period — no invoice now; it bills from then.'}
            </p>
            <div className="inline-form">
              <label>
                Search tenants
                <input
                  value={attachSearch}
                  onChange={(event) => {
                    setAttachSearch(event.target.value);
                    void loadAttachTenants(event.target.value);
                  }}
                  placeholder="Name or slug"
                  aria-label="Search tenants"
                />
              </label>
              <label>
                Tenant
                <SearchableSelect
                  value={attachTenantId}
                  onChange={setAttachTenantId}
                  ariaLabel="Attach to tenant"
                  placeholder={
                    attachTenantsLoading ? 'Loading tenants…' : 'Pick a tenant…'
                  }
                  options={attachTenants.map((tenant) => {
                    const already =
                      attachedFor === attaching.id &&
                      attached.some((row) => row.tenantId === tenant.id);
                    return {
                      value: tenant.id,
                      label: already
                        ? `${tenant.name} (${tenant.slug}) — already attached`
                        : `${tenant.name} (${tenant.slug})`,
                      disabled: already,
                    };
                  })}
                />
              </label>
              <label>
                Effective
                <select
                  value={attachEffectiveAt}
                  onChange={(event) =>
                    setAttachEffectiveAt(
                      event.target.value as 'immediate' | 'next_period',
                    )
                  }
                >
                  <option value="immediate">
                    Immediately
                    {Number(attaching.price) > 0 ? ' (prorated invoice)' : ''}
                  </option>
                  <option value="next_period">Next period (no invoice)</option>
                </select>
              </label>
            </div>
            <div className="form-actions">
              <button
                type="submit"
                className="button button--accent"
                disabled={
                  busy === 'attach' ||
                  !attachTenantId ||
                  (attachedFor === attaching.id &&
                    attached.some((row) => row.tenantId === attachTenantId))
                }
              >
                {busy === 'attach' ? 'Attaching…' : 'Attach'}
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => setAttaching(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}
      </Modal>

      {confirmConvert && convertPreview ? (
        <ConfirmDialog
          open
          title={`Convert "${convertPreview.featureKey}" to a paid add-on?`}
          body={`At ${formatMoney(Number(convertPrice) || 0, 'BDT')}/month: ${convertPreview.affectedTenants ?? 0} tenant${(convertPreview.affectedTenants ?? 0) === 1 ? '' : 's'} get it attached and ${convertPreview.affectedPlans?.length ?? 0} plan${(convertPreview.affectedPlans?.length ?? 0) === 1 ? '' : 's'} are re-versioned without the feature. Attached tenants bill from their next renewal.`}
          confirmLabel="Apply conversion"
          danger
          busy={busy === 'convert-apply'}
          onConfirm={() => {
            setConfirmConvert(false);
            void convertApply();
          }}
          onClose={() => setConfirmConvert(false)}
        />
      ) : null}

      {confirmPriceEdit && editing ? (
        <ConfirmDialog
          open
          title={`Change "${editing.name}" price?`}
          body={`${formatMoney(editing.price, editing.currency)} → ${formatMoney(Number(form.price) || 0, form.currency || editing.currency)} ${form.interval === 'ONE_TIME' ? 'one-time' : form.interval === 'YEARLY' ? 'per year' : form.interval === 'CUSTOM' ? `every ${form.intervalDays || 30} days` : 'per month'}. Tenants already attached bill at the new price from their next invoice (per-tenant overrides keep their own price).`}
          confirmLabel="Save new price"
          danger={Number(form.price) > Number(editing.price)}
          busy={busy === 'edit'}
          onConfirm={() => {
            setConfirmPriceEdit(false);
            void doEdit();
          }}
          onClose={() => setConfirmPriceEdit(false)}
        />
      ) : null}

      {archiving ? (
        <ConfirmDialog
          open
          title={`Archive ${archiving.name}?`}
          body="The add-on stops being offered. Tenants that already have it attached keep it until detached."
          confirmLabel="Archive add-on"
          danger
          busy={busy === `archive:${archiving.id}`}
          onConfirm={() => void archiveAddOn()}
          onClose={() => setArchiving(null)}
        />
      ) : null}
    </>
  );
}
