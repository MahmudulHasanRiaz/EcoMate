import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { EcoMateLogo } from './ecomate-logo'
import indexHtml from '../../index.html?raw'
import faviconSvg from '../../public/images/favicon.svg?raw'
import faviconLightSvg from '../../public/images/favicon_light.svg?raw'

/**
 * Login round 4: the auth brand header used to render the shadcn
 * `Command` icon as the "EcoMate logo" — Boss caught it live. The
 * real EcoMate mark is the V2 Polished three-leaf "E"
 * (brand/01_Main-Icon/EcoMate_Icon_Final.svg). This locks the
 * component to that mark: same viewBox, three leaf paths,
 * currentColor fill — never the Command icon's path and never the
 * old two-petal mark (viewBox `0 0 16 14`).
 */
describe('EcoMateLogo (real EcoMate leaf mark)', () => {
  it('renders the leaf mark, not the shadcn Command icon', async () => {
    const screen = await render(<EcoMateLogo />)
    const svg = screen.container.querySelector('svg#ecomate-logo')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('viewBox')).toBe('0 0 192 192')
    expect(svg?.querySelectorAll('path').length).toBe(3)
    // First leaf of the V2 three-leaf mark must be present.
    expect(svg?.innerHTML).toContain('M 98.33 26.71')
    // The Command icon's path (M15 6v12a3 3 0...) must not be here.
    expect(svg?.innerHTML).not.toContain('M15 6v12')
    expect(screen.container.querySelector('svg#admin-logo')).toBeNull()
  })

  it('uses the same theme-aware V2 mark in the boot skeleton', () => {
    expect(indexHtml).toContain('viewBox="0 0 192 192"')
    expect(indexHtml).toContain('M 98.33 26.71')
    expect(indexHtml).toContain('M 115.08 56.21')
    expect(indexHtml).toContain('M 131.83 85.71')
    expect(indexHtml).not.toContain('M15 6v12')
    expect(indexHtml).toContain('color: var(--brand-accent, #1446cb)')
    expect(indexHtml).toContain(
      '.dark .app-boot__logo { color: var(--brand-accent, #5b8cff); }'
    )
  })

  it('default favicon is the brand tile, never the old navy mark', () => {
    for (const svg of [faviconSvg, faviconLightSvg]) {
      expect(svg).toContain('#1446CB')
      expect(svg).toContain('M 98.33 26.71')
      expect(svg.toLowerCase()).not.toContain('#050a30')
    }
    expect(indexHtml).toContain('color="#1446cb"')
  })
})
