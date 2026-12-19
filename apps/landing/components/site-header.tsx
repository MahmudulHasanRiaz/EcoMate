import Link from 'next/link';
import { BrandLogo } from './brand-logo';

/**
 * Shared site header for the auth + legal pages: brand logo + Sign in
 * (returning owners) + the primary action. On the signup page the primary
 * action is "Back to home" instead of "Start a trial". Styled on the v3
 * floating nav pill (mk-nav) so the auth pages match the landing.
 */
export function SiteHeader({ action = 'signup', locale = 'en' }: { action?: 'signup' | 'home'; locale?: 'en' | 'bn' }) {
  const bn = locale === 'bn';
  return (
    <header className="mk-nav mk-nav-auth">
      <div className="mk-nav-bar">
        <BrandLogo />
        <nav className="mk-nav-right" aria-label="Primary">
          <Link className="mk-signin" href="/sign-in">
            {bn ? 'সাইন ইন' : 'Sign in'}
          </Link>
          {action === 'signup' ? (
            <Link className="mk-btn mk-btn-primary mk-btn-sm" href="/signup">
              {bn ? 'ফ্রি trial শুরু করুন' : 'Start a trial'}
            </Link>
          ) : (
            <Link className="mk-btn mk-btn-sm" href="/">
              {bn ? 'হোমে ফিরুন' : 'Back to home'}
            </Link>
          )}
        </nav>
      </div>
    </header>
  );
}
