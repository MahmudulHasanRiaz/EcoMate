import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const mockGet = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: mockGet,
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))
vi.mock('socket.io-client', () => ({ io: vi.fn() }))
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => (
    <header>{children}</header>
  ),
}))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children }: { children?: React.ReactNode }) => (
    <main>{children}</main>
  ),
}))

import { translateText } from '@/lib/language'
import { InboxPerformance, presetRange } from './performance'

const REPORT = {
  range: { from: '2026-12-24', to: '2026-12-30' },
  team: {
    handled: 12,
    replies: 30,
    resolved: 9,
    medianFirstReplySeconds: 720,
    medianHandlingSeconds: 7800,
    waitingNow: 2,
    longestWaitingSeconds: 5400,
    waitingUnassigned: 1,
    avgReplySeconds: 900,
    fastestReplySeconds: 60,
    slowestReplySeconds: 3600,
    replySamples: 20,
    p90FirstReplySeconds: 2400,
    firstReplySamples: 12,
    medianReplySeconds: 600,
    p90ReplySeconds: 2700,
    medianWaitingSeconds: 1800,
    p90WaitingSeconds: 4800,
  },
  staff: [
    {
      userId: 'user-a',
      name: 'Ayesha',
      handled: 8,
      replies: 20,
      resolved: 6,
      medianFirstReplySeconds: 600,
      medianHandlingSeconds: 7200,
      waitingNow: 1,
      assigned: 3,
      open: 1,
      pending: 0,
      avgFirstResponseMinutes: 11.5,
      avgReplySeconds: 840,
      fastestReplySeconds: 60,
      slowestReplySeconds: 3600,
      replySamples: 15,
      p90FirstReplySeconds: 1800,
      medianReplySeconds: 540,
      p90ReplySeconds: 2100,
      medianWaitingSeconds: 900,
      p90WaitingSeconds: 900,
    },
  ],
}

describe('presetRange — Dhaka calendar', () => {
  it('computes today / 7d / 30d / month inclusive ranges', () => {
    expect(presetRange('today', '2026-12-30')).toEqual({
      from: '2026-12-30',
      to: '2026-12-30',
    })
    expect(presetRange('7d', '2026-12-30')).toEqual({
      from: '2026-12-24',
      to: '2026-12-30',
    })
    expect(presetRange('30d', '2026-12-30')).toEqual({
      from: '2026-12-01',
      to: '2026-12-30',
    })
    expect(presetRange('month', '2026-12-30')).toEqual({
      from: '2026-12-01',
      to: '2026-12-30',
    })
    expect(presetRange('7d', '2027-01-02')).toEqual({
      from: '2026-12-27',
      to: '2027-01-02',
    })
  })
})

describe('staff performance BN labels', () => {
  it('translates every report label', () => {
    expect(translateText('Staff performance')).toBe('স্টাফ পারফরম্যান্স')
    expect(translateText('First reply')).toBe('প্রথম রিপ্লাই')
    expect(translateText('Handling time')).toBe('হ্যান্ডলিং সময়')
    expect(translateText('Waiting now')).toBe('এখন অপেক্ষা করছে')
    expect(translateText('Handled')).toBe('হ্যান্ডল করা')
    expect(translateText('Replies')).toBe('রিপ্লাই')
    expect(translateText('7 days')).toBe('৭ দিন')
    expect(translateText('30 days')).toBe('৩০ দিন')
    expect(translateText('This month')).toBe('এই মাস')
    expect(translateText('Longest waiting')).toBe('সবচেয়ে বেশি অপেক্ষা')
    expect(translateText('No staff activity in this range')).toBe(
      'এই সময়ে স্টাফদের কোনো কাজ নেই',
    )
  })
})

describe('InboxPerformance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGet.mockImplementation((url: string) => {
      if (url === '/inbox/staff-performance/conversations') {
        return Promise.resolve({
          data: {
            rows: [
              {
                id: 'c1',
                customerName: 'Rahim',
                channel: 'MESSENGER',
                status: 'RESOLVED',
                firstReplySeconds: 600,
                firstReplyMine: true,
                handlingSeconds: 7200,
                resolveSeconds: 7800,
                waitingSeconds: null,
                openSeconds: null,
                lastMessageAt: '2026-12-30T04:00:00.000Z',
              },
            ],
            nextCursor: null,
          },
        })
      }
      return Promise.resolve({ data: REPORT })
    })
  })

  it('shows team strip + staff medians, range switch refetches, row expands', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const screen = await render(
      <QueryClientProvider client={client}>
        <InboxPerformance />
      </QueryClientProvider>,
    )

    // Team strip: handled + median times humanised, waiting danger.
    await expect
      .element(screen.getByText('Conversations handled'))
      .toBeInTheDocument()
    await expect.element(screen.getByText(/12m|১২m/).first()).toBeInTheDocument()
    await expect.element(screen.getByText(/2h 10m|২h ১০m/)).toBeInTheDocument()
    await expect.element(screen.getByText('Ayesha')).toBeInTheDocument()
    await expect.element(screen.getByText(/10m|১০m/).first()).toBeInTheDocument()
    expect(mockGet).toHaveBeenCalledWith('/inbox/staff-performance', {
      params: expect.objectContaining({}),
    })

    // Range switch refetches with a 1-day range.
    await screen.getByRole('tab', { name: 'Today' }).click()
    await vi.waitFor(() => {
      const calls = mockGet.mock.calls.filter(
        ([url]) => url === '/inbox/staff-performance',
      )
      const last = calls[calls.length - 1]?.[1] as {
        params: { from: string; to: string }
      }
      expect(last.params.from).toBe(last.params.to)
    })

    // Row click expands drilldown with per-conversation times.
    await screen.getByText('Ayesha').click()
    await expect.element(screen.getByText('Rahim')).toBeInTheDocument()
    expect(mockGet).toHaveBeenCalledWith(
      '/inbox/staff-performance/conversations',
      {
        params: expect.objectContaining({ userId: 'user-a' }),
      },
    )
  })
})
