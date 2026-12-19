import type { Metadata } from 'next';
import { SignInForm } from '@/components/sign-in-form';
import { SiteHeader } from '@/components/site-header';
import { fetchLandingSettings } from '@/lib/landing-settings';
import { resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return locale === 'bn'
    ? { title: 'সাইন ইন — EcoMate', description: 'আপনার store address বা custom domain দিয়ে workspace admin খুলুন।' }
    : { title: 'Sign in — EcoMate', description: 'Returning store owner? Enter your store address or custom domain to open your workspace admin.' };
}

export default async function SignInPage() {
  const [{ tenantDomain }, locale] = await Promise.all([
    fetchLandingSettings(),
    resolveLocale(),
  ]);
  const bn = locale === 'bn';
  return (
    <>
      <SiteHeader locale={locale} />
      <main className="auth-page">
        <div className="auth-head">
          <p className="eyebrow">{bn ? 'ফিরে আসা মালিক' : 'Returning owner'}</p>
          <h1>{bn ? 'আপনার store-এ সাইন ইন করুন' : 'Sign in to your store'}</h1>
          <p>
            {bn
              ? 'Signup-এর সময় বেছে নেওয়া store address — অথবা আপনার custom domain — দিন, আমরা workspace sign-in-এ নিয়ে যাব।'
              : 'Enter the store address you chose at signup — or your custom domain — and we will take you to your workspace sign-in.'}
          </p>
        </div>
        <SignInForm tenantDomain={tenantDomain} locale={locale} />
        <p className="center-note">
          {bn ? <>নতুন এখানে? <a href="/signup">ফ্রি trial শুরু করুন</a></> : <>New here? <a href="/signup">Start a trial</a> instead.</>}
        </p>
      </main>
    </>
  );
}
