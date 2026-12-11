import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { EcoMateLoader } from './ecomate-loader'

/**
 * The tenant admin has ONE loader: the V2 Polished three-leaf "E"
 * mark. This locks that in — the real EcoMate mark (same three
 * paths as `EcoMateLogo`), leaves assembling top-to-bottom, holding solid, then releasing, never
 * spinning as a whole, with role=status —
 * never a lucide loader icon and never a border-circle spinner.
 * Boss rule (2026-11-30): every loader everywhere is our latest
 * icon, animated; no shadcn loader icon may remain.
 */
describe('EcoMateLoader (V2 brand loader)', () => {
  it('renders the V2 three-leaf mark assembling leaf-by-leaf, never spinning, with role=status', async () => {
    const screen = await render(<EcoMateLoader size='lg' />)
    const svg = screen.container.querySelector('svg#ecomate-logo')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('viewBox')).toBe('0 0 192 192')
    expect(svg?.querySelectorAll('path').length).toBe(3)
    expect(svg?.innerHTML).toContain('M 98.33 26.71')
    expect(svg?.getAttribute('role')).toBe('status')
    expect(svg?.getAttribute('aria-label')).toBe('Loading')
    expect(svg?.getAttribute('class')).toContain('ecomate-loader')
    expect(svg?.getAttribute('class')).not.toContain('animate-spin')
    const leaves = svg?.querySelectorAll('path.ecomate-loader__leaf')
    expect(leaves?.length).toBe(3)
    expect(leaves?.[0]?.getAttribute('style')).toContain('animation-delay: 0ms')
    expect(leaves?.[1]?.getAttribute('style')).toContain('animation-delay: 160ms')
    expect(leaves?.[2]?.getAttribute('style')).toContain('animation-delay: 320ms')
    expect(svg?.getAttribute('class')).toContain('h-12')
    // Theme-aware per the brand guideline: brand blue on light,
    // lifted blue on dark — never plain blue on a dark background.
    expect(svg?.getAttribute('class')).toContain('text-[#1446CB]')
    expect(svg?.getAttribute('class')).toContain('dark:text-[#5B8CFF]')
  })

  it('a colour override replaces the theme default (coloured button)', async () => {
    const screen = await render(
      <EcoMateLoader size='sm' className='text-white dark:text-white' />,
    )
    const cls = screen.container.querySelector('svg')?.getAttribute('class')
    expect(cls).toContain('text-white')
    expect(cls).toContain('dark:text-white')
    expect(cls).not.toContain('text-[#1446CB]')
    expect(cls).not.toContain('dark:text-[#5B8CFF]')
  })

  it('sizes: sm fits a button, md is the default', async () => {
    const small = await render(<EcoMateLoader size='sm' />)
    expect(
      small.container.querySelector('svg')?.getAttribute('class'),
    ).toContain('h-4')
    const def = await render(<EcoMateLoader />)
    expect(def.container.querySelector('svg')?.getAttribute('class')).toContain(
      'h-6',
    )
  })
})
