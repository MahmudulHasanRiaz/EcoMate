/**
 * Website theme library pure logic (T3/S6): search/filter
 * for a 200–300 theme future, current-first ordering, and the
 * preview-before-apply gate. The server enforces the same gate
 * with a signed candidate-preview token; this mirror only keeps
 * the UI honest (Apply absent/disabled until previewed).
 */

/** Naming contract: website = theme, landing = template.
 *  The website library button/dialog never says "template"
 *  (templateId stays the backend contract field name). */
export const CHOOSE_WEBSITE_THEME_LABEL = {
  en: 'Choose theme', bn: 'থিম বেছে নিন',
} as const

export type UpdatePolicy = 'none' | 'auto-patch' | 'notice-minor' | 'manual-major'

export interface LibraryTheme {
  /** Library separation: website theme library shows themes only. */
  kind?: 'website' | 'landing'
  templateId: string
  version: string
  name: { en: string; bn: string }
  niche: string
  palette: { primary: string; accent: string; text: string; bg: string }
  radiusPx: number
  density: string
  fontFamily: string
  previewRequired: true
  checkoutVariant: null
  relation: 'current' | 'update' | 'switch'
  updatePolicy: UpdatePolicy
  needsConfirm: boolean
}

export interface ThemeLibraryState {
  enabled: boolean
  templates?: LibraryTheme[]
  published?: { templateId: string; templateVersion: string; revision: number } | null
  draft?: { templateId: string; templateVersion: string; revision: number } | null
}

/** Patch auto (no notice), minor notice, major never auto. */
export function updatePolicy(pinned: string, available: string): UpdatePolicy {
  const parse = (v: string) => {
    const parts = v.split('.').map((n) => (/^\d+$/.test(n) ? Number(n) : NaN))
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
  }
  const a = parse(pinned)
  const b = parse(available)
  if (!a || !b) return pinned === available ? 'none' : 'manual-major'
  if (b[0] !== a[0]) return b[0] > a[0] ? 'manual-major' : 'none'
  if (b[1] !== a[1]) return b[1] > a[1] ? 'notice-minor' : 'none'
  return b[2] > a[2] ? 'auto-patch' : 'none'
}

/** Current theme first, then updates, then the rest by name. */
export function sortThemeLibrary(themes: LibraryTheme[]): LibraryTheme[] {
  const rank = { current: 0, update: 1, switch: 2 } as const
  return [...themes].sort(
    (x, y) =>
      rank[x.relation] - rank[y.relation] ||
      x.name.en.localeCompare(y.name.en) ||
      y.version.localeCompare(x.version, undefined, { numeric: true }),
  )
}

/** Website theme library only: a landing template (kind "landing",
 *  or the known landing-only Gur preset from a stale payload)
 *  never shows in the website theme library. */
export function websiteThemesOnly(
  themes: LibraryTheme[],
): LibraryTheme[] {
  return themes.filter(
    (t) => t.kind !== 'landing' && t.templateId !== 'gur',
  )
}

export function filterThemeLibrary(
  themes: LibraryTheme[],
  query: string,
  niche: string,
): LibraryTheme[] {
  const q = query.trim().toLowerCase()
  return sortThemeLibrary(websiteThemesOnly(themes)).filter((t) => {
    if (niche && t.niche !== niche) return false
    if (!q) return true
    return [t.templateId, t.name.en, t.name.bn, t.niche]
      .some((field) => field.toLowerCase().includes(q))
  })
}

export function themeLibraryNiches(themes: LibraryTheme[]): string[] {
  return [...new Set(websiteThemesOnly(themes).map((t) => t.niche))].sort()
}

/**
 * Apply is allowed only for the exact theme + version whose
 * preview finished loading, and minor/major/switch additionally
 * need the explicit confirm step. Patch applies straight from
 * preview. Applying always lands in the draft, never live.
 */
export function canApplyTheme(args: {
  theme: LibraryTheme
  previewedKey: string | null
  confirmed: boolean
  busy: boolean
}): boolean {
  const { theme, previewedKey, confirmed, busy } = args
  if (busy || theme.relation === 'current') return false
  if (previewedKey !== `${theme.templateId}@${theme.version}`) return false
  if (theme.needsConfirm && !confirmed) return false
  return true
}
