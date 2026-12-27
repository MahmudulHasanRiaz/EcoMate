import type { Metadata } from 'next';
import Link from 'next/link';
import { SignInForm } from '@/components/sign-in-form';
import { SiteHeader } from '@/components/site-header';
import { fetchBranding } from '@/lib/branding';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { resolveLocale } from '@/components/public-site/PublicSite';
import { EcoMateMark } from '@/components/brand-mark';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return locale === 'bn'
    ? { title: 'সাইন ইন — EcoMate', description: 'আপনার স্টোর ঠিকানা বা কাস্টম ডোমেইন দিয়ে ওয়ার্কস্পেস অ্যাডমিন খুলুন।' }
    : { title: 'Sign in — EcoMate', description: 'Returning store owner? Enter your store address or custom domain to open your workspace admin.' };
}

export default async function SignInPage() {
  const [{ tenantDomain }, { platformName, logoUrl }, locale] = await Promise.all([
    fetchLandingSettings(),
    fetchBranding(),
    resolveLocale(),
  ]);
  const bn = locale === 'bn';
  return (
    <>
      <SiteHeader locale={locale} />
      <main className="auth-page">
        <div className="auth-head">
          {/* Same platform brand block as signup, for chrome parity. */}
          <div className="auth-brand">
            {logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                className="auth-brand-img"
                src={logoUrl}
                alt=""
                width={40}
                height={40}
              />
            ) : (
              <span className="auth-brand-mark" aria-hidden>
                <EcoMateMark />
              </span>
            )}
            <span className="auth-brand-name">{platformName}</span>
          </div>
          <p className="eyebrow">{bn ? 'ফিরে আসা মালিক' : 'Returning owner'}</p>
          <h1>{bn ? 'আপনার স্টোরে সাইন ইন করুন' : 'Sign in to your store'}</h1>
          <p>
            {bn
              ? 'সাইনআপের সময় বেছে নেওয়া স্টোর ঠিকানা — অথবা আপনার কাস্টম ডোমেইন — দিন, আমরা ওয়ার্কস্পেস সাইন-ইনে নিয়ে যাব।'
              : 'Enter the store address you chose at signup — or your custom domain — and we will take you to your workspace sign-in.'}
          </p>
        </div>
        <SignInForm tenantDomain={tenantDomain} locale={locale} />
        <p className="center-note">
          {bn ? (
            <>
              নতুন এখানে?{' '}
              <Link className="inline-link" href="/signup">
                ফ্রি ট্রায়াল শুরু করুন
              </Link>
            </>
          ) : (
            <>
              New here?{' '}
              <Link className="inline-link" href="/signup">
                Start a trial
              </Link>{' '}
              instead.
            </>
          )}
        </p>
        <nav className="center-note" aria-label={bn ? 'পাতার লিংক' : 'Page links'}>
          <Link className="inline-link" href="/">{bn ? 'হোম' : 'Home'}</Link>
          {' · '}
          <Link className="inline-link" href="/pricing">{bn ? 'মূল্য' : 'Pricing'}</Link>
          {' · '}
          <Link className="inline-link" href="/terms">{bn ? 'শর্ত' : 'Terms'}</Link>
          {' · '}
          <Link className="inline-link" href="/privacy">{bn ? 'গোপনীয়তা' : 'Privacy'}</Link>
        </nav>
      </main>
    </>
  );
}
