import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import {
  fetchProductOptions,
  unwrapProductOptions,
  useProductSearch,
} from './product-search'

const mockGet = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api-client', () => ({
  apiClient: { get: mockGet },
}))

const testProduct = { id: 'p1', name: 'Shopify Variable Test', salePrice: 100 }
const otherProduct = { id: 'p2', name: 'Stock Proof Simple', salePrice: 100 }

describe('unwrapProductOptions', () => {
  it('unwraps the { data } envelope the backend returns', () => {
    expect(unwrapProductOptions({ data: [testProduct] })).toEqual([testProduct])
  })

  it('accepts a bare array and an { items } envelope', () => {
    expect(unwrapProductOptions([testProduct])).toEqual([testProduct])
    expect(unwrapProductOptions({ items: [testProduct] })).toEqual([testProduct])
  })

  it('returns an empty list for anything else instead of crashing', () => {
    expect(unwrapProductOptions(null)).toEqual([])
    expect(unwrapProductOptions({ meta: { total: 0 } })).toEqual([])
    expect(unwrapProductOptions('nope')).toEqual([])
  })
})

describe('fetchProductOptions', () => {
  beforeEach(() => {
    mockGet.mockReset()
  })

  it('searches with the trimmed term', async () => {
    mockGet.mockResolvedValue({ data: { data: [testProduct], meta: { total: 1 } } })
    await expect(fetchProductOptions('  Test ', 10)).resolves.toEqual([testProduct])
    expect(mockGet).toHaveBeenCalledWith('/inbox/products', {
      params: { search: 'Test', perPage: 10 },
    })
  })

  it('fetches the browse list with no search term', async () => {
    mockGet.mockResolvedValue({ data: { data: [testProduct, otherProduct] } })
    await expect(fetchProductOptions('', 20)).resolves.toEqual([
      testProduct,
      otherProduct,
    ])
    expect(mockGet).toHaveBeenCalledWith('/inbox/products', {
      params: { perPage: 20 },
    })
  })

  it('throws instead of silently returning an empty list on failure', async () => {
    mockGet.mockRejectedValue(new Error('boom'))
    await expect(fetchProductOptions('Test', 10)).rejects.toThrow('boom')
  })
})

function Harness() {
  const { search, setSearch, results, status } = useProductSearch(10, true)
  return (
    <div>
      <input
        aria-label='Search products'
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <p data-testid='status'>{status}</p>
      <ul>
        {results.map((p) => (
          <li key={p.id}>{p.name}</li>
        ))}
      </ul>
    </div>
  )
}

describe('useProductSearch', () => {
  beforeEach(() => {
    mockGet.mockReset()
    mockGet.mockImplementation((_url: string, opts?: { params?: { search?: string } }) => {
      const term = opts?.params?.search
      if (term === 'Test') return Promise.resolve({ data: { data: [testProduct] } })
      if (term) return Promise.resolve({ data: { data: [] } })
      return Promise.resolve({ data: { data: [testProduct, otherProduct] } })
    })
  })

  it('opens on a browse list, filters on search, and shows a non-matching term as empty', async () => {
    const view = await render(<Harness />)

    // Browse list: no search typed, products are visible to pick from.
    await vi.waitFor(
      () => {
        expect(view.container.textContent).toContain('Stock Proof Simple')
      },
      { timeout: 8000 },
    )

    await view.getByRole('textbox', { name: 'Search products' }).fill('Test')
    await vi.waitFor(
      () => {
        expect(view.container.textContent).toContain('Shopify Variable Test')
        expect(view.container.textContent).not.toContain('Stock Proof Simple')
      },
      { timeout: 8000 },
    )

    await view.getByRole('textbox', { name: 'Search products' }).fill('Black T-Shirt')
    await vi.waitFor(
      () => {
        expect(view.container.textContent).not.toContain('Shopify Variable Test')
        expect(view.container.textContent).not.toContain('Stock Proof Simple')
      },
      { timeout: 8000 },
    )
  })

  it('surfaces a failed load as an error state, not an empty list', async () => {
    mockGet.mockRejectedValue(new Error('boom'))
    const view = await render(<Harness />)
    await vi.waitFor(
      () => {
        expect(view.container.textContent).toContain('error')
      },
      { timeout: 8000 },
    )
  })
})
