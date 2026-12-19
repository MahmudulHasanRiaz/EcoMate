'use client';

import Link from 'next/link';
import { Fragment, useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  RESERVED_SLUGS,
  SLUG_PATTERN,
  slugify,
  validateAccountStep,
  validateSignup,
  normalizeBdPhone,
  validateStoreStep,
  type FieldErrors,
} from '@/lib/signup-validation';
import {
  SUBDOMAIN_CHECK_FAILED_MESSAGE,
  SUBDOMAIN_TAKEN_MESSAGE,
  SubdomainAvailabilityWatcher,
  type AvailabilityStatus,
} from '@/lib/subdomain-availability';
import { Turnstile } from './turnstile';
import type { PublicAddOn, PublicPlan } from '@/lib/plans';
import { addOnMonthlyCost, formatBdt, planBaseMonthly, resolveModuleAddOn } from '@/lib/plans';
import { trackConversion } from '@/lib/track-event';
import {
  RESEND_UNAVAILABLE_MESSAGE,
  SIGNUP_UNAVAILABLE_BODY,
  SIGNUP_UNAVAILABLE_HEADING,
  isCaptchaNotConfiguredError,
  isSignupVerificationAvailable,
} from '@/lib/verification';

type Step = 1 | 2 | 3;

interface FormState {
  tenantName: string;
  slug: string;
  ownerEmail: string;
  ownerPhone: string;
  password: string;
  confirmPassword: string;
  acceptTerms: boolean;
}

const INITIAL: FormState = {
  tenantName: '',
  slug: '',
  ownerEmail: '',
  ownerPhone: '',
  password: '',
  confirmPassword: '',
  acceptTerms: false,
};

function serverMessage(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const message = (data as { message?: string | string[] }).message;
  if (Array.isArray(message)) return message.join(' ');
  if (typeof message === 'string' && message.trim()) return message;
  return fallback;
}

/**
 * Honest unavailable state: verification is not configured, so there is
 * no challenge to complete — never show the fake "complete the
 * challenge" error. Links to the lead form so visitors can still reach
 * us (a human can set their store up).
 */
function SignupUnavailable() {
  return (
    <div className="wizard">
      <div className="success-panel">
        <div className="success-mark success-mark--danger" aria-hidden>
          !
        </div>
        <h2>{SIGNUP_UNAVAILABLE_HEADING}</h2>
        <p>{SIGNUP_UNAVAILABLE_BODY}</p>
        <p className="center-note">
          In a hurry?{' '}
          <Link className="inline-link" href="/#demo">
            Contact us
          </Link>{' '}
          and we will set your store up for you.
        </p>
      </div>
    </div>
  );
}

