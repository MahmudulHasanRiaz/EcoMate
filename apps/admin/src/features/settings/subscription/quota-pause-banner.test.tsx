import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { QuotaPauseBanner } from './quota-pause-banner'
import { apiClient } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: vi.fn() },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    children,
    ...rest
  }: {
    to: string
    search?: Record<string, string>
    children: React.ReactNode
  }) => {
    const qs = search ? `?${new URLSearchParams(search).toString()}` : ''
    return (
      <a href={`${to}${qs}`} {...rest}>
        {children}
      </a>
    )
  },
}))

const getMock = apiClient.get as Mock

function quota(overrides: Record<string, unknown> = {}) {
  return {
    included: 100,
    used: 120,
    graceOrders: 10,
    graceRemaining: 0,
    exhausted: true,
    postpaid: false,
    periodStart: '2026-12-01T00:00:00.000Z',
    periodEnd: '2026-12-31T00:00:00.000Z',
    ...overrides,
  }
}

function snapshot(quotaState: unknown) {
  return {
    tenantId: 'tenant-1',
    planName: 'Growth',
    subscriptionStatus: 'ACTIVE',
    accessState: 'full',
    features: [],
    limits: {},
    validUntil: '2026-12-31T00:00:00.000Z',
    quotaState,
  }
}

function setRole(role: string | null) {
  useAuthStore.setState((state) => ({
    ...state,
    auth: {
      ...state.auth,
      user: role
        ? { id: 'u1', email: 'a@b.c', role, permissions: [] }
        : null,
    },
  }))
}

function renderWithClient(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  )
}

describe('QuotaPauseBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setRole('employee')
  })

  afterEach(() => {
    cleanup()
    useAuthStore.getState().auth.reset()
  })

  it('stays hidden while the quota is not exhausted', async () => {
    getMock.mockResolvedValue({ data: snapshot(quota({ exhausted: false, used: 50 })) })
    const { container } = renderWithClient(<QuotaPauseBanner />)
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(container).toBeEmptyDOMElement()
  })

  it('stays hidden with no quota data', async () => {
    getMock.mockResolvedValue({ data: snapshot(null) })
    const { container } = renderWithClient(<QuotaPauseBanner />)
    await waitFor(() => expect(getMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the staff wording with no payment button for a non-admin role', async () => {
    getMock.mockResolvedValue({ data: snapshot(quota()) })
    renderWithClient(<QuotaPauseBanner />)

    await waitFor(() =>
      expect(
        screen.getByText(/package quota is used up and POS has been paused/),
      ).toBeTruthy(),
    )
    expect(screen.queryByRole('link', { name: 'Make payment' })).toBeNull()
  })

  it('shows the remaining grace orders while POS is still up', async () => {
    getMock.mockResolvedValue({ data: snapshot(quota({ graceRemaining: 4 })) })
    renderWithClient(<QuotaPauseBanner />)

    await waitFor(() =>
      expect(
        screen.getByText(/4 more orders can still be taken in POS/),
      ).toBeTruthy(),
    )
  })

  it('shows the payment button only to tenant admin roles', async () => {
    getMock.mockResolvedValue({ data: snapshot(quota()) })
    setRole('admin')
    renderWithClient(<QuotaPauseBanner />)

    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Make payment' })).toBeTruthy(),
    )
    expect(
      screen.getByRole('link', { name: 'Make payment' }).getAttribute('href'),
    ).toBe('/mon/subscription?tab=renew')
  })

  it('shows the payment button to the tenant superadmin too', async () => {
    getMock.mockResolvedValue({ data: snapshot(quota()) })
    setRole('superadmin')
    renderWithClient(<QuotaPauseBanner />)

    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Make payment' })).toBeTruthy(),
    )
  })
})
