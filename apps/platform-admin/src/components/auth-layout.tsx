import type { CSSProperties, ReactNode } from 'react';
import './auth-widget.css';

/**
 * Console brand — EcoMate OFFICIAL, fixed (never tenant-driven: the
 * console is the platform itself, and every operator signs in to the
 * same brand). Primary #1446CB, dark companion #0F3497 (the derived
 * dark shade already accepted for the packing app).
 */
export const CONSOLE_BRAND = {
  primary: '#1446CB',
  primaryDark: '#0F3497',
} as const;

/**
 * Shared shell for the console login page. Clerk-style compact
 * widget (same design as the tenant admin login): one centered 400px
 * card that floats on the page — the brand header lives INSIDE the
 * card (AuthBrandHeader, first child of the card), and NOTHING sits
 * above the card on the page.
 *
 * The page footer sits at the very bottom of the PAGE, below the
 * card — "© <year> EcoMate". It is plain text, not links: the console
 * has no /terms or /privacy routes (unlike the tenant admin), and a
 * footer link to a dead route would be worse than no link.
 *
 * Brand colours are applied as scoped CSS vars (`--auth-brand*`) on
 * this wrapper only: the auth widget reads them, the global `--em-*`
 * tokens are never touched, so the logged-in console keeps its fixed
 * brand.
 */
export function AuthLayout({ children }: { children: ReactNode }) {
  const brandVars = {
    '--auth-brand': CONSOLE_BRAND.primary,
    '--auth-brand-dark': CONSOLE_BRAND.primaryDark,
  } as CSSProperties;

  return (
    <div className="auth-widget" style={brandVars}>
      <div className="auth-widget-center">
        <div className="auth-widget-card-wrap">{children}</div>
      </div>
      <footer className="auth-page-footer">
        © {new Date().getFullYear()} EcoMate
      </footer>
    </div>
  );
}
