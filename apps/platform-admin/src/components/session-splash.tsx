import { AuthBrandHeader } from './auth-brand-header';
import { AuthLayout } from './auth-layout';

/**
 * Branded boot splash while the session check resolves (auth mode +
 * BA session + /auth/me). Same card/brand as the login page so the
 * first paint is already the final branded state — a signed-in
 * operator reloading the console sees this, never the login form
 * (Boss, 2026-12-10). Theme-aware via the auth-widget tokens.
 */
export function SessionSplash() {
  return (
    <AuthLayout>
      <div className="card auth-card">
        <AuthBrandHeader />
        <div
          role="status"
          aria-label="Loading"
          style={{
            display: 'flex',
            justifyContent: 'center',
            padding: '12px 0 20px',
          }}
        >
          <span
            aria-hidden
            style={{
              width: 28,
              height: 28,
              borderRadius: '50%',
              border: '3px solid color-mix(in srgb, var(--auth-brand) 25%, transparent)',
              borderTopColor: 'var(--auth-brand)',
              animation: 'session-splash-spin 0.8s linear infinite',
            }}
          />
          <style>{`@keyframes session-splash-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { [role="status"] span { animation: none !important; } }`}</style>
        </div>
      </div>
    </AuthLayout>
  );
}
