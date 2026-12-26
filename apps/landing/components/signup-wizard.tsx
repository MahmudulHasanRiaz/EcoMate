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
import {
  addOnMonthlyCost,
  formatBdt,
  planBaseMonthly,
  resolveModuleAddOn,
  trialDaysForPlans,
} from '@/lib/plans';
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

/** Field order for focus-first-invalid; step each field lives on. */
const FIELD_ORDER = [
  'tenantName',
  'slug',
  'ownerEmail',
  'ownerPhone',
  'password',
  'confirmPassword',
  'acceptTerms',
] as const;
const FIELD_STEP: Record<(typeof FIELD_ORDER)[number], Step> = {
  tenantName: 1,
  slug: 1,
  ownerEmail: 2,
  ownerPhone: 2,
  password: 2,
  confirmPassword: 2,
  acceptTerms: 3,
};

function serverMessage(data: unknown, fallback: string): string {
  if (!data || typeof data !== 'object') return fallback;
  const message = (data as { message?: string | string[] }).message;
  if (Array.isArray(message)) return message.join(' ');
  if (typeof message === 'string' && message.trim()) return message;
  return fallback;
}

/**
 * Server messages are English-only; on the BN surface showing one would
 * mix languages, so BN always gets the localized fallback (the specific
 * server detail is traded for a single-language surface — Boss rule).
 */
function localizedServerMessage(bn: boolean, data: unknown, fallback: string): string {
  return bn ? fallback : serverMessage(data, fallback);
}

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
function toBnDigits(value: string): string {
  return value.replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)]);
}

/**
 * Honest unavailable state: verification is not configured, so there is
 * no challenge to complete — never show the fake "complete the
 * challenge" error. Links to the lead form so visitors can still reach
 * us (a human can set their store up).
 */
function SignupUnavailable({ bn }: { bn: boolean }) {
  return (
    <div className="wizard">
      <div className="success-panel">
        <div className="success-mark success-mark--danger" aria-hidden>
          !
        </div>
        <h2>{bn ? 'সাইনআপ আপাতত বন্ধ আছে' : SIGNUP_UNAVAILABLE_HEADING}</h2>
        <p>
          {bn
            ? 'এই মুহূর্তে নতুন সাইনআপ যাচাই করা যাচ্ছে না — ভুয়া অ্যাকাউন্ট ঠেকানোর যাচাইটি আমাদের দিকে এখনো চালু হয়নি। কিছুক্ষণ পরে আবার চেষ্টা করুন।'
            : SIGNUP_UNAVAILABLE_BODY}
        </p>
        <p className="center-note">
          {bn ? 'তাড়া থাকলে ' : 'In a hurry? '}
          <Link className="inline-link" href="/#demo">
            {bn ? 'আমাদের জানান' : 'Contact us'}
          </Link>
          {bn ? ', আমরা আপনার স্টোর তৈরি করে দেব।' : ' and we will set your store up for you.'}
        </p>
      </div>
    </div>
  );
}

