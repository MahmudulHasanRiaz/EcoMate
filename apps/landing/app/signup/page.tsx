import type { Metadata } from 'next';
import Link from 'next/link';
import { SignupWizard } from '@/components/signup-wizard';
import { SiteHeader } from '@/components/site-header';
import { fetchBranding } from '@/lib/branding';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { resolveLocale } from '@/components/public-site/PublicSite';
import { EcoMateMark } from '@/components/brand-mark';
import {
  fetchPublicAddOns,
  fetchPublicPlans,
  trialCtaCopy,
  trialDaysForPlans,
} from '@/lib/plans';

export async function generateMetadata(): Promise<Metadata> {
  const [plans, locale] = await Promise.all([fetchPublicPlans(), resolveLocale()]);
  const trialDays = trialDaysForPlans(
    plans,
    process.env.NEXT_PUBLIC_TRIAL_DAYS,
  );
  if (locale === 'bn') {
    const days = trialDays
      ? `${trialDays.toLocaleString('bn-BD')} দিনের `
      : '';
    return {
      title: 'আপনার স্টোর শুরু করুন — EcoMate',
      description: `স্টোর ঠিকানা রিজার্ভ করুন আর ইমেইল যাচাই করে ${days}ফ্রি ট্রায়াল শুরু করুন।`,
    };
  }
  return {
    title: 'Start your store — EcoMate',
    description: `Reserve your store address and verify your email to ${trialCtaCopy(trialDays).toLowerCase()}.`,
  };
}

export default async function SignupPage({ searchParams }: { searchParams: Promise<Record<string,string|string[]|undefined>> }) {
  const query = await searchParams;
  // Server-side: the wizard needs the tenant base domain for the host
  // preview ({slug}.{tenantDomain}). Fail-soft defaults come from
  // fetchLandingSettings when the API is unreachable.
  const [{ tenantDomain }, { platformName, logoUrl }, plans, addOns, locale] = await Promise.all([
    fetchLandingSettings(),
    fetchBranding(),
    fetchPublicPlans(),
    fetchPublicAddOns(),
    resolveLocale(),
  ]);
  const bn = locale === 'bn';
  return (
    <>
      <SiteHeader action="home" locale={locale} />

      <main className="auth-page">
        <div className="auth-head">
          {/* Platform brand, same language as the tenant auth pages:
              logo image when one is configured, else the lettermark. */}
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
          <p className="eyebrow">{query.intent === 'purchase' ? (bn ? 'আপনার প্যাকেজ কিনুন' : 'Buy your package') : (bn ? 'ফ্রি ট্রায়াল শুরু করুন' : 'Start a trial')}</p>
          <h1>{bn ? 'আপনার স্টোর রিজার্ভ করুন' : 'Reserve your store'}</h1>
          <p>
{bn
              ? 'তিনটি ছোট ধাপ। কিছু তৈরি করার আগে ইমেইল যাচাই করি, যাতে অন্যের ঠিকানা কেউ দাবি করতে না পারে।'
              : 'Three short steps. We verify your email before creating anything, so nobody can claim an address that is not theirs.'}
          </p>
        </div>
        <SignupWizard locale={locale} tenantDomain={tenantDomain} plans={plans} addOns={addOns} query={Object.fromEntries(Object.entries(query).map(([k,v])=>[k,Array.isArray(v)?v[0]??'':v??'']))} />
        <p className="center-note">
          {bn ? 'ইতিমধ্যে শুরু করেছেন? ইনবক্স থেকে যাচাইয়ের লিংক খুলুন।' : 'Already started? Open the verification link from your inbox.'}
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
