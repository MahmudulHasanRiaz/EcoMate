/**
 * Template gallery pure logic (T3/S6): search/filter for a
 * 200–300 template future, current-first ordering, and the
 * preview-before-apply gate. The server enforces the same gate
 * with a signed candidate-preview token; this mirror only keeps
 * the UI honest (Apply absent/disabled until previewed).
 */

export type UpdatePolicy = 'none' | 'auto-patch' | 'notice-minor' | 'manual-major'

export interface GalleryTemplate {
  /** Library separation: website gallery shows website only. */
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

export interface GalleryState {
  enabled: boolean
  templates?: GalleryTemplate[]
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

/** Current template first, then updates, then the rest by name. */
export function sortGallery(templates: GalleryTemplate[]): GalleryTemplate[] {
  const rank = { current: 0, update: 1, switch: 2 } as const
  return [...templates].sort(
    (x, y) =>
      rank[x.relation] - rank[y.relation] ||
      x.name.en.localeCompare(y.name.en) ||
      y.version.localeCompare(x.version, undefined, { numeric: true }),
  )
}

/** Website library only: a landing template (kind "landing",
 *  or the known landing-only Gur preset from a stale payload)
 *  never shows in the website gallery. */
export function websiteTemplatesOnly(
  templates: GalleryTemplate[],
): GalleryTemplate[] {
  return templates.filter(
    (t) => t.kind !== 'landing' && t.templateId !== 'gur',
  )
}

export function filterGallery(
  templates: GalleryTemplate[],
  query: string,
  niche: string,
): GalleryTemplate[] {
  const q = query.trim().toLowerCase()
  return sortGallery(websiteTemplatesOnly(templates)).filter((t) => {
    if (niche && t.niche !== niche) return false
    if (!q) return true
    return [t.templateId, t.name.en, t.name.bn, t.niche]
      .some((field) => field.toLowerCase().includes(q))
  })
}

export function galleryNiches(templates: GalleryTemplate[]): string[] {
  return [...new Set(websiteTemplatesOnly(templates).map((t) => t.niche))].sort()
}

/**
 * Apply is allowed only for the exact template + version whose
 * preview finished loading, and minor/major/switch additionally
 * need the explicit confirm step. Patch applies straight from
 * preview. Applying always lands in the draft, never live.
 */
export function canApplyTemplate(args: {
  template: GalleryTemplate
  previewedKey: string | null
  confirmed: boolean
  busy: boolean
}): boolean {
  const { template, previewedKey, confirmed, busy } = args
  if (busy || template.relation === 'current') return false
  if (previewedKey !== `${template.templateId}@${template.version}`) return false
  if (template.needsConfirm && !confirmed) return false
  return true
}
