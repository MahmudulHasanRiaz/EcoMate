import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SystemAlerts } from './SystemAlerts'
import { dashboardApi } from '../api'
import { useInventoryManagement } from '@/features/inventory/hooks/use-inventory-management'
import type { WidgetProps } from '../types'

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: vi.fn() },
}))

vi.mock('../api', () => ({
  dashboardApi: {
    getPendingPayments: vi.fn(),
    getPendingRefunds: vi.fn(),
    getLowStockProducts: vi.fn(),
  },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string
    children: React.ReactNode
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/features/inventory/hooks/use-inventory-management', () => ({
  useInventoryManagement: () => ({ data: true }),
}))

const getPendingPayments = dashboardApi.getPendingPayments as Mock
const getPendingRefunds = dashboardApi.getPendingRefunds as Mock
const getLowStockProducts = dashboardApi.getLowStockProducts as Mock

const widgetProps: WidgetProps = {
  dateRange: { start: new Date(), end: new Date() },
  preset: 'today',
  userRole: 'employee',
  isLoading: false,
}

function renderWithClient(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  )
}

describe('SystemAlerts — truthful states on API failure (gap-log P1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  afterEach(cleanup)

  it('claims System Healthy only when every alert source succeeded with no alerts', async () => {
    getPendingPayments.mockResolvedValue({ data: [] })
    getPendingRefunds.mockResolvedValue({ data: [] })
    getLowStockProducts.mockResolvedValue({ data: { count: 0 } })

    renderWithClient(<SystemAlerts {...widgetProps} />)

    await screen.findByText('System Healthy')
    expect(screen.getByText('All processes operating normally')).toBeInTheDocument()
  })

  it('never claims System Healthy when an alert source errors — shows Status unavailable', async () => {
    getPendingPayments.mockResolvedValue({ data: [] })
    getPendingRefunds.mockRejectedValue(new Error('boom'))
    getLowStockProducts.mockResolvedValue({ data: { count: 0 } })

    renderWithClient(<SystemAlerts {...widgetProps} />)

    // Classified banner appears (no data from the failed source at all would
    // be the full error card; here the other sources returned data, so the
    // banner-over-data path renders alongside the non-healthy note).
    await screen.findAllByText(/Could not load data|unavailable/i)
    expect(screen.queryByText('System Healthy')).not.toBeInTheDocument()
    expect(screen.queryByText('All processes operating normally')).not.toBeInTheDocument()
    cleanup()
  })

  it('renders the full error card with Retry when every source fails', async () => {
    getPendingPayments.mockRejectedValue(new Error('down'))
    getPendingRefunds.mockRejectedValue(new Error('down'))
    getLowStockProducts.mockRejectedValue(new Error('down'))

    renderWithClient(<SystemAlerts {...widgetProps} />)

    await screen.findByText('Retry')
    expect(screen.queryByText('System Healthy')).not.toBeInTheDocument()
    expect(screen.queryByText('Status unavailable')).not.toBeInTheDocument()
  })

  it('humanizes the payment alert copy (no raw PENDING enum)', async () => {
    getPendingPayments.mockResolvedValue({
      data: [{ id: 'p1', amount: 500, order: { displayId: 'ORD-9' } }],
    })
    getPendingRefunds.mockResolvedValue({ data: [] })
    getLowStockProducts.mockResolvedValue({ data: { count: 0 } })

    renderWithClient(<SystemAlerts {...widgetProps} />)

    await screen.findByText(/awaiting confirmation/)
    expect(screen.queryByText(/PENDING/)).not.toBeInTheDocument()
  })
})
