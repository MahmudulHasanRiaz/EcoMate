import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ShieldCheck, X } from 'lucide-react';
import { useAuth } from '../auth';
import { useLanguage } from '../lib/i18n';
import { shouldShowMfaSetupBanner } from '../lib/mfa';

const DISMISS_KEY = 'ecomate.platform.mfa-banner-dismissed';

/**
 * Dismissible MFA setup prompt inside the console. Never an overlay,
 * never a lockout: one slim banner above the page, gone for the rest
 * of the browser session once dismissed (per operator). Required
 * policy is enforced at sign-in by the auth bridge — this surface is
 * for the optional/skipped prompt the API still reports.
 */
export function MfaSetupBanner() {
  const { session } = useAuth();
  const { t } = useLanguage();
  const user = session?.user;
  const [dismissedFor, setDismissedFor] = useState<string | null>(() => {
    try {
      return window.sessionStorage.getItem(DISMISS_KEY);
    } catch {
      return null;
    }
  });

  if (!user || !shouldShowMfaSetupBanner(user)) return null;
  if (dismissedFor === user.id) return null;

  const dismiss = () => {
    setDismissedFor(user.id);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, user.id);
    } catch {
      // Session-only dismissal still holds via state.
    }
  };

  return (
    <div className="mfa-banner" role="status">
      <ShieldCheck size={16} strokeWidth={2} aria-hidden="true" />
      <span className="mfa-banner-text">{t('Two-factor auth is off')}</span>
      <Link
        to="/account"
        hash="two-factor"
        className="button button--sm button--accent"
      >
        {t('Set up two-factor')}
      </Link>
      <button
        type="button"
        className="mfa-banner-dismiss"
        aria-label={t('Dismiss')}
        data-tooltip={t('Dismiss')}
        onClick={dismiss}
      >
        <X size={14} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}
