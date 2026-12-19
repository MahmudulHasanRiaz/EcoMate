import type { Metadata } from 'next';
import { Suspense } from 'react';
import { SiteHeader } from '@/components/site-header';
import { VerifyEmailClient } from '@/components/verify-email';
import { resolveLocale } from '@/components/public-site/PublicSite';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveLocale();
  return locale === 'bn'
    ? { title: 'Email যাচাই করুন — EcoMate', description: 'আপনার EcoMate trial-এর email address নিশ্চিত করুন।' }
    : { title: 'Verify your email — EcoMate', description: 'Confirm the email address for your EcoMate trial.' };
}

export default async function VerifyEmailPage() {
  const locale = await resolveLocale();
  const bn = locale === 'bn';
  return (
    <>
      <SiteHeader locale={locale} />
      <main className="auth-page">
        <div className="auth-head">
          <p className="eyebrow">{bn ? 'শেষ যাচাই' : 'One last check'}</p>
          <h1>{bn ? 'আপনার email যাচাই করুন' : 'Verify your email'}</h1>
          <p>{bn ? 'নিশ্চিত করলে store address আসল inbox-এর সাথে যুক্ত থাকে।' : 'Confirmation keeps your store address tied to a real inbox.'}</p>
        </div>
        <Suspense
          fallback={
            <div className="wizard">
              <p className="center-note">{bn ? 'যাচাই লোড হচ্ছে…' : 'Loading verification…'}</p>
            </div>
          }
        >
          <VerifyEmailClient />
        </Suspense>
      </main>
    </>
  );
}
