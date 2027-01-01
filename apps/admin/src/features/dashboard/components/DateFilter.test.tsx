import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'

const dhakaDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

vi.mock('../use-date-filter', () => ({
  useDateFilter: () => ({
    preset: 'today',
    dateRange: {
      start: new Date('2026-12-06T00:00:00+06:00'),
      end: new Date('2026-12-06T23:59:59+06:00'),
    },
    setPreset: vi.fn(),
    setCustomRange: vi.fn(),
    formatParam: (d: Date) => dhakaDate.format(d),
  }),
}))

import { DateFilter } from './DateFilter'

describe('DateFilter', () => {
  it('keeps all eight period options reachable, active one carrying its date inside the box', async () => {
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

    // Date lives inside the active button ("Today · 27 Dec"), not as
    // loose text outside the filter box. Preset ranges resolve from
    // the real Dhaka today, so derive the expected label dynamically
    // (a hardcoded day made this fail the next morning).
    const todayLabel = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      day: 'numeric',
      month: 'short',
    }).format(new Date())
    const today = view.getByRole('button', { name: /Today/ })
    await expect.element(today).toMatchTextContent(todayLabel)
    expect(view.container.textContent).not.toContain(dhakaDate.format(new Date()))
  })

  it('is one horizontally scrollable row: pills + Custom + date, no second row', async () => {
    const view = await render(<DateFilter />)
    const row = view.container.querySelector('[data-testid="dashboard-preset-row"]')
    expect(row?.className).toContain('overflow-x-auto')
    expect(row?.className).not.toContain('flex-wrap')
    const inner = row?.firstElementChild
    expect(inner?.className).toContain('flex-nowrap')
    // 4px radius rule: no rounded-lg (8px) anywhere in the filter.
    expect(view.container.innerHTML).not.toContain('rounded-lg')
  })

  it('custom range marks the whole range: distinct solid endpoints plus shaded middle days', async () => {
    const view = await render(<DateFilter />)

    await view.getByRole('button', { name: /Custom/ }).click()

    // The calendar opens on the current month, so never hardcode a
    // month/year here (December 2026 literals timed out on
    // 2027-01-01 when the calendar opened on January). Step back to
    // the previous month instead: it is fully in the past, so its
    // 1st and 5th are always enabled — unlike the current month's
    // 5th on the 1st-4th, which is a disabled future day.
    const now = new Date()
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
    const monthName = prev.toLocaleString('en-US', { month: 'long' })
    const year = prev.getFullYear()
    // Summary dates go through the Dhaka formatter (formatParam).
    const iso = (day: number) =>
      dhakaDate.format(new Date(year, prev.getMonth(), day))

    await view
      .getByRole('button', { name: 'Go to the Previous Month' })
      .click()
    await view
      .getByRole('button', { name: new RegExp(`${monthName} 1st, ${year}`) })
      .click()
    await view
      .getByRole('button', { name: new RegExp(`${monthName} 5th, ${year}`) })
      .click()

    // Start and end are separate, solid endpoints. (The popover renders
    // in a Radix portal, so query the document, not the render container.)
    const popoverDoc = document
    expect(popoverDoc.querySelector('[data-range-start="true"]')).not.toBeNull()
    expect(popoverDoc.querySelector('[data-range-end="true"]')).not.toBeNull()
    // Every day in between is marked too — not just the two endpoints.
    const middleDays = popoverDoc.querySelectorAll('[data-range-middle="true"]')
    expect(middleDays.length).toBe(3)

    await expect
      .element(view.getByRole('button', { name: 'Apply Range' }))
      .toBeEnabled()
    const popoverText =
      popoverDoc.querySelector('[data-slot="popover-content"]')?.textContent ?? ''
    expect(popoverText).toContain(iso(1))
    expect(popoverText).toContain(iso(5))
    expect(popoverText).toContain('5 days')
  })

  it('custom range popover is capped to the viewport so it cannot clip', async () => {
    const view = await render(<DateFilter />)

    await view.getByRole('button', { name: /Custom/ }).click()

    const popover = document.querySelector('[data-slot="popover-content"]')
    expect(popover).not.toBeNull()
    expect(popover?.className).toContain('max-w-[calc(100vw-1rem)]')
    expect(popover?.className).toContain('max-h-[calc(100dvh-1rem)]')
    expect(popover?.className).toContain('overflow-y-auto')
  })
})
