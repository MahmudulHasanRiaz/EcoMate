'use client';

import { useRef, useState } from 'react';
import { tenantAdminSignInUrl } from '@/lib/branding';
import { SLUG_PATTERN } from '@/lib/signup-validation';

/**
 * Returning-owner sign-in: the tenant admin lives at
 * https://<slug>.<primary-domain>/admin/sign-in, and the landing does not
 * know the visitor's slug — so ask for it and redirect. The slug is
 * validated client-side (server validates again by resolving the host);
 * nothing is submitted to the landing itself.
 *
 * `tenantDomain` is the runtime platform value from the server page;
 * without it the build-time NEXT_PUBLIC_PRIMARY_DOMAIN fallback applies.
 * The visible suffix shows only a configured domain — when none is
 * known it is hidden rather than inventing one (absent = hidden); the
 * redirect itself keeps its existing fallback in tenantAdminSignInUrl.
 * The placeholder carries no environment/infra names.
 */
export function SignInForm({ tenantDomain, locale = 'en' }: { tenantDomain?: string; locale?: 'en' | 'bn' }) {
  const bn = locale === 'bn';
  const [slug, setSlug] = useState('');
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const domainSuffix =
    (tenantDomain ?? '').trim() ||
    (process.env.NEXT_PUBLIC_PRIMARY_DOMAIN ?? '').trim();

  const fail = (message: string) => {
    setError(message);
    inputRef.current?.focus();
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const clean = slug.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    // Custom-domain owners: a full hostname goes straight to that
    // domain's admin sign-in (no platform-domain dependency).
    if (clean.includes('.')) {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(clean)) {
        fail(bn ? 'সঠিক স্টোর ঠিকানা বা ডোমেইন দিন।' : 'Enter a valid store address or domain.');
        return;
      }
      window.location.href = `https://${clean}/admin/sign-in`;
      return;
    }
    if (!SLUG_PATTERN.test(clean)) {
      fail(
        bn
          ? 'স্টোর ঠিকানা দিন: ৩–৩০টি ছোট হাতের ইংরেজি অক্ষর, সংখ্যা বা হাইফেন — অথবা পুরো কাস্টম ডোমেইন।'
          : 'Enter your store address: 3–30 lowercase letters, numbers or hyphens — or your full custom domain.',
      );
      return;
    }
    const url = tenantAdminSignInUrl(clean, process.env, tenantDomain);
    if (!url) {
      fail(bn ? 'স্টোর ঠিকানাটি ঠিক মনে হচ্ছে না। যাচাই করে আবার চেষ্টা করুন।' : 'That store address does not look right. Check it and try again.');
      return;
    }
    window.location.href = url;
  };

  return (
    <form className="wizard signin-form" onSubmit={submit} noValidate>
      <div className="field" style={{ marginBottom: 0 }}>
        <label htmlFor="signin-slug">{bn ? 'স্টোর ঠিকানা বা কাস্টম ডোমেইন' : 'Store address or custom domain'}</label>
        <div className="slug-input">
          <input
            id="signin-slug"
            ref={inputRef}
            className="input"
            value={slug}
            onChange={(event) => {
              setSlug(event.target.value);
              setError('');
            }}
            placeholder={bn ? 'your-store অথবা shop.example.com' : 'your-store or shop.example.com'}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'err-signin-slug' : undefined}
            style={domainSuffix ? undefined : { borderRadius: 4 }}
          />
          {domainSuffix ? (
            <span className="slug-suffix" aria-hidden>
              .{domainSuffix}
            </span>
          ) : null}
        </div>
        {error ? (
          <p className="error" id="err-signin-slug" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <button className="button button--wide" type="submit">
        {bn ? 'সাইন ইনে যান' : 'Continue to sign in'}
      </button>
      <p className="fine-print" style={{ margin: 0 }}>
        {bn
          ? 'আপনাকে আপনার স্টোরের নিজের সাইন-ইন পাতায় নেওয়া হবে। আপনার পাসওয়ার্ড আমরা এখানে দেখি না।'
          : <>You will be taken to your store&apos;s own sign-in page. We never see your password here.</>}
      </p>
    </form>
  );
}