export function SignupWizard({ tenantDomain, plans = [], addOns = [], query = {}, locale = 'en' }: { tenantDomain: string; plans?: PublicPlan[]; addOns?: PublicAddOn[]; query?: Record<string,string>; locale?: 'en' | 'bn' }) {
  const bn = locale === 'bn';
  const intent = query.intent === 'purchase' ? 'purchase' : 'trial';
  const billingMonths = query.billing === 'y12' ? 12 : query.billing === 'y24' ? 24 : 1;
  const payMonths = billingMonths === 12 ? 11 : billingMonths === 24 ? 22 : 1;
  const extraCredits = Math.max(0, parseInt(query.extraCredits || '0', 10) || 0);
  const plan = plans.find((x) => x.slug === query.plan) ?? null;
  const moduleSel = (query.modules || '').split(',').filter(Boolean).map((part) => { const [id,q] = part.split(':'); return { id, quantity: Math.min(50, Math.max(1, parseInt(q || '1',10)||1)) }; });
  // Same console catalogue the builder priced from, resolved by exact
  // identity (builder key / console slug / add-on id / feature key) —
  // never substring, never a raw key as the name, never ৳0 for a
  // module the console has not published: that row is unavailable
  // and blocks purchase instead of silently under-pricing the total.
  const moduleRows = moduleSel.map((m) => {
    const { def, addOn } = resolveModuleAddOn(addOns, m.id);
    const available = !!addOn && addOn.price !== null && addOn.price > 0;
    return {
      ...m,
      // Send the canonical console slug to provisioning.
      submitId: addOn?.slug ?? def?.slug ?? m.id,
      name: addOn?.name ?? def?.name ?? 'Module',
      monthly: available ? addOnMonthlyCost(addOn) * m.quantity : 0,
      available,
    };
  });
  const hasUnavailableModule = intent === 'purchase' && moduleRows.some((m) => !m.available);
  const planMonthly = plan ? planBaseMonthly(plan) : 0;
  const extraMonthly = extraCredits * (plan?.perOrderRate ?? 0);
  const monthlyTotal = (plan ? planMonthly + extraMonthly : 0) + moduleRows.reduce((t,m)=>t+m.monthly,0);
  const periodTotal = monthlyTotal * payMonths;
  // Mirrors the platform's fail-closed rule: in production without a
  // Turnstile site key no challenge can render, so the wizard never
  // opens (see lib/verification.ts). Direct member accesses — only
  // these are inlined into the client bundle at build time.
  const verificationAvailable = isSignupVerificationAvailable({
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_TURNSTILE_SITE_KEY:
      process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
  });
  const [step, setStep] = useState<Step>(1);
  const [form, setForm] = useState<FormState>(INITIAL);
  const [slugTouched, setSlugTouched] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [captchaToken, setCaptchaToken] = useState('');
  const [resendToken, setResendToken] = useState('');
  const [website, setWebsite] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState('');
  const [verificationUnavailable, setVerificationUnavailable] = useState(false);
  const [result, setResult] = useState<{ email: string } | null>(null);
  const [resending, setResending] = useState(false);
  const [resendMessage, setResendMessage] = useState('');
  const [resendError, setResendError] = useState('');
  const [couponCode, setCouponCode] = useState(query.coupon || '');
  const [couponQuote, setCouponQuote] = useState<{ code: string; couponDiscount: number; total: number } | null>(null);
  const [couponError, setCouponError] = useState('');
  const [couponChecking, setCouponChecking] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  // Live subdomain availability (debounced 500 ms, sequenced — see
  // lib/subdomain-availability.ts). The watcher is created once and
  // disposed on unmount.
  const [availability, setAvailability] = useState<AvailabilityStatus>({
    state: 'idle',
  });
  const [watcher] = useState(
    () => new SubdomainAvailabilityWatcher(setAvailability),
  );
  useEffect(() => () => watcher.dispose(), [watcher]);

  // The slug the server judges: the same normalisation submit uses.
  const normalisedSlug = form.slug.trim().toLowerCase();
  // Locally valid = passes the client-side format + reserved checks, the
  // same rules validateStoreStep applies. Only such slugs are checked
  // against the API; anything else is answered locally, instantly.
  const slugLocallyValid =
    SLUG_PATTERN.test(normalisedSlug) && !RESERVED_SLUGS.has(normalisedSlug);
  // The auto-slugify from the store name (update() above) changes
  // normalisedSlug too, so typing a store name checks the derived slug
  // without the user touching the field.
  useEffect(() => {
    watcher.observe(slugLocallyValid ? normalisedSlug : null);
  }, [watcher, normalisedSlug, slugLocallyValid]);

  // Only a positive "taken" answer for the CURRENT slug blocks. Checking,
  // error and rate-limited never block — submit is the authority when
  // the check cannot run.
  const isTakenForCurrentSlug =
    availability.state === 'taken' &&
    availability.slug === normalisedSlug;
  const isAvailableForCurrentSlug =
    availability.state === 'available' &&
    availability.slug === normalisedSlug;
  const isCheckingForCurrentSlug =
    availability.state === 'checking' &&
    availability.slug === normalisedSlug;
  const isCheckFailedForCurrentSlug =
    (availability.state === 'error' ||
      availability.state === 'rate-limited') &&
    availability.slug === normalisedSlug;

  useEffect(() => { try { const raw = sessionStorage.getItem('ecomate-signup'); if (raw) { const saved = JSON.parse(raw); setForm((c)=>({ ...c, tenantName: saved.tenantName||'', slug: saved.slug||'', ownerEmail: saved.ownerEmail||'', ownerPhone: saved.ownerPhone||'' })); if (saved.slug) setSlugTouched(true); } } catch {} }, []);
  useEffect(() => { try { sessionStorage.setItem('ecomate-signup', JSON.stringify({ tenantName: form.tenantName, slug: form.slug, ownerEmail: form.ownerEmail, ownerPhone: form.ownerPhone })); } catch {} }, [form.tenantName, form.slug, form.ownerEmail, form.ownerPhone]);
  const onToken = useCallback((token: string) => setCaptchaToken(token), []);
  const onResendToken = useCallback(
    (token: string) => setResendToken(token),
    [],
  );

  const update = (key: keyof FormState, value: string | boolean) => {
    setForm((current) => {
      const next = { ...current, [key]: value };
      if (key === 'tenantName' && !slugTouched) {
        next.slug = slugify(String(value));
      }
      return next;
    });
    setErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const next = () => {
    const nextErrors =
      step === 1
        ? validateStoreStep(form)
        : validateAccountStep(form);
    // A taken slug blocks exactly like a reserved one, through the same
    // errors.slug mechanism — so step-1 and submit validation both see it.
    if (step === 1 && isTakenForCurrentSlug) {
      nextErrors.slug = SUBDOMAIN_TAKEN_MESSAGE;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setServerError('');
    setStep((current) => Math.min(3, current + 1) as Step);
  };

  const back = () => {
    setErrors({});
    setServerError('');
    setStep((current) => Math.max(1, current - 1) as Step);
  };

  const applyCoupon = async (): Promise<boolean> => {
    const code = couponCode.trim().toUpperCase();
    if (!code) { setCouponQuote(null); setCouponError(''); return true; }
    setCouponChecking(true);
    setCouponError('');
    try {
      const response = await fetch('/api/public/signup/coupon/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          planSlug: query.plan,
          billingMonths,
          modules: moduleRows.map((m) => ({ id: m.submitId, quantity: m.quantity })),
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        setCouponQuote(null);
        setCouponError(serverMessage(data, 'This coupon could not be applied.'));
        return false;
      }
      setCouponQuote({ code, couponDiscount: Number(data.couponDiscount) || 0, total: Number(data.total) || 0 });
      return true;
    } catch {
      setCouponQuote(null);
      setCouponError('Could not check the coupon. Please try again.');
      return false;
    } finally {
      setCouponChecking(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitAttempted(true);
    const nextErrors = validateSignup(form);
    if (isTakenForCurrentSlug) {
      nextErrors.slug = SUBDOMAIN_TAKEN_MESSAGE;
      setErrors(nextErrors);
      // The slug field lives on step 1 — take the user back there so the
      // block is visible instead of a silent no-op on step 3.
      setStep(1);
      return;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    if (hasUnavailableModule) {
      setServerError('One of the selected modules is not available for purchase right now. Please go back to pricing and choose again.');
      return;
    }
    // A typed-but-unapplied coupon is validated before signup, so an
    // invalid code fails here with the reason — never silently dropped
    // or discovered on the invoice.
    if (intent === 'purchase' && couponCode.trim() && couponQuote?.code !== couponCode.trim().toUpperCase()) {
      const ok = await applyCoupon();
      if (!ok) return;
    }

    setSubmitting(true);
    setServerError('');
    try {
      const response = await fetch('/api/public/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantName: form.tenantName.trim(),
          slug: form.slug.trim().toLowerCase(),
          ownerEmail: form.ownerEmail.trim(),
          ownerPhone: normalizeBdPhone(form.ownerPhone) || undefined,
          intent,
          planSlug: intent === 'purchase' ? query.plan : 'trial',
          billingMonths,
          modules: moduleRows.map((m) => ({ id: m.submitId, quantity: m.quantity })),
          extraCredits,
          couponCode: couponCode.trim() || undefined,
          password: form.password,
          captchaToken: captchaToken || undefined,
          website,
          acceptTerms: true,
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        // The platform distinguishes "verification not configured" from
        // a genuine challenge failure: the former shows the honest
        // unavailable state, never the fake challenge error.
        if (isCaptchaNotConfiguredError(data)) {
          setVerificationUnavailable(true);
          return;
        }
        setServerError(
          serverMessage(data, 'Signup could not be completed. Please try again.'),
        );
        return;
      }
      // Own-tracking conversion: browser pixel/GA4/Ads + server relay
      // sharing one dedup event_id. No-op when unconfigured.
      trackConversion({
        eventName: 'CompleteRegistration',
        ga4EventName: 'sign_up',
        eventId:
          typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `signup-${Date.now()}`,
        email: form.ownerEmail.trim().toLowerCase(),
        adsLabel: 'signup',
        serverRelay: true,
      });
      setResult({ email: form.ownerEmail.trim().toLowerCase() });
    } catch {
      setServerError('Could not reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const resend = async () => {
    if (!result) return;
    setResending(true);
    setResendMessage('');
    setResendError('');
    try {
      const response = await fetch('/api/public/signup/resend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: result.email,
          captchaToken: resendToken || undefined,
          website: '',
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        if (isCaptchaNotConfiguredError(data)) {
          setResendError(RESEND_UNAVAILABLE_MESSAGE);
          return;
        }
        setResendError(
          serverMessage(data, 'Could not resend the email. Please try again.'),
        );
        return;
      }
      setResendMessage(
        serverMessage(
          data,
          'If a pending signup exists for this email, a new link has been sent.',
        ),
      );
    } catch {
      setResendError('Could not reach the server. Please try again.');
    } finally {
      setResending(false);
    }
  };

  // No challenge can render (no site key in this build) or the server
  // said verification is not configured: show the honest state instead
  // of the form. No submit is ever attempted from this state.
  if (!verificationAvailable || verificationUnavailable) {
    return <SignupUnavailable />;
  }

  if (result) {
    return (
      <div className="wizard">
        <div className="success-panel">
          <div className="success-mark" aria-hidden>
            ✓
          </div>
          <h2>{bn ? 'Inbox দেখুন' : 'Check your inbox'}</h2>
          <p>
            We sent a verification link to <strong>{result.email}</strong>. It
            expires in 24 hours. Open it to finish setting up your store.
          </p>
          <Turnstile onToken={onResendToken} />
          <button
            className="button button--ghost"
            type="button"
            onClick={resend}
            disabled={resending}
          >
            {resending ? (bn ? 'পাঠানো হচ্ছে…' : 'Sending…') : (bn ? 'Verification email আবার পাঠান' : 'Resend verification email')}
          </button>
          {resendMessage && <p className="hint">{resendMessage}</p>}
          {resendError && (
            <p className="error" role="alert">
              {resendError}
            </p>
          )}
          <p className="center-note">
            Wrong email?{' '}
            <Link className="inline-link" href="/signup">
              Start again
            </Link>
          </p>
        </div>
      </div>
    );
  }

  const packageSummary = (
    <div className="summary" aria-label="Selected package"><dl>
      <dt>Package</dt><dd>{intent === 'purchase' ? `${plan?.name ?? query.plan ?? 'Selected'} plan — direct purchase (not trial)` : 'Free trial package'}</dd>
      {intent === 'purchase' && plan && (<><dt>Base plan</dt><dd>{plan.name} plan{plan.includedOrders ? ` (${plan.includedOrders.toLocaleString()} order credits)` : ''} — {formatBdt(planMonthly)}/month</dd></>)}
      {intent === 'purchase' && moduleRows.map((m)=>(<Fragment key={m.id}><dt>{m.name}</dt><dd>{m.available ? <>× {m.quantity} — {formatBdt(m.monthly)}/month</> : 'Not available for purchase right now'}</dd></Fragment>))}
      {intent === 'purchase' && extraCredits > 0 && (<><dt>Extra credit</dt><dd>+{extraCredits.toLocaleString()} — {formatBdt(extraMonthly)}/month</dd></>)}
      {intent === 'purchase' && hasUnavailableModule && (<><dt>Modules</dt><dd>One selected module is unavailable, so this package cannot be bought as shown. Please choose again from pricing.</dd></>)}
      {intent === 'purchase' && !hasUnavailableModule && (<><dt>Total</dt><dd>{formatBdt(monthlyTotal)}/month{billingMonths>1 ? ` · ${formatBdt(periodTotal)} for ${billingMonths} months (${billingMonths-payMonths} month free)` : ''}</dd>
      {couponQuote && (<><dt>Coupon {couponQuote.code}</dt><dd>−{formatBdt(couponQuote.couponDiscount)} · payable {formatBdt(couponQuote.total)}{billingMonths>1 ? ` for ${billingMonths} months` : ''}</dd></>)}
      <dt>Payment</dt><dd>Invoice after signup — manual payment or coupon; activates when paid (100% coupon immediately).</dd></>)}
      {intent === 'trial' && (<><dt>Trial</dt><dd>Free trial package with its configured limits/features. No card needed; buy a plan anytime.</dd></>)}
    </dl>
    {intent === 'purchase' && !hasUnavailableModule && (
      <div className="field">
        <label htmlFor="couponCode">{bn ? 'Coupon code (ঐচ্ছিক)' : 'Coupon code (optional)'}</label>
        <div className="row">
          <input id="couponCode" className="input" value={couponCode} onChange={(e)=>{ setCouponCode(e.target.value.toUpperCase()); setCouponQuote(null); setCouponError(''); }} placeholder="Coupon code" autoComplete="off" maxLength={64} />
          <button type="button" className="button button--ghost" onClick={applyCoupon} disabled={couponChecking || !couponCode.trim()}>{couponChecking ? (bn ? 'যাচাই হচ্ছে…' : 'Checking…') : (bn ? 'প্রয়োগ করুন' : 'Apply')}</button>
        </div>
        {couponQuote && <p className="hint">Coupon applied — {formatBdt(couponQuote.couponDiscount)} off. Payable: {formatBdt(couponQuote.total)}.</p>}
        {couponError && <p className="error" role="alert">{couponError}</p>}
      </div>
    )}
    </div>
  );

  return (
    <form className="wizard" onSubmit={submit} noValidate>
      <div className="stepper" aria-label="Signup progress">
        {(
          [
            [1, 'Store'],
            [2, 'Account'],
            [3, 'Review'],
          ] as const
        ).map(([number, label]) => (
          <span
            className="step-pill"
            data-active={step === number}
            key={number}
          >
            <span aria-hidden>{number}</span>
            {label}
          </span>
        ))}
      </div>

      {packageSummary}
      {serverError && (
        <div className="notice" role="alert">
          {serverError}
        </div>
      )}

      {step === 1 && (
        <>
          <div className="field">
            <label htmlFor="tenantName">{bn ? 'Store-এর নাম' : 'Store name'}</label>
            <input
              id="tenantName"
              className="input"
              value={form.tenantName}
              onChange={(event) => update('tenantName', event.target.value)}
              placeholder="Acme Store"
              autoComplete="organization"
              maxLength={80}
              autoFocus
            />
            {errors.tenantName && (
              <p className="error" role="alert">
                {errors.tenantName}
              </p>
            )}
          </div>

          <div className="field">
            <label htmlFor="slug">{bn ? 'Store address' : 'Store address'}</label>
            <input
              id="slug"
              className="input"
              value={form.slug}
              onChange={(event) => {
                setSlugTouched(true);
                update('slug', event.target.value.toLowerCase());
              }}
              placeholder="acme-store"
              autoComplete="off"
              spellCheck={false}
              maxLength={30}
            />
            <p className="hint">
              3–30 lowercase letters, numbers or hyphens. This becomes your
              subdomain; you can connect a custom domain later.
            </p>
            {slugLocallyValid && (
              <p className="hint">
                {normalisedSlug}.{tenantDomain}
              </p>
            )}
            {isTakenForCurrentSlug ? (
              <p className="error" role="alert">
                {SUBDOMAIN_TAKEN_MESSAGE}
              </p>
            ) : errors.slug ? (
              <p className="error" role="alert">
                {errors.slug}
              </p>
            ) : isCheckingForCurrentSlug ? (
              <p className="hint">{bn ? 'পাওয়া যাচ্ছে কিনা দেখছি…' : 'Checking availability…'}</p>
            ) : isAvailableForCurrentSlug ? (
              <p className="hint">{bn ? 'পাওয়া যাচ্ছে' : 'Available'}</p>
            ) : isCheckFailedForCurrentSlug ? (
              <p className="hint">{SUBDOMAIN_CHECK_FAILED_MESSAGE}</p>
            ) : null}
          </div>
        </>
      )}

      {step === 2 && (
        <>
          <div className="field">
            <label htmlFor="ownerEmail">{bn ? 'মালিকের email' : 'Owner email'}</label>
            <input
              id="ownerEmail"
              className="input"
              type="email"
              value={form.ownerEmail}
              onChange={(event) => update('ownerEmail', event.target.value)}
              placeholder="owner@example.com"
              autoComplete="email"
              maxLength={254}
              autoFocus
            />
            {errors.ownerEmail && (
              <p className="error" role="alert">
                {errors.ownerEmail}
              </p>
            )}
          </div>

          <div className="field">
            <label htmlFor="ownerPhone">{bn ? 'Phone (ঐচ্ছিক)' : 'Phone (optional)'}</label>
            <input
              id="ownerPhone"
              className="input"
              type="tel"
              value={form.ownerPhone}
              onChange={(event) => update('ownerPhone', event.target.value)}
              placeholder="+880 1700 000000"
              autoComplete="tel"
              maxLength={30}
            />
            {form.ownerPhone && normalizeBdPhone(form.ownerPhone) && <p className="hint">{normalizeBdPhone(form.ownerPhone)}</p>}
            {errors.ownerPhone && (
              <p className="error" role="alert">
                {errors.ownerPhone}
              </p>
            )}
          </div>

          <div className="row">
            <div className="field">
              <label htmlFor="password">{bn ? 'Password' : 'Password'}</label>
              <input
                id="password"
                className="input"
                type="password"
                value={form.password}
                onChange={(event) => update('password', event.target.value)}
                autoComplete="new-password"
                minLength={12}
                maxLength={72}
              />
              {errors.password && (
                <p className="error" role="alert">
                  {errors.password}
                </p>
              )}
            </div>
            <div className="field">
              <label htmlFor="confirmPassword">{bn ? 'Password আবার দিন' : 'Confirm password'}</label>
              <input
                id="confirmPassword"
                className="input"
                type="password"
                value={form.confirmPassword}
                onChange={(event) =>
                  update('confirmPassword', event.target.value)
                }
                autoComplete="new-password"
                minLength={12}
                maxLength={72}
              />
              {errors.confirmPassword && (
                <p className="error" role="alert">
                  {errors.confirmPassword}
                </p>
              )}
            </div>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <div className="summary">
            <dl>
              <dt>Store</dt>
              <dd>{form.tenantName}</dd>
              <dt>Store address</dt>
              <dd>
                {normalisedSlug}.{tenantDomain}
              </dd>
              <dt>Owner email</dt>
              <dd>{form.ownerEmail}</dd>
              {form.ownerPhone && (
                <>
                  <dt>Phone</dt>
                  <dd>{normalizeBdPhone(form.ownerPhone) || form.ownerPhone}</dd>
                </>
              )}
            </dl>
            <p className="hint"><button type="button" className="inline-link" onClick={()=>setStep(1)}>{bn ? 'Store বদলান' : 'Edit store'}</button>{' · '}<button type="button" className="inline-link" onClick={()=>setStep(2)}>{bn ? 'Account বদলান' : 'Edit account'}</button></p>
          </div>
          <div className="checkbox-row">
            <input
              id="acceptTerms"
              type="checkbox"
              checked={form.acceptTerms}
              onChange={(event) => update('acceptTerms', event.target.checked)}
            />
            <label htmlFor="acceptTerms">
              I agree to the{' '}
              <a href="/terms" target="_blank" rel="noreferrer">
                terms of service
              </a>{' '}
              and{' '}
              <a href="/privacy" target="_blank" rel="noreferrer">
                privacy policy
              </a>
              , and to receive account email for this workspace.
            </label>
          </div>
          {submitAttempted && errors.acceptTerms && (
            <p className="error" role="alert">
              {errors.acceptTerms}
            </p>
          )}

          <div className="hp" aria-hidden="true">
            <label htmlFor="website">Website</label>
            <input
              id="website"
              tabIndex={-1}
              autoComplete="off"
              value={website}
              onChange={(event) => setWebsite(event.target.value)}
            />
          </div>

          <Turnstile onToken={onToken} />
        </>
      )}

      <div className="actions">
        {step > 1 ? (
          <button
            className="button button--ghost"
            type="button"
            onClick={back}
            disabled={submitting}
          >
            {bn ? 'পিছনে' : 'Back'}
          </button>
        ) : (
          <span />
        )}
        {step < 3 ? (
          <button className="button" type="button" onClick={next}>
            {bn ? 'এগিয়ে যান' : 'Continue'}
          </button>
        ) : (
          <button className="button" type="submit" disabled={submitting || !form.acceptTerms || !captchaToken}>
            {submitting ? (bn ? 'তৈরি হচ্ছে…' : 'Creating…') : (bn ? 'Account তৈরি করুন' : 'Create account')}
          </button>
        )}
      </div>
    </form>
  );
}
