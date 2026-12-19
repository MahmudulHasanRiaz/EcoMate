import { useEffect, useState, type ReactNode } from 'react';
import { EcoMateLoader } from './ecomate-loader';
import {
  socialProviderLabel,
  socialStartUrl,
  type SocialProviderId,
} from '../lib/social';

/**
 * Social sign-in (console login): named buttons, rendered ONLY for the
 * providers actually configured on the platform
 * (`GET /public/oauth-providers` — the console-configured OAuth rows;
 * an unconfigured provider never renders). The provider marks are the
 * same SVGs as the tenant admin login.
 *
 * Layout follows the configured count (same rule as the tenant admin):
 * - 3 configured → 3 buttons side by side, icon + provider name.
 * - 2 configured → 2 buttons side by side, icon + provider name.
 * - 1 configured → ONE big full-width button, "Login with Google".
 * - 0 configured (or no central host) → nothing at all, not even the
 *   divider — the caller renders this only with providers, so the
 *   zero case never flashes.
 *
 * Central redirect: a click navigates top-level to the central start
 * page (`socialStartUrl` — the public central auth host), which starts
 * the provider flow; the provider returns to the CENTRAL callback and
 * the central host hands the session back to this console via the
 * one-time handoff. The pending spinner is only the click feedback
 * before the navigation lands.
 */

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="auth-social-mark" aria-hidden>
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" className="auth-social-mark" aria-hidden>
      <path
        fill="currentColor"
        d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
      />
    </svg>
  );
}

function FacebookMark() {
  return (
    <svg viewBox="0 0 24 24" className="auth-social-mark" aria-hidden>
      <path
        fill="#1877F2"
        d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"
      />
    </svg>
  );
}

const PROVIDER_MARKS: Record<SocialProviderId, () => ReactNode> = {
  google: () => <GoogleMark />,
  github: () => <GitHubMark />,
  facebook: () => <FacebookMark />,
};

export function SocialSignIn({
  providers,
  centralAuthHost,
}: {
  providers: SocialProviderId[];
  centralAuthHost: string;
}) {
  const [pendingProvider, setPendingProvider] =
    useState<SocialProviderId | null>(null);
  // Back-button (bfcache) return must not leave buttons stuck disabled.
  useEffect(() => {
    const reset = () => setPendingProvider(null);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);

  // Zero configured providers (or no central host): no row, no "or"
  // divider, nothing — an unconfigured provider must never flash.
  if (providers.length === 0 || !centralAuthHost) {
    return null;
  }

  const single = providers.length === 1;

  function handleSocial(provider: SocialProviderId) {
    setPendingProvider(provider);
    window.location.href = socialStartUrl(provider, centralAuthHost);
  }

  return (
    <div className="auth-social">
      <div
        className={`auth-social-row auth-social-row--${providers.length}`}
        role="group"
        aria-label="Continue with social account"
      >
        {providers.map((id, index) => {
          const Mark = PROVIDER_MARKS[id];
          const pending = pendingProvider === id;
          // One provider: full-width "Login with Google". Two or three:
          // compact icon + provider name side by side.
          const label = single
            ? `Login with ${socialProviderLabel(id)}`
            : socialProviderLabel(id);
          return (
            <button
              key={id}
              type="button"
              className={`button auth-btn button--ghost auth-social-btn oauth-btn${pending ? ' oauth-btn--pending' : ''}`}
              style={{ animationDelay: `${index * 60}ms` }}
              disabled={pendingProvider !== null}
              aria-busy={pending}
              aria-label={single ? label : `Continue with ${socialProviderLabel(id)}`}
              title={single ? label : `Continue with ${socialProviderLabel(id)}`}
              onClick={() => handleSocial(id)}
            >
              <span className="oauth-mark"><Mark /></span>
              {pending && <EcoMateLoader size="sm" />}
              <span className="auth-social-label">{pending ? (single ? `Redirecting to ${socialProviderLabel(id)}…` : 'Redirecting…') : label}</span>
              {pending && <span className="oauth-progress" aria-hidden />}
            </button>
          );
        })}
      </div>
      {pendingProvider && (
        <p role="status" aria-live="polite" className="auth-social-status oauth-status">
          Redirecting to {socialProviderLabel(pendingProvider)} — please wait<span className="oauth-dots" aria-hidden><span>.</span><span>.</span><span>.</span></span>
        </p>
      )}
      <div className="auth-social-divider" aria-hidden>
        <span>or</span>
      </div>
    </div>
  );
}
