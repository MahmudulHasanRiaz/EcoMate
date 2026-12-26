import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  CreateReturnFromList,
  eligibleOrders,
  orderPickerError,
} from './create-return-from-list'

const mockGet = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet, post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const sale = {
  id: 'order-1',
  displayId: 'ORD-261227-0001',
  kind: 'SALE',
  total: 1850,
  customerFirstName: 'Karim',
  customerLastName: 'Uddin',
  customerPhone: '01700000000',
  status: { name: 'Delivered' },
  items: [],
}
const fullOrder = {
  ...sale,
  subtotal: 1800,
  shippingCharge: 100,
  discount: 50,
  discountType: 'flat',
  items: [
    { id: 'oi-1', productId: 'p1', variantId: null, quantity: 2, price: 900, product: { id: 'p1', name: 'Widget' }, variant: null },
  ],
}

describe('order picker helpers', () => {
  it('keeps only sale orders', () => {
    expect(
      eligibleOrders([sale, { ...sale, id: 'r', kind: 'RETURN' }, { ...sale, id: 'x', kind: 'EXCHANGE' }, { ...sale, id: 'n', kind: null }]).map((o) => o.id),
    ).toEqual(['order-1', 'n'])
    expect(eligibleOrders(null)).toEqual([])
  })
  it('validates search then pick inline', () => {
    expect(orderPickerError('', null)).toMatch(/search/i)
    expect(orderPickerError('a', null)).toMatch(/2 characters/)
    expect(orderPickerError('ORD', null)).toMatch(/pick/i)
    expect(orderPickerError('ORD', 'order-1')).toBe('')
  })
})

describe('CreateReturnFromList', () => {
  beforeEach(() => {
    mockGet.mockReset()
    mockGet.mockImplementation((url: string) => {
      if (url === '/orders')
        return Promise.resolve({ data: { data: [sale], meta: { total: 1, page: 1, perPage: 10, totalPages: 1 } } })
      if (url === '/orders/order-1') return Promise.resolve({ data: fullOrder })
      if (url === '/returns')
        return Promise.resolve({ data: { data: [], meta: { total: 0, page: 1, limit: 100 } } })
      return Promise.reject(new Error(`Unexpected URL ${url}`))
    })
  })

  it('searches, picks an order and opens the staff return dialog', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { getByRole, getByPlaceholder, getByText } = await render(
      <QueryClientProvider client={qc}>
        <CreateReturnFromList />
      </QueryClientProvider>,
    )
    await getByRole('button', { name: /new return/i }).click()
    await getByPlaceholder(/order id, name or phone/i).fill('ORD-261227')
    await expect.element(getByText('ORD-261227-0001')).toBeInTheDocument()
    // Search is scoped to sale orders only.
    const listCall = mockGet.mock.calls.find((c: unknown[]) => c[0] === '/orders')
    expect((listCall?.[1] as any)?.params?.kind).toBe('SALE')
    await getByText('ORD-261227-0001').click()
    await expect.element(getByRole('button', { name: /confirm return/i })).toBeInTheDocument()
  })
})
