/**
 * Filter-bar responsiveness (Boss, 2026-12-16): on mobile the Business
 * Overview / analytics filter bar wrapped and cut — long preset labels in a
 * wrapping pill, fixed 144px dropdowns overflowing the row.
 * Contract: presets in ONE horizontally scrollable row (labels never cut),
 * dropdowns in a 2-column grid that fits the phone width, no horizontal
 * overflow of the bar itself. Proven with real layout at a 390px viewport.
 */
import '@/styles/index.css'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AnalyticsFilterBar } from '../components/AnalyticsFilterBar'

vi.mock('@/features/categories/api', () => ({
  categoriesApi: { list: vi.fn().mockResolvedValue({ data: [] }) },
}))

function renderBar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      {/* Analytics pages pad p-4 on mobile; mirror that inner width. */}
      <div style={{ padding: 16, boxSizing: 'border-box' }}>
        <AnalyticsFilterBar value={{ preset: 'last_30_days' }} onChange={() => {}} />
      </div>
    </QueryClientProvider>,
  )
}

describe('AnalyticsFilterBar responsive', () => {
  afterEach(async () => {
    await page.viewport(1280, 720)
  })

  it('at 390px: presets scroll in one row, dropdowns fit a 2-col grid, bar never overflows', async () => {
    await page.viewport(390, 844)
    const screen = await renderBar()
    await expect.element(screen.getByText('Today', { exact: true })).toBeInTheDocument()

    const bar = screen.container.querySelector<HTMLElement>('[data-testid="analytics-filter-bar"]')!
    const presetRow = screen.container.querySelector<HTMLElement>('[data-testid="analytics-preset-row"]')!
    const grid = screen.container.querySelector<HTMLElement>('[data-testid="analytics-filter-grid"]')!

    // No horizontal overflow of the bar beyond the padded page width.
    expect(bar.getBoundingClientRect().width).toBeLessThanOrEqual(390 - 32 + 1)
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth + 1)

    // Presets: one non-wrapping row that scrolls inside its own box.
    expect(presetRow.className).toContain('overflow-x-auto')
    const pill = presetRow.firstElementChild as HTMLElement
    expect(pill.className).toContain('flex-nowrap')
    expect(pill.className).not.toContain('flex-wrap')
    expect(presetRow.scrollWidth).toBeGreaterThan(presetRow.clientWidth)
    for (const label of ['Today', 'Yesterday', 'Last 7 days', 'Last 30 days', 'This Month', 'This Quarter', 'This Year', 'Custom']) {
      const btn = [...pill.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
      expect(btn, `preset ${label}`).toBeTruthy()
      expect(btn!.className).toContain('whitespace-nowrap')
      expect(btn!.className).toContain('shrink-0')
    }

    // Dropdowns: 2-column grid; first two cells share a row, third wraps
    // below; every trigger fills its cell and fits the half-width.
    expect(grid.className).toContain('grid-cols-2')
    const cells = [...grid.children] as HTMLElement[]
    // Hierarchy (Boss 2026-12-17): no channel chosen yet, so dependent
    // source + Platform are hidden and Source System lives in More filters.
    expect(cells.length).toBe(5) // 4 selects + More filters
    expect(Math.abs(cells[0].getBoundingClientRect().top - cells[1].getBoundingClientRect().top)).toBeLessThanOrEqual(1)
    expect(cells[2].getBoundingClientRect().top).toBeGreaterThan(cells[0].getBoundingClientRect().top + 4)

    const triggers = [...grid.querySelectorAll<HTMLElement>('[data-slot="select-trigger"]')]
    expect(triggers.length).toBe(4)
    for (const trigger of triggers) {
      const w = trigger.getBoundingClientRect().width
      expect(w).toBeLessThanOrEqual((390 - 32 - 8) / 2 + 1)
      expect(w).toBeGreaterThan(140) // fills the cell, not a shrunken stub
      expect(trigger.className).toContain('w-full')
    }
    // Labels are present in full, not truncated away.
    for (const label of ['Channel', 'Acquisition', 'Segment', 'Delivery Outcome']) {
      await expect.element(screen.getByText(label, { exact: true })).toBeInTheDocument()
    }
  })

  it('expanded secondary filters use the same fitting 2-col grid', async () => {
    await page.viewport(390, 844)
    const screen = await renderBar()
    await userEvent.click(screen.getByText(/More filters/))
    await expect.element(screen.getByText('Sales Channel (legacy)', { exact: true })).toBeInTheDocument()
    // Source System moved here by the hierarchy change.
    await expect.element(screen.getByText('Source System', { exact: true })).toBeInTheDocument()

    const bar = screen.container.querySelector<HTMLElement>('[data-testid="analytics-filter-bar"]')!
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth + 1)

    const content = screen.container.querySelector<HTMLElement>('[data-slot="collapsible-content"]')!
    expect(content.className).toContain('grid-cols-2')
    for (const input of content.querySelectorAll('input')) {
      expect(input.getBoundingClientRect().width).toBeLessThanOrEqual((390 - 32 - 8) / 2 + 1)
    }
  })
})