/** Password input with a compact show/hide toggle (radius 4px). */
function PasswordField({
  id,
  label,
  value,
  onChange,
  error,
  hint,
  bn,
  autoFocus,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  hint?: string;
  bn: boolean;
  autoFocus?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  const describedBy = error ? `err-${id}` : hint ? `hint-${id}` : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div style={{ position: 'relative' }}>
        <input
          id={id}
          className="input"
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          autoComplete="new-password"
          minLength={12}
          maxLength={72}
          autoFocus={autoFocus}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          style={{ paddingRight: 72, borderRadius: 4 }}
        />
        <button
          type="button"
          className="inline-link"
          onClick={() => setVisible((v) => !v)}
          aria-label={
            visible
              ? bn
                ? 'পাসওয়ার্ড লুকান'
                : 'Hide password'
              : bn
                ? 'পাসওয়ার্ড দেখান'
                : 'Show password'
          }
          aria-pressed={visible}
          style={{
            position: 'absolute',
            right: 6,
            top: '50%',
            transform: 'translateY(-50%)',
            background: 'transparent',
            border: 'none',
            borderRadius: 4,
            padding: '4px 8px',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          {visible ? (bn ? 'লুকান' : 'Hide') : bn ? 'দেখান' : 'Show'}
        </button>
      </div>
      {error ? (
        <p className="error" id={`err-${id}`} role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="hint" id={`hint-${id}`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function SignupWizard({ tenantDomain, plans = [], addOns = [], query = {}, locale = 'en' }: { tenantDomain: string; plans?: PublicPlan[]; addOns?: PublicAddOn[]; query?: Record<string,string>; locale?: 'en' | 'bn' }) {
  const bn = locale === 'bn';
  const num = (n: number) => n.toLocaleString(bn ? 'bn-BD' : 'en-US');
  const money = (n: number) => (bn ? toBnDigits(formatBdt(n)) : formatBdt(n));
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
      name: addOn?.name ?? def?.name ?? (bn ? 'মডিউল' : 'Module'),
      monthly: available ? addOnMonthlyCost(addOn) * m.quantity : 0,
      available,
    };
  });
  const hasUnavailableModule = intent === 'purchase' && moduleRows.some((m) => !m.available);
  const planMonthly = plan ? planBaseMonthly(plan) : 0;
  const extraMonthly = extraCredits * (plan?.perOrderRate ?? 0);
  const monthlyTotal = (plan ? planMonthly + extraMonthly : 0) + moduleRows.reduce((t,m)=>t+m.monthly,0);
  const periodTotal = monthlyTotal * payMonths;
  // Exact trial terms, config-sourced only: days from the cheapest
  // trial-bearing public plan (same derivation as the landing copy in
  // lib/plans.ts) or the env fallback; credits from that plan's
  // includedOrders. Unknown parts are omitted, never invented.
  const trialPlan =
    plans
      .filter((p) => p.trialDays > 0)
      .sort((a, b) => (a.price ?? 0) - (b.price ?? 0) || a.sortOrder - b.sortOrder)[0] ?? null;
  const trialDays = trialDaysForPlans(plans, process.env.NEXT_PUBLIC_TRIAL_DAYS);
  const trialCredits =
    trialPlan?.includedOrders && trialPlan.includedOrders > 0
      ? trialPlan.includedOrders
      : null;
  const trialTerms = [
    trialDays
      ? bn
        ? `${num(trialDays)} দিনের ফ্রি ট্রায়াল`
        : `${num(trialDays)}-day free trial`
      : bn
        ? 'ফ্রি ট্রায়াল'
        : 'Free trial',
    ...(trialCredits
      ? [bn ? `${num(trialCredits)} অর্ডার ক্রেডিট` : `${num(trialCredits)} order credits`]
      : []),
    bn ? 'কার্ড লাগবে না' : 'No card needed',
    bn ? 'যেকোনো সময় প্যাকেজ কেনা যাবে' : 'Buy a plan anytime',
  ].join(' · ');
  // Mirrors the platform's fail-closed rule: in production without a
  // Turnstile site key no challenge can render, so the wizard never
  // opens (see lib/verification.ts). Direct member accesses — only
  // these are inlined into the client bundle at build time.
  const verificationAvailable = isSignupVerificationAvailable({
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_TURNSTILE_SITE_KEY:
      process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY,
  });
  // No site key (local dev): no challenge can ever produce a token, so
  // Create must not wait for one. In production the unavailable state
  // above already covers the missing-key case.
  const captchaRequired = Boolean(
    (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? '').trim(),
  );
  const takenMessage = bn
    ? 'এই স্টোর ঠিকানাটি ইতিমধ্যে নেওয়া হয়েছে। অন্য একটি চেষ্টা করুন।'
    : SUBDOMAIN_TAKEN_MESSAGE;
  const checkFailedMessage = bn
    ? 'পাওয়া যাচ্ছে কিনা যাচাই করা যায়নি — এগিয়ে যেতে পারেন, সাইনআপের সময় নিশ্চিত করা হবে।'
    : SUBDOMAIN_CHECK_FAILED_MESSAGE;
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
  // The auto-slugify from the store name (update() below) changes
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

  /** Move to the first invalid field's step and focus it. */
  const focusFirstError = (nextErrors: FieldErrors) => {
    const field = FIELD_ORDER.find((f) => nextErrors[f]);
    if (!field) return;
    setStep(FIELD_STEP[field]);
    window.setTimeout(() => document.getElementById(field)?.focus(), 30);
  };

  const next = () => {
    const nextErrors =
      step === 1
        ? validateStoreStep(form, locale)
        : validateAccountStep(form, locale);
    // A taken slug blocks exactly like a reserved one, through the same
    // errors.slug mechanism — so step-1 and submit validation both see it.
    if (step === 1 && isTakenForCurrentSlug) {
      nextErrors.slug = takenMessage;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(nextErrors);
      return;
    }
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
        setCouponError(localizedServerMessage(bn, data, bn ? 'এই কুপনটি প্রয়োগ করা যায়নি।' : 'This coupon could not be applied.'));
        return false;
      }
      setCouponQuote({ code, couponDiscount: Number(data.couponDiscount) || 0, total: Number(data.total) || 0 });
      return true;
    } catch {
      setCouponQuote(null);
      setCouponError(bn ? 'কুপন যাচাই করা যায়নি। আবার চেষ্টা করুন।' : 'Could not check the coupon. Please try again.');
      return false;
    } finally {
      setCouponChecking(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitAttempted(true);
    const nextErrors = validateSignup(form, locale);
    if (isTakenForCurrentSlug) {
      nextErrors.slug = takenMessage;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      // Take the user to the step holding the first invalid field so
      // the block is visible and focused instead of a silent no-op.
      focusFirstError(nextErrors);
      return;
    }
    if (hasUnavailableModule) {
      setServerError(bn ? 'নির্বাচিত মডিউলগুলোর একটি এখন কেনা যাচ্ছে না। মূল্যের পাতায় ফিরে আবার বেছে নিন।' : 'One of the selected modules is not available for purchase right now. Please go back to pricing and choose again.');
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
          localizedServerMessage(bn, data, bn ? 'সাইনআপ শেষ করা যায়নি। আবার চেষ্টা করুন।' : 'Signup could not be completed. Please try again.'),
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
      setServerError(bn ? 'সার্ভারে পৌঁছানো যায়নি। আবার চেষ্টা করুন।' : 'Could not reach the server. Please try again.');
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
          setResendError(bn ? 'এই মুহূর্তে ইমেইল পাঠানো যাচ্ছে না, কারণ আমাদের দিকে যাচাই চালু নেই। কিছুক্ষণ পরে আবার চেষ্টা করুন।' : RESEND_UNAVAILABLE_MESSAGE);
          return;
        }
        setResendError(
          localizedServerMessage(bn, data, bn ? 'ইমেইল আবার পাঠানো যায়নি। আবার চেষ্টা করুন।' : 'Could not resend the email. Please try again.'),
        );
        return;
      }
      setResendMessage(
        localizedServerMessage(
          bn,
          data,
          bn ? 'এই ইমেইলের জন্য অপেক্ষমাণ সাইনআপ থাকলে নতুন লিংক পাঠানো হয়েছে।' : 'If a pending signup exists for this email, a new link has been sent.',
        ),
      );
    } catch {
      setResendError(bn ? 'সার্ভারে পৌঁছানো যায়নি। আবার চেষ্টা করুন।' : 'Could not reach the server. Please try again.');
    } finally {
      setResending(false);
    }
  };

  // No challenge can render (no site key in this build) or the server
  // said verification is not configured: show the honest state instead
  // of the form. No submit is ever attempted from this state.
  if (!verificationAvailable || verificationUnavailable) {
    return <SignupUnavailable bn={bn} />;
  }

  if (result) {
    return (
      <div className="wizard">
        <div className="success-panel">
          <div className="success-mark" aria-hidden>
            ✓
          </div>
          <h2>{bn ? 'ইনবক্স দেখুন' : 'Check your inbox'}</h2>
          <p>
            {bn ? (
              <>
                <strong>{result.email}</strong> ঠিকানায় যাচাইয়ের লিংক পাঠানো
                হয়েছে। লিংকটি {num(24)} ঘণ্টা পর্যন্ত কাজ করবে। স্টোর তৈরি
                শেষ করতে লিংকটি খুলুন।
              </>
            ) : (
              <>
                We sent a verification link to <strong>{result.email}</strong>.
                It expires in 24 hours. Open it to finish setting up your
                store.
              </>
            )}
          </p>
          <Turnstile onToken={onResendToken} />
          <button
            className="button button--ghost"
            type="button"
            onClick={resend}
            disabled={resending}
          >
            {resending ? (bn ? 'পাঠানো হচ্ছে…' : 'Sending…') : bn ? 'যাচাইয়ের ইমেইল আবার পাঠান' : 'Resend verification email'}
          </button>
          {resendMessage && <p className="hint">{resendMessage}</p>}
          {resendError && (
            <p className="error" role="alert">
              {resendError}
            </p>
          )}
          <p className="center-note">
            {bn ? 'ভুল ইমেইল? ' : 'Wrong email? '}
            <Link className="inline-link" href="/signup">
              {bn ? 'আবার শুরু করুন' : 'Start again'}
            </Link>
          </p>
        </div>
      </div>
    );
  }

  // Builder selection is always shown back — plan, modules and extra
  // credits carried in from pricing, for trial as well as purchase.
  // Prices only where money is due now (purchase); trial rows carry no
  // price claim.
  const packageSummary = (
    <div className="summary" aria-label={bn ? 'নির্বাচিত প্যাকেজ' : 'Selected package'}><dl>
      {intent === 'purchase' ? (
        <>
          <dt>{bn ? 'প্যাকেজ' : 'Package'}</dt>
          <dd>
            {plan
              ? bn
                ? `${plan.name} প্যাকেজ — সরাসরি কেনা (ট্রায়াল নয়)`
                : `${plan.name} plan — direct purchase (not trial)`
              : bn
                ? 'নির্বাচিত প্যাকেজ — সরাসরি কেনা (ট্রায়াল নয়)'
                : 'Selected plan — direct purchase (not trial)'}
          </dd>
          {plan && (<><dt>{bn ? 'মূল প্যাকেজ' : 'Base plan'}</dt><dd>{plan.name}{plan.includedOrders ? (bn ? ` (${num(plan.includedOrders)} অর্ডার ক্রেডিট)` : ` (${num(plan.includedOrders)} order credits)`) : ''} — {money(planMonthly)}{bn ? '/মাস' : '/month'}</dd></>)}
          {moduleRows.map((m)=>(<Fragment key={m.id}><dt>{m.name}</dt><dd>{m.available ? <>× {num(m.quantity)} — {money(m.monthly)}{bn ? '/মাস' : '/month'}</> : bn ? 'এখন কেনা যাচ্ছে না' : 'Not available for purchase right now'}</dd></Fragment>))}
          {extraCredits > 0 && (<><dt>{bn ? 'বাড়তি ক্রেডিট' : 'Extra credit'}</dt><dd>+{num(extraCredits)} — {money(extraMonthly)}{bn ? '/মাস' : '/month'}</dd></>)}
          {hasUnavailableModule && (<><dt>{bn ? 'মডিউল' : 'Modules'}</dt><dd>{bn ? 'নির্বাচিত একটি মডিউল এখন পাওয়া যাচ্ছে না, তাই এই প্যাকেজ এভাবে কেনা যাবে না। মূল্যের পাতা থেকে আবার বেছে নিন।' : 'One selected module is unavailable, so this package cannot be bought as shown. Please choose again from pricing.'}</dd></>)}
          {!hasUnavailableModule && (<><dt>{bn ? 'মোট' : 'Total'}</dt><dd>{money(monthlyTotal)}{bn ? '/মাস' : '/month'}{billingMonths>1 ? (bn ? ` · ${num(billingMonths)} মাসে ${money(periodTotal)} (${num(billingMonths-payMonths)} মাস ফ্রি)` : ` · ${money(periodTotal)} for ${num(billingMonths)} months (${num(billingMonths-payMonths)} month free)`) : ''}</dd>
          {couponQuote && (<><dt>{bn ? 'কুপন' : 'Coupon'} {couponQuote.code}</dt><dd>−{money(couponQuote.couponDiscount)} · {bn ? 'দিতে হবে' : 'payable'} {money(couponQuote.total)}{billingMonths>1 ? (bn ? ` (${num(billingMonths)} মাসের জন্য)` : ` for ${num(billingMonths)} months`) : ''}</dd></>)}
          <dt>{bn ? 'পেমেন্ট' : 'Payment'}</dt><dd>{bn ? 'সাইনআপের পরে ইনভয়েস — ম্যানুয়াল পেমেন্ট বা কুপন; পেমেন্ট হলেই চালু হবে (১০০% কুপনে সঙ্গে সঙ্গে)।' : 'Invoice after signup — manual payment or coupon; activates when paid (100% coupon immediately).'}</dd></>)}
        </>
      ) : (
        <>
          <dt>{bn ? 'ট্রায়াল' : 'Trial'}</dt><dd>{trialTerms}</dd>
          {plan && (<><dt>{bn ? 'নির্বাচিত প্যাকেজ' : 'Selected plan'}</dt><dd>{plan.name}</dd></>)}
          {moduleRows.map((m)=>(<Fragment key={m.id}><dt>{m.name}</dt><dd>× {num(m.quantity)}</dd></Fragment>))}
          {extraCredits > 0 && (<><dt>{bn ? 'বাড়তি ক্রেডিট' : 'Extra credit'}</dt><dd>+{num(extraCredits)} {bn ? 'অর্ডার ক্রেডিট' : 'order credits'}</dd></>)}
        </>
      )}
    </dl>
    {intent === 'purchase' && !hasUnavailableModule && (
      <div className="field" style={{ marginTop: 14, marginBottom: 0 }}>
        <label htmlFor="couponCode">{bn ? 'কুপন কোড (ঐচ্ছিক)' : 'Coupon code (optional)'}</label>
        <div className="row">
          <input id="couponCode" className="input" value={couponCode} onChange={(e)=>{ setCouponCode(e.target.value.toUpperCase()); setCouponQuote(null); setCouponError(''); }} placeholder={bn ? 'কুপন কোড' : 'Coupon code'} autoComplete="off" maxLength={64} aria-invalid={couponError ? true : undefined} aria-describedby={couponError ? 'err-couponCode' : undefined} style={{ borderRadius: 4 }} />
          <button type="button" className="button button--ghost" onClick={applyCoupon} disabled={couponChecking || !couponCode.trim()}>{couponChecking ? (bn ? 'যাচাই হচ্ছে…' : 'Checking…') : bn ? 'প্রয়োগ করুন' : 'Apply'}</button>
        </div>
        {couponError && <p className="error" id="err-couponCode" role="alert">{couponError}</p>}
      </div>
    )}
    </div>
  );

  const slugError = isTakenForCurrentSlug ? takenMessage : errors.slug;
  const normalizedPhone = form.ownerPhone ? normalizeBdPhone(form.ownerPhone) : null;
  // Why Create is disabled, in words — never a dead button with no reason.
  const createBlockers = [
    ...(!form.acceptTerms
      ? [bn ? 'শর্তে সম্মতি দিলে তৈরি করা যাবে' : 'Agree to the terms to create your account']
      : []),
    ...(captchaRequired && !captchaToken
      ? [bn ? 'যাচাই চলছে — শেষ হলেই বোতামটি চালু হবে' : 'Verifying — the button enables when verification finishes']
      : []),
  ];

  return (
    <form className="wizard" onSubmit={submit} noValidate>
      <div className="stepper" aria-label={bn ? 'সাইনআপের ধাপ' : 'Signup progress'}>
        {(
          [
            [1, bn ? 'স্টোর' : 'Store'],
            [2, bn ? 'অ্যাকাউন্ট' : 'Account'],
            [3, bn ? 'যাচাই' : 'Review'],
          ] as const
        ).map(([number, label]) => (
          <span
            className="step-pill"
            data-active={step === number}
            aria-current={step === number ? 'step' : undefined}
            key={number}
          >
            <span aria-hidden>{bn ? num(number) : number}</span>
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
            <label htmlFor="tenantName">{bn ? 'স্টোরের নাম' : 'Store name'}</label>
            <input
              id="tenantName"
              className="input"
              value={form.tenantName}
              onChange={(event) => update('tenantName', event.target.value)}
              placeholder={bn ? 'আপনার স্টোরের নাম' : 'Your store name'}
              autoComplete="organization"
              maxLength={80}
              autoFocus
              aria-invalid={errors.tenantName ? true : undefined}
              aria-describedby={errors.tenantName ? 'err-tenantName' : undefined}
              style={{ borderRadius: 4 }}
            />
            {errors.tenantName && (
              <p className="error" id="err-tenantName" role="alert">
                {errors.tenantName}
              </p>
            )}
          </div>

          <div className="field">
            <label htmlFor="slug">{bn ? 'স্টোর ঠিকানা' : 'Store address'}</label>
            <input
              id="slug"
              className="input"
              value={form.slug}
              onChange={(event) => {
                setSlugTouched(true);
                update('slug', event.target.value.toLowerCase());
              }}
              placeholder="your-store"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={30}
              aria-invalid={slugError ? true : undefined}
              aria-describedby={slugError ? 'err-slug' : 'hint-slug'}
              style={{ borderRadius: 4 }}
            />
            {/* One status line only: the error replaces the helper text
                instead of repeating it underneath. */}
            {slugError ? (
              <p className="error" id="err-slug" role="alert">
                {slugError}
              </p>
            ) : (
              <p className="hint" id="hint-slug">
                {slugLocallyValid ? (
                  <>
                    {normalisedSlug}.{tenantDomain}
                    {isCheckingForCurrentSlug
                      ? bn
                        ? ' · পাওয়া যাচ্ছে কিনা দেখছি…'
                        : ' · Checking availability…'
                      : isAvailableForCurrentSlug
                        ? bn
                          ? ' · পাওয়া যাচ্ছে'
                          : ' · Available'
                        : isCheckFailedForCurrentSlug
                          ? ` · ${checkFailedMessage}`
                          : ''}
                  </>
                ) : bn ? (
                  '৩–৩০টি ছোট হাতের ইংরেজি অক্ষর, সংখ্যা বা হাইফেন। পরে নিজের ডোমেইন যোগ করা যাবে।'
                ) : (
                  '3–30 lowercase letters, numbers or hyphens. You can connect a custom domain later.'
                )}
              </p>
            )}
          </div>
        </>
      )}

      {step === 2 && (
        <>
          <div className="field">
            <label htmlFor="ownerEmail">{bn ? 'মালিকের ইমেইল' : 'Owner email'}</label>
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
              aria-invalid={errors.ownerEmail ? true : undefined}
              aria-describedby={errors.ownerEmail ? 'err-ownerEmail' : undefined}
              style={{ borderRadius: 4 }}
            />
            {errors.ownerEmail && (
              <p className="error" id="err-ownerEmail" role="alert">
                {errors.ownerEmail}
              </p>
            )}
          </div>

          <div className="field">
            <label htmlFor="ownerPhone">{bn ? 'ফোন (ঐচ্ছিক)' : 'Phone (optional)'}</label>
            <input
              id="ownerPhone"
              className="input"
              type="tel"
              value={form.ownerPhone}
              onChange={(event) => update('ownerPhone', event.target.value)}
              placeholder="+880 1700 000000"
              autoComplete="tel"
              maxLength={30}
              aria-invalid={errors.ownerPhone ? true : undefined}
              aria-describedby={
                errors.ownerPhone
                  ? 'err-ownerPhone'
                  : normalizedPhone && normalizedPhone !== form.ownerPhone.trim()
                    ? 'hint-ownerPhone'
                    : undefined
              }
              style={{ borderRadius: 4 }}
            />
            {errors.ownerPhone ? (
              <p className="error" id="err-ownerPhone" role="alert">
                {errors.ownerPhone}
              </p>
            ) : normalizedPhone && normalizedPhone !== form.ownerPhone.trim() ? (
              <p className="hint" id="hint-ownerPhone">{bn ? toBnDigits(normalizedPhone) : normalizedPhone}</p>
            ) : null}
          </div>

          <div className="row">
            <PasswordField
              id="password"
              label={bn ? 'পাসওয়ার্ড' : 'Password'}
              value={form.password}
              onChange={(value) => update('password', value)}
              error={errors.password}
              hint={bn ? 'কমপক্ষে ১২টি অক্ষর।' : 'At least 12 characters.'}
              bn={bn}
            />
            <PasswordField
              id="confirmPassword"
              label={bn ? 'পাসওয়ার্ড আবার দিন' : 'Confirm password'}
              value={form.confirmPassword}
              onChange={(value) => update('confirmPassword', value)}
              error={errors.confirmPassword}
              bn={bn}
            />
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <div className="summary">
            <dl>
              <dt>{bn ? 'স্টোর' : 'Store'}</dt>
              <dd>{form.tenantName}</dd>
              <dt>{bn ? 'স্টোর ঠিকানা' : 'Store address'}</dt>
              <dd>
                {normalisedSlug}.{tenantDomain}
              </dd>
              <dt>{bn ? 'মালিকের ইমেইল' : 'Owner email'}</dt>
              <dd>{form.ownerEmail}</dd>
              {form.ownerPhone && (
                <>
                  <dt>{bn ? 'ফোন' : 'Phone'}</dt>
                  <dd>{normalizedPhone ? (bn ? toBnDigits(normalizedPhone) : normalizedPhone) : form.ownerPhone}</dd>
                </>
              )}
            </dl>
            <p className="hint"><button type="button" className="inline-link" onClick={()=>setStep(1)} style={{ background: 'none', border: 'none', borderRadius: 4, padding: 0, cursor: 'pointer', font: 'inherit' }}>{bn ? 'স্টোর বদলান' : 'Edit store'}</button>{' · '}<button type="button" className="inline-link" onClick={()=>setStep(2)} style={{ background: 'none', border: 'none', borderRadius: 4, padding: 0, cursor: 'pointer', font: 'inherit' }}>{bn ? 'অ্যাকাউন্ট বদলান' : 'Edit account'}</button></p>
          </div>
          <div className="checkbox-row">
            <input
              id="acceptTerms"
              type="checkbox"
              checked={form.acceptTerms}
              onChange={(event) => update('acceptTerms', event.target.checked)}
              aria-invalid={submitAttempted && errors.acceptTerms ? true : undefined}
              aria-describedby={submitAttempted && errors.acceptTerms ? 'err-acceptTerms' : undefined}
            />
            <label htmlFor="acceptTerms">
              {bn ? (
                <>
                  আমি{' '}
                  <a className="inline-link" href="/terms" target="_blank" rel="noreferrer">
                    সেবার শর্ত
                  </a>{' '}
                  ও{' '}
                  <a className="inline-link" href="/privacy" target="_blank" rel="noreferrer">
                    গোপনীয়তা নীতিতে
                  </a>{' '}
                  সম্মত এবং এই ওয়ার্কস্পেসের অ্যাকাউন্ট ইমেইল পেতে রাজি।
                </>
              ) : (
                <>
                  I agree to the{' '}
                  <a className="inline-link" href="/terms" target="_blank" rel="noreferrer">
                    terms of service
                  </a>{' '}
                  and{' '}
                  <a className="inline-link" href="/privacy" target="_blank" rel="noreferrer">
                    privacy policy
                  </a>
                  , and to receive account email for this workspace.
                </>
              )}
            </label>
          </div>
          {submitAttempted && errors.acceptTerms && (
            <p className="error" id="err-acceptTerms" role="alert">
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
          {createBlockers.length > 0 && (
            <p className="hint" id="create-hint" aria-live="polite">
              {createBlockers.join(' · ')}
            </p>
          )}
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
          <button
            className="button"
            type="submit"
            disabled={submitting || createBlockers.length > 0}
            aria-describedby={createBlockers.length > 0 ? 'create-hint' : undefined}
          >
            {submitting ? (bn ? 'তৈরি হচ্ছে…' : 'Creating…') : bn ? 'অ্যাকাউন্ট তৈরি করুন' : 'Create account'}
          </button>
        )}
      </div>
    </form>
  );
}
