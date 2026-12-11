/**
 * Legacy standalone theme toggle — intentionally renders nothing.
 *
 * Theme (System/Dark/Light) lives inside the top-right header user menu
 * (HeaderUserMenu), per the StackMate/Neon pattern. This export is kept
 * only because many screens still import it; rendering a second toggle
 * here would duplicate that control.
 */
export function ThemeSwitch() {
  return null
}
