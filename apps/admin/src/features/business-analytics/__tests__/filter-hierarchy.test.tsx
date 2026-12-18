import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AnalyticsFilterBar } from '../components/AnalyticsFilterBar'

vi.mock('@/features/categories/api', () => ({ categoriesApi: { list: vi.fn().mockResolvedValue({ data: [] }) } }))
vi.mock('@/features/channels/entities-api', () => ({
  channelEntitiesApi: {
    entities: vi.fn().mockResolvedValue([{ id: '1', channel: 'MESSAGING', platform: 'facebook', name: 'Page 1', username: 'page1', isActive: true }]),
    showrooms: vi.fn().mockResolvedValue([{ id: 's1', name: 'Gulshan Showroom' }]),
  },
}))
vi.mock('@/features/channels/api', () => ({ storesApi: { list: vi.fn().mockResolvedValue([{ id: 'w1', name: 'shop.example.com', domainNormalised: 'shop.example.com' }]) } }))
vi.mock('@/lib/api-client', () => ({ apiClient: { get: vi.fn().mockResolvedValue({ data: [{ slug: 'facebook', displayName: 'Facebook', enabled: true, capabilities: [] }] }) } }))

function renderBar(value: object) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><AnalyticsFilterBar value={{ preset: 'today', ...value }} onChange={() => {}} /></QueryClientProvider>)
}

describe('analytics filter hierarchy (Boss 2026-12-17)', () => {
  it('Channel first, then dependent source, platform, acquisition', async () => {
    const screen = await renderBar({ channel: 'MESSAGING' })
    const text = document.body.textContent ?? ''
    expect(text.indexOf('Channel')).toBeLessThan(text.indexOf('Page / Account'))
    expect(text.indexOf('Page / Account')).toBeLessThan(text.indexOf('Platform'))
    expect(text.indexOf('Platform')).toBeLessThan(text.indexOf('Acquisition'))
    await expect.element(screen.getByText('Page / Account')).toBeInTheDocument()
  })
  it('POS shows Showroom, no Platform', async () => {
    const screen = await renderBar({ channel: 'POS' })
    await expect.element(screen.getByText('Showroom')).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('All platforms')
  })
  it('Website shows Website + Platform', async () => {
    const screen = await renderBar({ channel: 'WEBSITE' })
    // exact: 'Platform' label vs 'All platforms' placeholder substring match.
    await expect.element(screen.getByText('Platform', { exact: true })).toBeInTheDocument()
  })
})

import { sanitizeOptions } from '../components/AnalyticsFilterBar'

describe('analytics null-safe options', () => {
  it('drops null/blank/duplicate values, label falls back to value', () => {
    expect(sanitizeOptions([
      { value: null, label: 'x' },
      { value: '  ', label: 'y' },
      { value: 'facebook', label: null },
      { value: 'facebook', label: 'Facebook' },
      { value: 'instagram', label: ' Instagram ' },
      // @ts-expect-error runtime null row from API
      null,
    ])).toEqual([
      { value: 'facebook', label: 'facebook' },
      { value: 'instagram', label: 'Instagram' },
    ])
  })
})

import { cleanFilterValue } from '../components/AnalyticsFilterBar'

describe('analytics literal-null filter values', () => {
  it('treats "null"/"undefined"/blank as empty', () => {
    expect(cleanFilterValue('null')).toBeUndefined()
    expect(cleanFilterValue('undefined')).toBeUndefined()
    expect(cleanFilterValue('  ')).toBeUndefined()
    expect(cleanFilterValue(null)).toBeUndefined()
    expect(cleanFilterValue('facebook')).toBe('facebook')
    expect(sanitizeOptions([{ value: 'null', label: 'null' }, { value: 'cod', label: 'null' }]))
      .toEqual([{ value: 'cod', label: 'cod' }])
  })
  it('free inputs never display literal null', async () => {
    const screen = await renderBar({ marketingSource: 'null', paymentMethod: 'null', location: 'undefined' })
    await screen.getByText('More filters').click()
    const inputs = [...document.querySelectorAll('input')]
    expect(inputs.length).toBeGreaterThan(0)
    for (const i of inputs) expect(['null', 'undefined']).not.toContain(i.value)
    expect(document.body.textContent).not.toContain('Clear (')
  })
})
