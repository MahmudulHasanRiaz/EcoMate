import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useAuth } from '../auth';
import { ErrorNote, PageHeader, ReadOnlyNotice, Skeleton, useToast } from '../components/ui';
import { errorMessage, readJson } from '../lib/api';
import { formatMoney } from '../lib/format';
import type { Lead, Page, Plan, Tenant } from '../types';
import {
  slugProblem,
  validateTenantCreate,
  type TenantCreateErrors,
} from './tenant-logic';

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
}

/**
 * Create a tenant (F1 — the console had NO tenant-create action at all).
 * The form always sets an owner password, so the API provisions the store
 * immediately (same flow as a verified public signup) and this page waits
 * for the definitive outcome: success navigates to the tenant detail,
 * where the provisioning banner shows the result.
 *
 * Lead conversion (Batch 1, C1): ?leadId=<id> pre-fills the form from
 * the lead (name + owner email when the lead's contact is an email, or
 * owner phone when it is a phone number). A phone-only lead leaves the
 * email empty — it stays REQUIRED, so the operator must add one before
 * the tenant can be created. After a successful create the lead is
 * linked to the new tenant (POST /leads/:id/convert), which also marks
 * it Won.
 */
export function TenantCreatePage() {
  const { api, session } = useAuth();
  const canCreate =
    session?.user.role === 'SUPERADMIN' ||
    session?.user.role === 'BILLING' ||
    session?.user.role === 'SUPPORT';
  const navigate = useNavigate();
  const { leadId } = useSearch({ from: '/tenants/new' });
  const { pushToast } = useToast();

  const [plans, setPlans] = useState<Plan[]>([]);
  const [plansLoading, setPlansLoading] = useState(true);
  const [lead, setLead] = useState<Lead | null>(null);
  const [leadLoading, setLeadLoading] = useState(Boolean(leadId));
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');
  const [planVersionId, setPlanVersionId] = useState('');
  const [trialDays, setTrialDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<TenantCreateErrors>({});
  const [submitted, setSubmitted] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  // Slug availability: no dedicated endpoint exists in the console
  // API surface, so this checks the tenants search (name/slug/email)
  // for an exact slug match — best-effort, labelled as such.
  const [slugCheck, setSlugCheck] = useState<
    'idle' | 'checking' | 'taken' | 'free' | 'unknown'
  >('idle');
  // Owner identity: an email that already has a central
  // EcoMate account is linked as-is — its password is never
  // changed here, so the password field is replaced by that
  // notice instead of silently not applying.
  const [ownerIdentity, setOwnerIdentity] = useState<
    'idle' | 'checking' | 'existing' | 'new' | 'unknown'
  >('idle');

  useEffect(() => {
    if (!leadId) return;
    let cancelled = false;
    api(`/leads/${leadId}`)
      .then((response) => readJson<Lead>(response))
      .then((result) => {
        if (cancelled) return;
        setLead(result);
        setName(result.name);
        setSlug(slugify(result.name));
        if (result.contactType === 'email') setOwnerEmail(result.contact);
        else setOwnerPhone(result.contact);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            `Could not load the lead to convert: ${errorMessage(err)} — you can still create the tenant manually.`,
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLeadLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, leadId]);

  useEffect(() => {
    let cancelled = false;
    api('/plans')
      .then((response) => readJson<Plan[]>(response))
      .then((result) => {
        if (cancelled) return;
        setPlans(result);
        // Default to the signup-default version, else the first usable
        // version of the first active plan.
        const all = result.flatMap((plan) =>
          plan.versions.map((version) => ({ plan, version })),
        );
        const usable = all.filter(
          ({ plan, version }) =>
            plan.isActive && !version.archivedAt,
        );
        const preferred =
          usable.find(({ version }) => version.isDefault) ?? usable[0];
        if (preferred) setPlanVersionId(preferred.version.id);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setPlansLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const planOptions = useMemo(
    () =>
      plans.flatMap((plan) =>
        plan.versions
          .filter((version) => plan.isActive && !version.archivedAt)
          .map((version) => ({
            id: version.id,
            label: `${plan.name} — v${version.version} · ${formatMoney(
              version.price,
              version.currency,
            )}/${version.interval.toLowerCase()}${version.isDefault ? ' · signup default' : ''}`,
          })),
      ),
    [plans],
  );

  // Why the plan select may offer only Trial: every other plan is
  // inactive, archived, or has no usable version. Say it plainly
  // instead of leaving a one-option select unexplained (audit).
  const planNote = useMemo(() => {
    if (plansLoading) return null;
    const inactive = plans.filter((plan) => !plan.isActive).length;
    const noUsableVersion = plans.filter(
      (plan) =>
        plan.isActive &&
        !plan.versions.some((version) => !version.archivedAt),
    ).length;
    const excluded = inactive + noUsableVersion;
    if (planOptions.length === 0) {
      return 'No plan can be selected: every plan is inactive or has no unarchived version. Activate a plan under Plans first.';
    }
    if (planOptions.length === 1 && excluded > 0) {
      return `Only one plan can be selected right now — ${excluded} other plan${excluded === 1 ? ' is' : 's are'} inactive or ${excluded === 1 ? 'has' : 'have'} no unarchived version. Manage plans under Plans.`;
    }
    if (excluded > 0) {
      return `${excluded} plan${excluded === 1 ? '' : 's'} not shown — inactive or no unarchived version.`;
    }
    return null;
  }, [plans, plansLoading, planOptions.length]);

  // Debounced slug availability (format first, then exact-match
  // search). A failed check never blocks creation — the API still
  // rejects a duplicate slug on submit.
  useEffect(() => {
    const value = slug.trim().toLowerCase();
    if (slugProblem(value)) {
      setSlugCheck('idle');
      return;
    }
    setSlugCheck('checking');
    let cancelled = false;
    const timer = setTimeout(() => {
      api(`/tenants?limit=20&search=${encodeURIComponent(value)}`)
        .then((response) => readJson<Page<Tenant>>(response))
        .then((page) => {
          if (cancelled) return;
          setSlugCheck(
            page.data.some((tenant) => tenant.slug === value)
              ? 'taken'
              : 'free',
          );
        })
        .catch(() => {
          if (!cancelled) setSlugCheck('unknown');
        });
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, slug]);

  // Debounced owner-identity check (operator endpoint,
  // existence only). A failed check never blocks: the API
  // re-checks before any write and rejects a password for an
  // existing account with a clear message.
  useEffect(() => {
    const email = ownerEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setOwnerIdentity('idle');
      return;
    }
    setOwnerIdentity('checking');
    let cancelled = false;
    const timer = setTimeout(() => {
      api(`/tenants/owner-identity?email=${encodeURIComponent(email)}`)
        .then((response) => readJson<{ exists: boolean }>(response))
        .then((result) => {
          if (!cancelled) setOwnerIdentity(result.exists ? 'existing' : 'new');
        })
        .catch(() => {
          if (!cancelled) setOwnerIdentity('unknown');
        });
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, ownerEmail]);

  const values = {
    name,
    slug,
    ownerEmail,
    ownerPhone,
    ownerPassword,
    ownerExistingAccount: ownerIdentity === 'existing',
    planVersionId,
    trialDays,
  };
  const liveErrors = submitted ? validateTenantCreate(values) : fieldErrors;
  const fieldError = (key: keyof TenantCreateErrors) =>
    liveErrors[key] ? (
      <span className="td-sem td-sem--danger" role="alert" id={`tc-${key}-error`}>
        {liveErrors[key]}
      </span>
    ) : null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    const errors = validateTenantCreate(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setError('Fix the highlighted fields, then create the tenant.');
      return;
    }
    if (slugCheck === 'taken') {
      setFieldErrors({ slug: 'That slug is already taken by another tenant.' });
      setError('Fix the highlighted fields, then create the tenant.');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        slug: slug.trim().toLowerCase(),
        ownerEmail: ownerEmail.trim(),
        planVersionId,
      };
      if (ownerIdentity === 'existing') body.ownerExistingAccount = true;
      else body.ownerPassword = ownerPassword;
      if (ownerPhone.trim()) body.ownerPhone = ownerPhone.trim();
      if (trialDays.trim()) body.trialDays = Number(trialDays);
      const created = await api('/tenants', {
        method: 'POST',
        body: JSON.stringify(body),
      }).then((response) => readJson<Tenant>(response));
      const job = created.provisioningJobs?.[0];
      const provisioned = job?.status !== 'FAILED';
      // Lead conversion: link the lead to the new tenant (marks it Won).
      // An already-converted lead is skipped (the API 409s); a failed
      // link never blocks the tenant — the tenant exists either way.
      let converted = false;
      let convertError: string | null = null;
      if (leadId && lead && !lead.convertedTenantId) {
        try {
          await api(`/leads/${leadId}/convert`, {
            method: 'POST',
            body: JSON.stringify({ tenantId: created.id }),
          }).then((response) => readJson(response));
          converted = true;
        } catch (convertErr) {
          convertError = errorMessage(convertErr);
        }
      }
      if (!provisioned) {
        pushToast(
          'Tenant created, but provisioning failed — retry it from the tenant page.',
          'error',
        );
      } else if (convertError) {
        pushToast(
          `Tenant ${created.name} is ready, but the lead could not be linked: ${convertError}`,
          'error',
        );
      } else if (converted) {
        pushToast(`Lead converted — tenant ${created.name} is ready.`, 'success');
      } else {
        pushToast(`Tenant ${created.name} is ready.`, 'success');
      }
      void navigate({
        to: '/tenants/$tenantId',
        params: { tenantId: created.id },
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Tenants"
        title="New tenant"
        description="Create a store and provision it immediately. A new owner signs in with the password below; an existing EcoMate account is linked and keeps its current password."
      />
      <p className="breadcrumb">
        <Link to="/tenants">Tenants</Link>
        <span>/</span>
        <span>New tenant</span>
      </p>

      {!canCreate ? <ReadOnlyNotice text="Read-only for your role — you cannot create tenants." /> : null}
      {error ? <ErrorNote message={error} /> : null}
      {leadId && lead ? (
        <div className="notice" role="status">
          Converting lead “{lead.name}” — the form is prefilled from the
          lead. Owner email is required: a phone-only lead needs an email
          added here before the tenant can be created.
          {lead.convertedTenantId ? (
            <>
              {' '}
              This lead is already linked to a tenant, so creating another
              one will not re-link it.
            </>
          ) : null}
        </div>
      ) : null}
      {leadLoading || plansLoading ? (
        <Skeleton />
      ) : (
        <section className="card form-narrow">
          <form onSubmit={submit} autoComplete="off" noValidate>
            <div className="inline-form">
              <label>
                Store name
                <input
                  value={name}
                  onChange={(event) => {
                    const next = event.target.value;
                    setName(next);
                    if (!slugTouched) setSlug(slugify(next));
                  }}
                  placeholder="Acme Store"
                  autoComplete="off"
                  aria-invalid={liveErrors.name ? true : undefined}
                  aria-describedby={liveErrors.name ? 'tc-name-error' : undefined}
                />
                {fieldError('name')}
              </label>
              <label>
                Slug (store address)
                <input
                  value={slug}
                  onChange={(event) => {
                    setSlugTouched(true);
                    setSlug(event.target.value.toLowerCase());
                  }}
                  placeholder="acme"
                  autoComplete="off"
                  aria-invalid={
                    liveErrors.slug || slugCheck === 'taken' ? true : undefined
                  }
                  aria-describedby="tc-slug-status"
                />
                {fieldError('slug')}
                <span id="tc-slug-status" role="status" className="muted-note">
                  {slugCheck === 'checking'
                    ? 'Checking slug availability…'
                    : slugCheck === 'taken'
                      ? 'That slug is already taken by another tenant.'
                      : slugCheck === 'free'
                        ? 'No existing tenant uses this slug.'
                        : slugCheck === 'unknown'
                          ? 'Slug availability could not be checked — the API will reject a duplicate on create.'
                          : '3–30 lowercase letters, numbers or hyphens. The slug cannot change after creation.'}
                </span>
              </label>
              <label>
                Owner email
                <input
                  type="email"
                  value={ownerEmail}
                  onChange={(event) => setOwnerEmail(event.target.value)}
                  placeholder="owner@example.com"
                  autoComplete="off"
                  aria-invalid={liveErrors.ownerEmail ? true : undefined}
                  aria-describedby={liveErrors.ownerEmail ? 'tc-ownerEmail-error' : undefined}
                />
                {fieldError('ownerEmail')}
              </label>
              <label>
                Owner phone (optional)
                <input
                  type="tel"
                  value={ownerPhone}
                  onChange={(event) => setOwnerPhone(event.target.value)}
                  placeholder="+8801XXXXXXXXX"
                  autoComplete="off"
                  aria-invalid={liveErrors.ownerPhone ? true : undefined}
                  aria-describedby={liveErrors.ownerPhone ? 'tc-ownerPhone-error' : undefined}
                />
                {fieldError('ownerPhone')}
              </label>
              {ownerIdentity === 'existing' ? (
                <div className="notice" role="status">
                  This email already has an EcoMate account. The tenant
                  will be linked to that account — the owner signs in
                  with their current password. No new password is set
                  here.
                </div>
              ) : (
              <label>
                Owner password
                <span style={{ display: 'flex', gap: 6 }}>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={ownerPassword}
                    onChange={(event) => setOwnerPassword(event.target.value)}
                    placeholder="At least 8 characters"
                    autoComplete="new-password"
                    aria-invalid={liveErrors.ownerPassword ? true : undefined}
                    aria-describedby={liveErrors.ownerPassword ? 'tc-ownerPassword-error' : undefined}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <button
                    type="button"
                    className="button button--ghost button--sm"
                    onClick={() => setShowPassword((value) => !value)}
                    aria-pressed={showPassword}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </span>
                {fieldError('ownerPassword')}
                {ownerIdentity === 'checking' ? (
                  <span className="muted-note">Checking owner account…</span>
                ) : ownerIdentity === 'unknown' ? (
                  <span className="muted-note">
                    Owner account could not be checked — if it already
                    exists, the API will ask you to use the existing
                    account instead of a new password.
                  </span>
                ) : null}
              </label>
              )}
              <label>
                Plan
                <select
                  value={planVersionId}
                  onChange={(event) => setPlanVersionId(event.target.value)}
                  aria-invalid={liveErrors.planVersionId ? true : undefined}
                  aria-describedby={liveErrors.planVersionId ? 'tc-planVersionId-error' : undefined}
                >
                  <option value="" disabled>
                    {planOptions.length === 0
                      ? 'No usable plan versions — create a plan first'
                      : 'Choose a plan'}
                  </option>
                  {planOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {fieldError('planVersionId')}
                {planNote ? <span className="muted-note">{planNote}</span> : null}
              </label>
              <label>
                Trial days (optional override)
                <input
                  type="number"
                  value={trialDays}
                  onChange={(event) => setTrialDays(event.target.value)}
                  placeholder="Plan default"
                  min={1}
                  max={365}
                  autoComplete="off"
                  aria-invalid={liveErrors.trialDays ? true : undefined}
                  aria-describedby={liveErrors.trialDays ? 'tc-trialDays-error' : undefined}
                />
                {fieldError('trialDays')}
              </label>
            </div>
            <p className="muted-note muted-note--gap-top">
              The store is provisioned right away — this can take up to about
              30 seconds while the workspace is seeded. The owner&apos;s
              subdomain becomes live once provisioning succeeds.
            </p>
            <div className="form-actions">
              <button
                type="submit"
                className="button button--accent"
                disabled={
                  busy ||
                  planOptions.length === 0 ||
                  !canCreate ||
                  Object.keys(validateTenantCreate(values)).length > 0 ||
                  slugCheck === 'taken'
                }
                title={
                  Object.keys(validateTenantCreate(values)).length > 0
                    ? 'Fill the required fields first'
                    : undefined
                }
              >
                {busy ? 'Creating and provisioning…' : 'Create tenant'}
              </button>
              <Link to="/tenants" className="button">
                Cancel
              </Link>
            </div>
          </form>
        </section>
      )}
    </>
  );
}
