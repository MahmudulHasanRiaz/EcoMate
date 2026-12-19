'use client';

import { useState } from 'react';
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
 */
export function SignInForm({ tenantDomain, locale = 'en' }: { tenantDomain?: string; locale?: 'en' | 'bn' }) {
  const bn = locale === 'bn';
  const [slug, setSlug] = useState('');
  const [error, setError] = useState('');
  const domainSuffix =
    (tenantDomain ?? '').trim() ||
    process.env.NEXT_PUBLIC_PRIMARY_DOMAIN ||
    'faah.net';

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const clean = slug.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    // Custom-domain owners: a full hostname goes straight to that
    // domain's admin sign-in (no faah.net dependency).
    if (clean.includes('.')) {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(clean)) {
        setError(bn ? 'ঠিকমতো store address বা domain দিন।' : 'Enter a valid store address or domain.');
        return;
      }
      window.location.href = `https://${clean}/admin/sign-in`;
      return;
    }
    if (!SLUG_PATTERN.test(clean)) {
      setError(
        bn
          ? 'Store address দিন: ৩–৩০টি ছোট হাতের অক্ষর, সংখ্যা বা hyphen — অথবা পুরো custom domain।'
          : 'Enter your store address: 3–30 lowercase letters, numbers or hyphens — or your full custom domain.',
      );
      return;
    }
    const url = tenantAdminSignInUrl(clean, process.env, tenantDomain);
    if (!url) {
      setError(bn ? 'Store address ঠিক মনে হচ্ছে না। যাচাই করে আবার চেষ্টা করুন।' : 'That store address does not look right. Check it and try again.');
      return;
    }
    window.location.href = url;
  };

  return (
    <form className="wizard signin-form" onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="signin-slug">{bn ? 'Store address বা custom domain' : 'Store address or custom domain'}</label>
        <div className="slug-input">
          <input
            id="signin-slug"
            className="input"
            value={slug}
            onChange={(event) => {
              setSlug(event.target.value);
              setError('');
            }}
            placeholder={bn ? 'your-store বা shop.example.com' : 'your-store or shop.example.com'}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <span className="slug-suffix" aria-hidden>
            .{domainSuffix}
          </span>
        </div>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <button className="button button--wide" type="submit">
        {bn ? 'সাইন ইনে যান' : 'Continue to sign in'}
      </button>
      <p className="fine-print">
{bn
          ? 'আপনাকে আপনার store-এর নিজের sign-in page-এ নেওয়া হবে। আপনার password আমরা এখানে দেখি না।'
          : <>You will be taken to your store&apos;s own sign-in page. We never see your password here.</>}
      </p>
    </form>
  );
}
