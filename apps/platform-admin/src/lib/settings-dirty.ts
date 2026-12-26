/**
 * Unsaved-changes guard decisions for the settings shell (cycle-10:
 * editing then navigating silently lost the edit). Pure so the rules
 * are testable without a DOM.
 */

/** Warn only when dirty and the target is a different in-console path. */
export function shouldWarnOnNavigate(input: {
  dirty: boolean;
  currentPath: string;
  targetHref: string | null | undefined;
  origin: string;
}): boolean {
  if (!input.dirty || !input.targetHref) return false;
  let url: URL;
  try {
    url = new URL(input.targetHref, input.origin);
  } catch {
    return false;
  }
  if (url.origin !== input.origin) return false;
  // Same page (hash/query-only change) keeps the form mounted.
  if (url.pathname === input.currentPath) return false;
  return true;
}

/** Humanise a settings add-on slug for display: `admin-courier` →
 *  `Admin Courier`. The slug itself never renders. */
export function humaniseSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Trial add-on filter: matches name or humanised slug, any case. */
export function addOnMatchesFilter(
  addOn: { name: string; slug: string },
  filter: string,
): boolean {
  const q = filter.trim().toLowerCase();
  if (!q) return true;
  return (
    addOn.name.toLowerCase().includes(q) ||
    humaniseSlug(addOn.slug).toLowerCase().includes(q) ||
    addOn.slug.toLowerCase().includes(q)
  );
}
