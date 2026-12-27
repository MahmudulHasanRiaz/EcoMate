import { useEffect, useRef, useState, useCallback } from 'react'
import { getPosProducts } from '../api/client'
import { useCartStore } from '../stores/cart-store'
import { Search, Plus, Layers, RefreshCw, WifiOff } from 'lucide-react'
import { VariantModal } from './variant-modal'
import { SafeImage } from './safe-image'
import { productImageUrl, variantImageUrl } from '../lib/media'
import { StockIndicator } from './stock-indicator'
import { StockLocationsModal, StockLookupTarget } from './stock-locations-modal'
import { toast } from 'sonner'
import {
  normaliseProductsPage, classifyLoadError, loadErrorMessage,
  type LoadErrorKind,
} from '../lib/pos-contract'

interface Props {
  categoryId: string | null
  searchQuery: string
  barcodeInput: string
  onBarcodeSubmit: () => void
  showroomId?: string | null
}

export function ProductGrid({ categoryId, searchQuery, barcodeInput, onBarcodeSubmit, showroomId }: Props) {
  const [products, setProducts] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<LoadErrorKind | null>(null)
  const [selectedProduct, setSelectedProduct] = useState<any | null>(null)
  const [variantModalOpen, setVariantModalOpen] = useState(false)
  // Cross-location lookup only means something under physical inventory —
  // in managed-stock mode stock has no location, so no "See where".
  const [inventoryManagement, setInventoryManagement] = useState(false)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const requestSeq = useRef(0)
  const [stockTarget, setStockTarget] = useState<StockLookupTarget | null>(null)
  const [stockLookupOpen, setStockLookupOpen] = useState(false)
  const addItem = useCartStore((s) => s.addItem)

  const fetchProducts = useCallback(async (nextPage = 1) => {
    // Sequence guard: a slow earlier response must never overwrite a
    // newer search/category/showroom result.
    const seq = ++requestSeq.current
    if (nextPage === 1) setLoading(true)
    else setLoadingMore(true)
    setError(null)
    try {
      const params: any = { perPage: 100, page: nextPage }
      if (categoryId) params.categoryId = categoryId
      if (searchQuery) params.search = searchQuery
      if (barcodeInput) params.barcode = barcodeInput
      if (showroomId) params.showroomId = showroomId
      const res = await getPosProducts(params)
      if (seq !== requestSeq.current) return
      const pageData = normaliseProductsPage(res.data)
      setProducts((prev) => (nextPage === 1 ? pageData.products : [...prev, ...pageData.products]))
      setTotal(pageData.total)
      setPage(nextPage)
      setInventoryManagement(pageData.inventoryManagement)
    } catch (err: any) {
      if (seq !== requestSeq.current) return
      // Keep showing whatever is already loaded (the true cached set);
      // classify honestly — a server 500 is not "offline".
      setError(classifyLoadError(err, typeof navigator === 'undefined' || navigator.onLine))
    } finally {
      if (seq === requestSeq.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [categoryId, searchQuery, barcodeInput, showroomId])

  // Debounce keystroke search; category/showroom changes ride the same
  // timer (300ms is imperceptible, one request instead of one per key).
  useEffect(() => {
    const t = setTimeout(() => { fetchProducts(1) }, 300)
    return () => clearTimeout(t)
  }, [fetchProducts])

  const openStockLookup = (target: StockLookupTarget) => {
    setStockTarget(target)
    setStockLookupOpen(true)
  }

  const handleProductClick = (product: any) => {
    if (product.type === 'variable' && product.variants && product.variants.length > 0) {
      setSelectedProduct(product)
      setVariantModalOpen(true)
      return
    }

    // Block adding if completely out of stock everywhere
    const available = product._showroomAvailable ?? product.managedStockQuantity ?? 0
    const networkAvailable = product._networkAvailable ?? product.managedStockQuantity ?? 0
    if (available <= 0 && networkAvailable <= 0) {
      toast.error(`"${product.name}" is completely out of stock`)
      return
    }

    const price = Number(product.salePrice || product.basePrice || 0)
    if (!price) {
      toast.error(`"${product.name}" has no price set — set a price before selling it.`)
      return
    }
    const imgUrl = productImageUrl(product)
    addItem({
      productId: product.id,
      name: product.name,
      sku: product.sku || undefined,
      price,
      quantity: 1,
      image: imgUrl,
      imageVersion: product.updatedAt,
    })
  }

  const handleAddVariant = (variant: any, variantName: string) => {
    // Block adding variant if completely out of stock everywhere
    const available = variant._showroomAvailable ?? variant.managedStockQuantity ?? 0
    const networkAvailable = variant._networkAvailable ?? variant.managedStockQuantity ?? 0
    if (available <= 0 && networkAvailable <= 0) {
      toast.error(`"${variantName}" is completely out of stock`)
      return
    }

    const price = Number(variant.salePrice || variant.price || 0)
    if (!selectedProduct) return
    if (!price) {
      toast.error(`"${variantName}" has no price set — set a price before selling it.`)
      return
    }
    const imgUrl = variantImageUrl(variant, selectedProduct)
    addItem({
      productId: selectedProduct.id,
      variantId: variant.id,
      name: `${selectedProduct.name} (${variantName})`,
      sku: variant.sku || selectedProduct.sku || undefined,
      price,
      quantity: 1,
      image: imgUrl,
      imageVersion: variant.updatedAt || selectedProduct.updatedAt,
    })
  }

  const getProductPriceNode = (p: any) => {
    if (p.type === 'variable' && p.variants && p.variants.length > 0) {
      const salePrices = p.variants
        .map((v: any) => Number(v.salePrice || v.price || 0))
        .filter((pr: number) => pr > 0)
      if (salePrices.length > 0) {
        const minPrice = Math.min(...salePrices)
        const maxPrice = Math.max(...salePrices)
        const displaySale = minPrice === maxPrice
          ? `৳${minPrice.toLocaleString()}`
          : `৳${minPrice.toLocaleString()} – ৳${maxPrice.toLocaleString()}`
        return <span className="text-xs font-black text-emerald-600">{displaySale}</span>
      }
    }
    const salePrice = Number(p.salePrice || 0)
    const basePrice = Number(p.basePrice || 0)
    const hasDiscount = salePrice > 0 && basePrice > salePrice
    const displayPrice = salePrice > 0 ? salePrice : basePrice
    return (
      <span className="flex flex-col items-center gap-0.5">
        {hasDiscount && (
          <span className="text-[10px] font-semibold text-slate-400 line-through leading-none">
            ৳{basePrice.toLocaleString()}
          </span>
        )}
        <span className="text-xs font-black text-emerald-600 leading-none">
          ৳{displayPrice.toLocaleString()}
        </span>
      </span>
    )
  }

  if (loading) {
    return (
      <div className="grid grid-cols-2 gap-2 p-3 sm:gap-3 sm:p-4 min-[480px]:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 animate-pulse">
        {Array.from({ length: 12 }).map((_, idx) => (
          <div key={idx} className="flex flex-col items-center rounded bg-white p-4 border border-slate-100 shadow-xs">
            <div className="mb-3 w-full aspect-square max-w-[96px] rounded-[4px] bg-slate-100" />
            <div className="h-3 w-16 rounded bg-slate-100" />
            <div className="mt-2 h-4 w-12 rounded bg-slate-100" />
          </div>
        ))}
      </div>
    )
  }

  if (products.length === 0) {
    // No cached data — show error state with retry, or empty state
    if (error) {
      return (
        <div className="flex flex-col items-center justify-center py-20 px-6 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-rose-50 text-rose-400 mb-4 border border-rose-200/60">
            <WifiOff size={28} className="opacity-60" />
          </div>
          <h3 className="text-base font-bold text-slate-700">Unable to load products</h3>
          <p className="mt-1 text-sm text-slate-400 max-w-xs" role="alert">
            {loadErrorMessage(error, 0)}
          </p>
          <button
            onClick={() => fetchProducts(1)}
            className="mt-5 inline-flex items-center gap-2 rounded-[4px] bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 active:scale-95 transition-all"
          >
            <RefreshCw size={16} />
            Retry
          </button>
        </div>
      )
    }

    return (
      <div className="flex flex-col items-center justify-center py-20 px-6 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-slate-100 text-slate-400 mb-4 border border-slate-200/60">
          <Search size={28} className="opacity-60" />
        </div>
        <h3 className="text-base font-bold text-slate-700">No products found</h3>
        <p className="mt-1 text-sm text-slate-400 max-w-xs">
          Try adjusting your search criteria, scanning a different barcode, or selecting another category.
        </p>
      </div>
    )
  }

  return (
    <>
      {error && (
        <div className="mx-4 mt-4 flex items-center gap-3 rounded-[4px] border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
          <WifiOff size={16} className="shrink-0 text-amber-500" />
          <span className="text-amber-800" role="alert">
            {loadErrorMessage(error, products.length)}{' '}
            <button onClick={() => fetchProducts(1)} className="ml-1 font-semibold underline hover:text-amber-900">
              Retry
            </button>
          </span>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 p-3 sm:gap-3 sm:p-4 min-[480px]:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        {products.map((p: any) => {
          const imgUrl = productImageUrl(p)
          const isVariable = p.type === 'variable' && p.variants && p.variants.length > 0
          
          return (
            <button
              key={p.id}
              onClick={() => handleProductClick(p)}
              className="group relative flex flex-col items-stretch overflow-hidden rounded bg-white border border-slate-100 shadow-xs hover:border-emerald-500/30 hover:shadow-md hover:-translate-y-0.5 active:scale-[0.98] transition-all duration-200 cursor-pointer pb-3.5"
            >
              {/* Type Indicator Tag */}
              {isVariable && (
                <div className="absolute left-2.5 top-2.5 z-10 flex items-center gap-1 rounded-[4px] bg-emerald-50 px-1.5 py-0.5 text-[9px] font-black text-emerald-700 border border-emerald-100/80 shadow-xs">
                  <Layers size={10} />
                  <span>Variable</span>
                </div>
              )}

              {/* Hover Action Badge */}
              <div className="absolute right-2.5 top-2.5 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500 text-slate-950 opacity-0 group-hover:opacity-100 transition-opacity shadow-sm">
                <Plus size={14} />
              </div>

              {/* Product Image or Fallback - Edge-to-edge full width */}
              <div className="w-full aspect-square bg-slate-50 overflow-hidden relative flex items-center justify-center border-b border-slate-100">
                <SafeImage
                  src={imgUrl}
                  alt={p.name}
                  className="h-full w-full object-cover"
                  resizeWidth={320}
                  resizeHeight={320}
                  version={p.updatedAt}
                />
              </div>

              {/* Product Meta padding */}
              <div className="px-2 pt-2 pb-1 sm:px-3 flex flex-col items-center flex-1">
                <p className="line-clamp-2 text-center text-xs font-bold text-slate-700 group-hover:text-slate-900 transition-colors min-h-[2rem]">
                  {p.name}
                </p>
                <div className="mt-1.5 flex flex-col items-center">
                  {getProductPriceNode(p)}
                </div>
              </div>

              {showroomId && (
                <div className="mt-1.5" onClick={(e) => e.stopPropagation()}>
                  <StockIndicator
                    stock={p._showroomStock ?? 0}
                    available={p._showroomAvailable ?? 0}
                    lowStockQty={p.lowStockQty}
                    showCount={true}
                    onClick={
                      // A variable product has no single stock line to move:
                      // the lookup must name a variant, so it only exists in
                      // the variant list. Simple products are one stock line.
                      inventoryManagement && p.type !== 'variable'
                        ? () => openStockLookup({ productId: p.id, name: p.name })
                        : undefined
                    }
                  />
                </div>
              )}
            </button>
          )
        })}
      </div>

      {products.length < total && (
        <div className="flex justify-center px-4 pb-4">
          <button
            onClick={() => fetchProducts(page + 1)}
            disabled={loadingMore}
            className="rounded-[4px] bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
          >
            {loadingMore ? 'Loading...' : 'Load more products'}
          </button>
        </div>
      )}

      <VariantModal
        open={variantModalOpen}
        onOpenChange={setVariantModalOpen}
        product={selectedProduct}
        onAdd={handleAddVariant}
        allowStockLookup={inventoryManagement}
        onSeeWhere={(variant, variantName) => {
          if (!selectedProduct) return
          openStockLookup({
            productId: selectedProduct.id,
            variantId: variant.id,
            name: selectedProduct.name,
            variantName,
          })
          // One modal at a time: hand off to the locations modal. Close is
          // deferred so Radix finishes its pointer-down-outside pass first.
          setTimeout(() => setVariantModalOpen(false), 0)
        }}
      />

      <StockLocationsModal
        open={stockLookupOpen}
        onOpenChange={setStockLookupOpen}
        target={stockTarget}
      />
    </>
  )
}
