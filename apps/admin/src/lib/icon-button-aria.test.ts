import { describe, expect, it } from 'vitest'

/**
 * Grep gate (§1-43 P0): every icon-only Button carries an accessible
 * name (aria-label or title — Button mirrors one to the other for the
 * hover tooltip). Exceptions are buttons whose name comes from their
 * children: asChild links with their own aria-label, page-number and
 * calendar-day buttons (visible text), and sr-only labelled triggers.
 */
const SOURCES = import.meta.glob('../**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

function tagEnd(t: string, i: number): number {
  let depth = 0
  let quote: string | null = null
  while (i < t.length) {
    const ch = t[i]
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (ch === '>' && depth === 0) return i
    i++
  }
  return -1
}

describe('icon-only buttons have an accessible name', () => {
  it('has no size=icon Button without aria-label/title or named children', () => {
    const offenders: string[] = []
    for (const [path, source] of Object.entries(SOURCES)) {
      if (/\.test\.tsx$/.test(path)) continue
      // Settings / inbox / website surfaces belong to parallel lanes
      // (§1-43 disjoint batch) — their icon buttons are that lane's
      // remainder, not this gate's. Drop this exclusion once they land.
      if (/\/(settings|inbox|storefront|website)\//.test(path)) continue
      for (const m of source.matchAll(/<Button\b/g)) {
        const end = tagEnd(source, m.index + m[0].length)
        if (end < 0) continue
        const attrs = source.slice(m.index, end)
        if (!/size=(?:'icon'|"icon")/.test(attrs)) continue
        if (attrs.includes('aria-label') || attrs.includes('title=')) continue
        if (attrs.includes('asChild')) continue
        const close = source.indexOf('</Button>', end)
        const inner = close > end ? source.slice(end + 1, close) : ''
        // Named by children: visible text/expression, sr-only label, or a
        // child carrying its own aria-label.
        const text = inner
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (text || inner.includes('sr-only') || inner.includes('aria-label')) continue
        offenders.push(`${path}:${source.slice(0, m.index).split('\n').length}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
