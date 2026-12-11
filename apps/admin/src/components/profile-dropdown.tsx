/**
 * Legacy header account menu — intentionally renders nothing.
 *
 * The single account entry point is the top-right header user widget
 * (HeaderUserMenu, rendered by <Header> on every screen). This export is
 * kept only because many screens still import it; rendering a second
 * account menu here would duplicate that entry point.
 */
export function ProfileDropdown() {
  return null
}
