import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Shipments } from './index'

const mockGet = vi.hoisted(() => vi.fn())
const mockPut = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet, post: vi.fn(), put: mockPut, delete: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

// Shipments is a route page: it renders its own Header/Main chrome. The
// header is stubbed out entirely so the render stays focused on the list
// and the edit dialog.
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/op/shipments', href: '/op/shipments', search: {} }),
  useParams: () => ({}),
  useSearch: () => ({}),
  useRouter: () => ({ navigate: vi.fn() }),
  Outlet: () => null,
  Link: ({ children, to, params: _params, ...rest }: { children?: React.ReactNode; to: string; params?: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))
vi.mock('@/components/layout/header', () => ({ Header: () => null }))
vi.mock('@/components/layout/main', () => ({ Main: ({ children }: { children?: React.ReactNode }) => <>{children}</> }))

function shipmentFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sh-1',
    orderId: 'order-1',
    order: { displayId: 'ORD-261201-0001' },
    courier: 'steadfast',
    trackingNo: 'TRK-1',
    status: 'pending',
    allowedTransitions: ['shipped', 'cancelled'],
    ...overrides,
  }
}

async function renderShipments(row: Record<string, unknown>) {
  mockGet.mockResolvedValue({
    data: { data: [row], meta: { total: 1, page: 1, perPage: 10, totalPages: 1 } },
  })
  mockPut.mockResolvedValue({ data: { id: row.id } })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const page = await render(
    <QueryClientProvider client={client}>
      <Shipments />
    </QueryClientProvider>,
  )
  await expect.element(page.getByText('ORD-261201-0001')).toBeInTheDocument()
  return page
}

async function openEditDialog(page: ReturnType<typeof render>) {
  await userEvent.click(page.getByRole('button', { name: 'Edit shipment' }))
  await expect.element(page.getByRole('dialog')).toBeInTheDocument()
}

function dialogStatusSelect(page: ReturnType<typeof render>) {
  // The dialog has two comboboxes: the Radix courier Select (a button)
  // and the native status <select>. The native element is the only
  // actual <select> in the dialog.
  return page.getByRole('dialog').locator('select')
}

async function selectedOptionValues(page: ReturnType<typeof render>) {
  const el = dialogStatusSelect(page).element() as HTMLSelectElement
  return Array.from(el.options).map((o) => o.value)
}

describe('Shipments edit dialog — allowedTransitions contract', () => {
  beforeEach(() => {
    mockGet.mockReset()
    mockPut.mockReset()
  })

  it('pending row offers [current, ...allowedTransitions] = pending/shipped/cancelled and never the removed statuses', async () => {
    const page = await renderShipments(shipmentFixture({ status: 'pending', allowedTransitions: ['shipped', 'cancelled'] }))
    await openEditDialog(page)

    const values = await selectedOptionValues(page)
    expect(values).toEqual(['pending', 'shipped', 'cancelled'])
    expect(values).not.toContain('in_transit')
    expect(values).not.toContain('returned')
  })

  it('shipped row offers shipped/delivered/cancelled', async () => {
    const page = await renderShipments(shipmentFixture({ status: 'shipped', allowedTransitions: ['delivered', 'cancelled'] }))
    await openEditDialog(page)

    expect(await selectedOptionValues(page)).toEqual(['shipped', 'delivered', 'cancelled'])
  })

  it('terminal (delivered) row offers only its current status', async () => {
    const page = await renderShipments(shipmentFixture({ status: 'delivered', allowedTransitions: [] }))
    await openEditDialog(page)

    expect(await selectedOptionValues(page)).toEqual(['delivered'])
  })

  it('saving with an unchanged status submits NO status field (backend rejects same-status)', async () => {
    const page = await renderShipments(shipmentFixture({ status: 'pending', allowedTransitions: ['shipped', 'cancelled'] }))
    await openEditDialog(page)
    await userEvent.fill(page.getByPlaceholder('TRK123456'), 'TRK-UPDATED')

    await userEvent.click(page.getByRole('button', { name: 'Save' }))

    await vi.waitFor(() => {
      expect(mockPut).toHaveBeenCalledTimes(1)
    })
    const [url, payload] = mockPut.mock.calls[0]
    expect(url).toBe('/shipments/order/order-1')
    expect(payload).toEqual({ trackingNo: 'TRK-UPDATED', courier: 'steadfast' })
    expect(Object.prototype.hasOwnProperty.call(payload, 'status')).toBe(false)
  })

  it('saving with a changed status submits the new status', async () => {
    const page = await renderShipments(shipmentFixture({ status: 'pending', allowedTransitions: ['shipped', 'cancelled'] }))
    await openEditDialog(page)

    await userEvent.selectOptions(dialogStatusSelect(page), 'shipped')
    await userEvent.click(page.getByRole('button', { name: 'Save' }))

    await vi.waitFor(() => {
      expect(mockPut).toHaveBeenCalledTimes(1)
    })
    const [url, payload] = mockPut.mock.calls[0]
    expect(url).toBe('/shipments/order/order-1')
    expect(payload).toMatchObject({ trackingNo: 'TRK-1', courier: 'steadfast', status: 'shipped' })
  })
})
