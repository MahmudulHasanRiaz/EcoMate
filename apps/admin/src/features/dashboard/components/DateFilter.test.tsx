import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

vi.mock('../use-date-filter', () => ({
  useDateFilter: () => ({
    preset: 'today',
    dateRange: {
      start: new Date('2026-12-06T00:00:00+06:00'),
      end: new Date('2026-12-06T23:59:59+06:00'),
    },
    setPreset: vi.fn(),
    setCustomRange: vi.fn(),
    formatParam: () => '2026-12-06',
  }),
}))

import { DateFilter } from './DateFilter'

describe('DateFilter', () => {
  it('keeps all eight period options reachable in a mobile 4-column grid', async () => {
    const view = await render(<DateFilter />)

    for (const label of [
      'Today',
      'Yesterday',
      '7D',
      '30D',
      'Month',
      'Quarter',
      'All',
      'Custom',
    ]) {
      await expect
        .element(view.getByRole('button', { name: new RegExp(label) }))
        .toBeInTheDocument()
    }

    const grid = view.container.querySelector('.grid-cols-4')
    expect(grid).not.toBeNull()
    expect(grid?.className).not.toContain('shrink-0')
    expect(view.container.textContent).toContain('2026-12-06')
  })
})
