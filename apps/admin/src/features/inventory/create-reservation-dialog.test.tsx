import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  CreateReservationDialog,
  availableToReserve,
  reservationError,
} from './create-reservation-dialog'

const mockGet = vi.hoisted(() => vi.fn())
const mockPost = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet, post: mockPost, put: vi.fn(), delete: vi.fn() },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

describe('reservation helpers', () => {
  it('available = on hand − reserved, floored per row', () => {
    expect(
      availableToReserve([
        { quantity: 10, reservedQuantity: 4 },
        { quantity: 5, reservedQuantity: 5 },
        { quantity: 2, reservedQuantity: 9 },
      ]),
    ).toBe(6)
    expect(availableToReserve(null)).toBe(0)
  })
  it('validates product/variant/warehouse/quantity/stock inline', () => {
    const base = {
      productId: 'p1',
      needsVariant: false,
      variantId: null,
      warehouseId: 'w1',
      quantity: '2',
      available: 6,
    }
    expect(reservationError(base)).toBe('')
    expect(reservationError({ ...base, productId: null })).toMatch(/product/i)
    expect(reservationError({ ...base, needsVariant: true })).toMatch(/variant/i)
    expect(reservationError({ ...base, warehouseId: '' })).toMatch(/warehouse/i)
    expect(reservationError({ ...base, quantity: '0' })).toMatch(/at least 1/)
    expect(reservationError({ ...base, quantity: '1.5' })).toMatch(/whole number/)
    expect(reservationError({ ...base, quantity: '7' })).toMatch(/only 6 available/i)
  })
})

describe('CreateReservationDialog', () => {
  beforeEach(() => {
    mockGet.mockReset()
    mockPost.mockReset()
    mockGet.mockImplementation((url: string) => {
      if (url === '/products')
        return Promise.resolve({ data: { data: [{ id: 'p1', name: 'Widget', sku: 'W-1', type: 'simple' }] } })
      if (url === '/products/p1')
        return Promise.resolve({ data: { id: 'p1', name: 'Widget', type: 'simple', variants: [] } })
      if (url === '/inventory/physical')
        return Promise.resolve({ data: [{ variantId: null, quantity: 10, reservedQuantity: 4 }] })
      return Promise.reject(new Error(`Unexpected URL ${url}`))
    })
    mockPost.mockResolvedValue({ data: { ok: true } })
  })

  it('searches, caps at available stock and posts once with an idempotency key', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { getByRole, getByPlaceholder, getByText, getByLabelText } = await render(
      <QueryClientProvider client={qc}>
        <CreateReservationDialog warehouses={[{ id: 'w1', name: 'Main' }]} />
      </QueryClientProvider>,
    )
    await getByRole('button', { name: /new reservation/i }).click()
    await getByPlaceholder(/product name or sku/i).fill('Wid')
    await expect.element(getByText('Widget')).toBeInTheDocument()
    await getByText('Widget').click()
    // Single warehouse auto-selected; available shown from physical rows.
    await expect.element(getByText(/6 available/)).toBeInTheDocument()
    const qty = getByLabelText(/quantity/i)
    await qty.fill('7')
    await expect.element(getByText(/only 6 available/i)).toBeInTheDocument()
    await expect.element(getByRole('button', { name: /^reserve$/i })).toBeDisabled()
    await qty.fill('3')
    await getByRole('button', { name: /^reserve$/i }).click()
    await vi.waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1))
    const [url, body] = mockPost.mock.calls[0]
    expect(url).toBe('/inventory/physical/reservations')
    expect(body).toMatchObject({ productId: 'p1', warehouseId: 'w1', quantity: 3 })
    expect(typeof body.idempotencyKey).toBe('string')
    expect(body.idempotencyKey.length).toBeGreaterThan(0)
  })
})
