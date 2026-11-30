import { ShieldCheck } from 'lucide-react';

/**
 * The auth card footer (tenant admin login, round 2 — shared so all
 * auth cards stay identical), console version.
 *
 * The "Secured by EcoMate" strip is a DISTINCT muted strip — tinted
 * background, smaller medium copy, small shield icon — flush to the
 * card's bottom edge (the card's bottom padding is 0 and this strip's
 * negative horizontal margin cancels the card's side padding; see
 * ./auth-widget.css).
 *
 * There is NO sign-up row on the console: operators are invited
 * (see /accept-invite), there is no public operator sign-up — so the
 * tenant admin's "Don't have an account? Sign up" row is deliberately
 * absent here.
 */
export function AuthCardFooter() {
  return (
    <div className="auth-card-footer">
      <ShieldCheck className="auth-card-footer-icon" aria-hidden="true" />
      <p>Secured by EcoMate</p>
    </div>
  );
}
