import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { EcoMateLogo } from './ecomate-logo'

/**
 * Login round 4: the auth brand header used to render the shadcn
 * `Command` icon as the "EcoMate logo" — Boss caught it live. The
 * real EcoMate mark is the leaf from the storefront's ecomate.svg.
 * This locks the component to that mark: same viewBox, two petal
 * paths, currentColor fill — never the Command icon's path.
 */
describe('EcoMateLogo (real EcoMate leaf mark)', () => {
  it('renders the leaf mark, not the shadcn Command icon', async () => {
    const screen = await render(<EcoMateLogo />)
    const svg = screen.container.querySelector('svg#ecomate-logo')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('viewBox')).toBe('0 0 16 14')
    expect(svg?.querySelectorAll('path').length).toBe(2)
    // The Command icon's path (M15 6v12a3 3 0...) must not be here.
    expect(svg?.innerHTML).not.toContain('M15 6v12')
    expect(screen.container.querySelector('svg#admin-logo')).toBeNull()
  })
})
