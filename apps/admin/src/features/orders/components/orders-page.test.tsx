import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Orders } from '../index'
import { useEntitlementsStore } from '@/stores/entitlements-store'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ href: '/admin/op/overview', pathname: '/op/overview' }),
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>{children}</a>
  ),
}))

vi.mock('@/components/search', () => ({ Search: () => null }))
// Page is the unit under test: stub the shell Header (OrgSwitcher /
// notifications / user menu pull router + auth + query chrome the partial
// router mock deliberately omits, and fire real better-auth requests).
// Header chrome itself is covered by admin-section-layout.test.tsx.
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
}))
vi.mock('@/components/global-search-bar', () => ({ GlobalSearchBar: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/payment-logo', () => ({ PaymentLogo: () => null }))
vi.mock('@/components/ui/sidebar', () => ({ SidebarTrigger: () => null, Separator: () => null }))
vi.mock('@/components/ui/searchable-select', () => ({ SearchableSelect: () => null }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const mockGet = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({ apiClient: { get: mockGet, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }))

const orderStatuses = [
  { id: 's1', name: 'Pending', color: '#F59E0B', nextStatuses: ['s2'] },
  { id: 's2', name: 'Confirmed', color: '#3B82F6', nextStatuses: ['s3'] },
]

const mockOrder = {
  id: '1',
  displayId: '#ORD-001',
  customerId: 'c1',
  statusId: 's1',
  subtotal: '200',
  shippingCharge: '10',
  discount: '0',
  discountType: 'flat',
  total: '210',
  shippingAddress: null,
  customerNotes: null,
  officeNotes: null,
  timeline: [],
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  // Order-time customer snapshot (immutable)
  customerFirstName: 'John',
  customerLastName: 'Doe',
  customerEmail: 'john@example.com',
  customerPhone: '+1234567890',
  guestName: null,
  guestPhone: null,
  customer: {
    id: 'c1',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    phoneNumber: '+1234567890',
  },
  status: {
    id: 's1',
    name: 'Pending',
    color: '#F59E0B',
    nextStatuses: ['s2'],
  },
  items: [
    {
      id: 'i1',
      productId: 'p1',
      quantity: 2,
      price: '100',
      product: { id: 'p1', name: 'Eco Bag', images: null },
    },
  ],
  payments: [],
}

const emptyPageResponse = { data: [], meta: { total: 0, page: 1, perPage: 10, totalPages: 0 } }
const singlePageResponse = {
  data: [mockOrder],
  meta: { total: 1, page: 1, perPage: 10, totalPages: 1 },
}

function renderOrders() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <Orders />
    </QueryClientProvider>
  )
}

function mockSuccessfulAPIs(response?: any) {
    mockGet.mockImplementation((url: string) => {
      if (url === '/order-statuses') return Promise.resolve({ data: orderStatuses })
      if (url === '/orders') return Promise.resolve({ data: response ?? singlePageResponse })
      if (url === '/orders/staff/list') return Promise.resolve({ data: [] })
      if (url === '/couriers/credentials') return Promise.resolve({ data: [] })
      if (url === '/returns') return Promise.resolve({ data: { data: [], meta: { total: 0, page: 1, limit: 200 } } })
      return Promise.reject(new Error('Unexpected URL'))
    })
  }

describe('Orders page', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    localStorage.clear()
    // Orders queries are feature-gated (admin_orders/admin_courier);
    // seed entitlements so the page fetches like an entitled tenant.
    useEntitlementsStore.setState({
      features: ['admin_orders', 'admin_courier'],
      previousFeatures: ['admin_orders', 'admin_courier'],
      loaded: true,
    })
  })

  it('renders page heading', async () => {
    mockSuccessfulAPIs()

    const { getByRole } = await renderOrders()

    const heading = getByRole('heading', { level: 2, name: 'Orders' })
    await expect.element(heading).toBeInTheDocument()
  })

  it('shows loading state while fetching orders', async () => {
    mockGet.mockImplementation(() => new Promise(() => {}))

    const { getByRole } = await renderOrders()

    await expect.element(getByRole('heading', { name: 'Orders' })).toBeInTheDocument()
    await expect.element(getByRole('cell', { name: '#ORD-001' })).not.toBeInTheDocument()
  })

  it('shows empty state when there are no orders', async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === '/order-statuses') return Promise.resolve({ data: orderStatuses })
      if (url === '/orders') return Promise.resolve({ data: emptyPageResponse })
      if (url === '/orders/staff/list') return Promise.resolve({ data: [] })
      if (url === '/couriers/credentials') return Promise.resolve({ data: [] })
      return Promise.reject(new Error('Unexpected URL'))
    })

    const { getByText } = await renderOrders()

    await expect.element(getByText(/No orders found/i)).toBeInTheDocument()
  })

  it('renders orders in the table', async () => {
    mockSuccessfulAPIs()

    const { getByText, getByRole } = await renderOrders()

    await expect.element(getByText('#ORD-001')).toBeInTheDocument()
    await expect.element(getByText('John')).toBeInTheDocument()
    await expect.element(getByRole('cell', { name: '৳210.00' })).toBeInTheDocument()
  })

  it('renders customer name and phone in the table', async () => {
    mockSuccessfulAPIs()

    const { getByRole } = await renderOrders()

    await expect.element(getByRole('cell', { name: /John Doe/i })).toBeInTheDocument()
    await expect.element(getByRole('cell', { name: /1234567890/ })).toBeInTheDocument()
  })

  it('shows order total with currency symbol and derived payment-mode badge', async () => {
    mockSuccessfulAPIs()

    const { getByRole } = await renderOrders()

    // mockOrder has no payments → derived mode is Unpaid, shown under the total
    await expect.element(getByRole('cell', { name: /^৳210\.00 Unpaid$/ })).toBeInTheDocument()
  })

  it('shows item count in the table', async () => {
    mockSuccessfulAPIs()

    const { getByRole } = await renderOrders()

    const itemCell = getByRole('cell', { name: '1', exact: true })
    await expect.element(itemCell).toBeInTheDocument()
  })

  it('renders multiple orders in the table', async () => {
    const twoOrderResponse = {
      data: [
        mockOrder,
        {
          ...mockOrder,
          id: '2',
          displayId: '#ORD-002',
          total: '150',
          // Order-time customer snapshot
          customerFirstName: 'Jane',
          customerLastName: 'Smith',
          customerEmail: 'jane@example.com',
          customerPhone: '+9876543210',
          guestName: null,
          guestPhone: null,
          customer: {
            ...mockOrder.customer,
            firstName: 'Jane',
            lastName: 'Smith',
            phoneNumber: '+9876543210',
          },
          status: { id: 's2', name: 'Confirmed', color: '#3B82F6', nextStatuses: ['s3'] },
        },
      ],
      meta: { total: 2, page: 1, perPage: 10, totalPages: 1 },
    }

    mockSuccessfulAPIs(twoOrderResponse)

    const { getByText, getByRole } = await renderOrders()

    await expect.element(getByText('#ORD-001')).toBeInTheDocument()
    await expect.element(getByText('#ORD-002')).toBeInTheDocument()
    await expect.element(getByText(/Jane Smith/i)).toBeInTheDocument()
    await expect.element(getByRole('cell', { name: '৳150.00' })).toBeInTheDocument()
  })

  it('shows a ↩ Return ×N badge from the list-response flags (no separate fetch)', async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === '/order-statuses') return Promise.resolve({ data: orderStatuses })
      if (url === '/orders')
        return Promise.resolve({
          data: {
            data: [{ ...mockOrder, hasActiveReturn: true, activeReturnCount: 2 }],
            meta: { total: 1, page: 1, perPage: 10, totalPages: 1 },
          },
        })
      if (url === '/orders/staff/list') return Promise.resolve({ data: [] })
      if (url === '/couriers/credentials') return Promise.resolve({ data: [] })
      // Any /returns fetch fails the test — badges must come from the list rows.
      return Promise.reject(new Error('Unexpected URL: ' + url))
    })

    const { getByText } = await renderOrders()

    await expect.element(getByText('↩ Return ×2')).toBeInTheDocument()
  })

  it('shows a ⇄ Exchange badge from the list-response flags', async () => {
    mockSuccessfulAPIs({
      data: [
        { ...mockOrder, id: '1', displayId: '#ORD-001', kind: 'SALE', hasActiveExchange: true, activeExchangeCount: 1 },
        {
          ...mockOrder,
          id: 'ex-1',
          displayId: '#ORD-EX-1',
          kind: 'EXCHANGE',
          exchangeOfOrder: { id: '1', displayId: '#ORD-001' },
        },
      ],
      meta: { total: 2, page: 1, perPage: 10, totalPages: 1 },
    })

    const { getByText } = await renderOrders()

    await expect.element(getByText('⇄ Exchange')).toBeInTheDocument()
  })
})
