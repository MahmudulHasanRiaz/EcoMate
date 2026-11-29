/**
 * Navigation seam for code that must redirect the page outside React
 * (social sign-in start).
 *
 * `window.location.assign` is non-configurable on the Location object
 * in Chromium, so tests cannot spy on it directly — they spy on this
 * plain object's methods instead. Same seam as the admin app's
 * `src/lib/session-redirect.ts`.
 */
export const sessionRedirect = {
  assign: (url: string) => window.location.assign(url),
  reload: () => window.location.reload(),
}
