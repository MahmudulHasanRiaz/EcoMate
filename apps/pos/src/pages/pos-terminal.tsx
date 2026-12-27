import { useState, useRef, useEffect } from 'react'
import { CategorySidebar } from '../components/category-sidebar'
import { ProductGrid } from '../components/product-grid'
import { SearchBar } from '../components/search-bar'
import { CartPanel } from '../components/cart-panel'
import { CashierDashboard } from '../components/cashier-dashboard'
import { SalesAnalytics } from '../components/sales-analytics'
import { useSessionStore } from '../stores/session-store'
import { useCartStore } from '../stores/cart-store'
import { getPosProducts, getPosBranding } from '../api/client'
import { VariantModal } from '../components/variant-modal'
import { BrandMark } from '../components/brand-mark'
import { LanguageSwitch } from '../lib/language'
import { toast } from 'sonner'
import { LogOut, ShoppingCart, User, Wifi, Menu, X, BarChart3, ChevronRight, Store, PieChart } from 'lucide-react'
import { productImageUrl, variantImageUrl, resolveImageUrl } from '../lib/media'
import { normaliseProductsPage, cashierDisplayName, classifyLoadError } from '../lib/pos-contract'

interface Props { onCloseSession: () => void }

export function PosTerminalPage({ onCloseSession }: Props) {
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [isCartOpen, setIsCartOpen] = useState(false)
  const [isSidebarOpen, setIsSidebarOpen] = useState(false)
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(true)
  const [isDashboardOpen, setIsDashboardOpen] = useState(false)
  const [isAnalyticsOpen, setIsAnalyticsOpen] = useState(false)
  const [isProfileOpen, setIsProfileOpen] = useState(false)
  const profileRef = useRef<HTMLDivElement>(null)
  
  // States for parent-level exact-match variant modal triggering
  const [selectedProduct, setSelectedProduct] = useState<any | null>(null)
  const [variantModalOpen, setVariantModalOpen] = useState(false)
  
  const { showroomName, showroomId, cashierName, identityName } = useSessionStore()
  const cashierLabel = cashierDisplayName(cashierName, identityName)
  const { items } = useCartStore()
  const [brandFavicon, setBrandFavicon] = useState<string | undefined>(undefined)
  // Real connectivity (was a hardcoded "Online" pill): stock validation,
  // lookups and checkout all degrade or fail offline, so say so honestly.
  const [online, setOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  )
  useEffect(() => {
    const goOnline = () => setOnline(true)
    const goOffline = () => setOnline(false)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])

  // Store favicon for the header brand mark (public branding endpoint;
  // same priority as index.html: storefront first, then admin).
  useEffect(() => {
    let alive = true
    getPosBranding()
      .then((b) => {
        if (!alive) return
        setBrandFavicon(resolveImageUrl(b.storefrontFavicon || b.adminFavicon) ?? undefined)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  // Escape closes the topmost drawer/popover.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (isProfileOpen) setIsProfileOpen(false)
      else if (isCartOpen) setIsCartOpen(false)
      else if (isSidebarOpen) setIsSidebarOpen(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [isProfileOpen, isCartOpen, isSidebarOpen])

  // Close profile popover on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) {
        setIsProfileOpen(false)
      }
    }
    if (isProfileOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isProfileOpen])

  const handleSearchSubmit = async () => {
    const query = searchQuery.trim()
    if (!query) return

    try {
      // Query POS products with the query string as a barcode/SKU parameter
      const res = await getPosProducts({ barcode: query })
      const products = normaliseProductsPage(res.data).products
      
      if (products.length > 0) {
        const product = products[0]
        
        // 1. Check if the product has type "variable"
        if (product.type === 'variable' && product.variants && product.variants.length > 0) {
          // Verify if one of the variants has this exact SKU
          const matchingVariant = product.variants.find((v: any) => v.sku === query)
          if (matchingVariant) {
            const variantName = matchingVariant.attributeValues
              ?.map((av: any) => av.attributeValue?.value)
              .join(' / ') || matchingVariant.sku

            // Block if completely out of stock everywhere
            const vAvail = matchingVariant._showroomAvailable ?? matchingVariant.managedStockQuantity ?? 0
            const vNetAvail = matchingVariant._networkAvailable ?? matchingVariant.managedStockQuantity ?? 0
            if (vAvail <= 0 && vNetAvail <= 0) {
              toast.error(`"${product.name} (${variantName})" is completely out of stock`)
              setSearchQuery('')
              return
            }

            const price = Number(matchingVariant.salePrice || matchingVariant.price || 0)
            if (price) {
              const imgUrl = variantImageUrl(matchingVariant, product)
              
              useCartStore.getState().addItem({
                productId: product.id,
                variantId: matchingVariant.id,
                name: `${product.name} (${variantName})`,
                sku: matchingVariant.sku,
                price,
                quantity: 1,
                image: imgUrl,
                imageVersion: matchingVariant.updatedAt || product.updatedAt,
              })
              setSearchQuery('')
              toast.success(`Added ${product.name} (${variantName})`)
              return
            }
          }
          
          // Ambiguous variant search (matches parent SKU or name but no direct variant SKU)
          setSelectedProduct(product)
          setVariantModalOpen(true)
          setSearchQuery('')
          return
        }

        // 2. Simple product add directly
        const avail = product._showroomAvailable ?? product.managedStockQuantity ?? 0
        const netAvail = product._networkAvailable ?? product.managedStockQuantity ?? 0
        if (avail <= 0 && netAvail <= 0) {
          toast.error(`"${product.name}" is completely out of stock`)
          setSearchQuery('')
          return
        }

        const price = Number(product.salePrice || product.basePrice || 0)
        if (price) {
          const imgUrl = productImageUrl(product)
          
          useCartStore.getState().addItem({
            productId: product.id,
            name: product.name,
            sku: product.sku || undefined,
            price,
            quantity: 1,
            image: imgUrl,
            imageVersion: product.updatedAt,
          })
          setSearchQuery('')
          toast.success(`Added ${product.name}`)
        }
      } else {
        toast.error(`No product found for Barcode/SKU: ${query}`)
      }
    } catch (err) {
      const kind = classifyLoadError(err, navigator.onLine)
      toast.error(
        kind === 'offline'
          ? 'You are offline — barcode lookup unavailable'
          : kind === 'permission'
            ? 'This account does not have permission to load POS products'
            : 'Barcode lookup failed — server error, retry',
      )
    }
  }

  const handleAddVariant = (variant: any, variantName: string) => {
    const price = Number(variant.salePrice || variant.price || 0)
    if (!price || !selectedProduct) return
    const imgUrl = variantImageUrl(variant, selectedProduct)
    
    useCartStore.getState().addItem({
      productId: selectedProduct.id,
      variantId: variant.id,
      name: `${selectedProduct.name} (${variantName})`,
      sku: variant.sku || selectedProduct.sku || undefined,
      price,
      quantity: 1,
      image: imgUrl,
      imageVersion: variant.updatedAt || selectedProduct.updatedAt,
    })
    toast.success(`Added ${selectedProduct.name} (${variantName})`)
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-slate-50 text-slate-800 antialiased">
      {/* Top Header */}
      <header className="sticky top-0 z-40 flex items-center justify-between border-b border-slate-200/80 bg-white/80 gap-2 px-3 py-2 backdrop-blur-md sm:px-4 md:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <button 
            onClick={() => {
              if (window.innerWidth < 768) {
                setIsSidebarOpen(!isSidebarOpen)
              } else {
                setIsSidebarCollapsed(!isSidebarCollapsed)
              }
            }}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 transition cursor-pointer"
            title="Toggle Categories"
          >
            {isSidebarOpen || !isSidebarCollapsed ? <X size={20} /> : <Menu size={20} />}
          </button>
          
          <BrandMark name={showroomName} faviconUrl={brandFavicon} />
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* Connection Status */}
          <div className="flex items-center gap-1.5 rounded-full bg-slate-100 px-2 py-1.5 sm:px-3 text-[11px] font-bold text-slate-600 transition">
            <Wifi size={12} className={online ? 'text-emerald-500' : 'text-rose-500'} />
            <span className="hidden sm:inline">{online ? 'Online Terminal' : 'Offline — sales unavailable'}</span>
          </div>

          <div className="hidden h-4 w-px bg-slate-200 sm:block" />

          {/* Dashboard Button */}
          <button
            onClick={() => setIsDashboardOpen(true)}
            title="Session Dashboard"
            className="flex h-10 w-10 items-center justify-center rounded-xl sm:h-9 sm:w-9 bg-slate-100 text-slate-500 border border-slate-200 hover:bg-emerald-50 hover:text-emerald-600 hover:border-emerald-200 transition cursor-pointer"
          >
            <BarChart3 size={15} />
          </button>

          {/* Sales Analytics Button */}
          <button
            onClick={() => setIsAnalyticsOpen(true)}
            title="Sales Analytics"
            className="flex h-10 w-10 items-center justify-center rounded-xl sm:h-9 sm:w-9 bg-slate-100 text-slate-500 border border-slate-200 hover:bg-emerald-50 hover:text-emerald-600 hover:border-emerald-200 transition cursor-pointer"
          >
            <PieChart size={15} />
          </button>

          {/* User Profile Popover */}
          <div className="relative" ref={profileRef}>
            <button
              onClick={() => setIsProfileOpen((v) => !v)}
              title="Cashier Profile"
              className="flex h-10 items-center gap-2 rounded-xl sm:h-9 bg-slate-100 border border-slate-200 pl-1.5 pr-2.5 text-slate-600 hover:bg-slate-200 transition cursor-pointer"
            >
              <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-emerald-500 text-white font-black text-[11px] shadow-sm">
                <User size={12} />
              </div>
              <span className="hidden text-xs font-bold lg:block max-w-[80px] truncate">{cashierLabel}</span>
            </button>

            {/* Popover Dropdown */}
            {isProfileOpen && (
              <div className="absolute right-0 top-full mt-2 w-[min(15rem,calc(100vw-24px))] rounded-2xl border border-slate-200 bg-white shadow-xl z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                {/* Profile Header */}
                <div className="px-4 py-3.5 bg-gradient-to-br from-slate-50 to-emerald-50 border-b border-slate-100">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white font-black text-base shadow-sm">
                      <User size={14} />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900 truncate">{cashierLabel}</p>
                      <div className="flex items-center gap-1 mt-0.5">
                        <Store size={10} className="text-slate-400 shrink-0" />
                        <p className="text-[11px] text-slate-500 truncate" data-no-translate>{showroomName}</p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Actions */}
                <div className="p-2">
                  <button
                    onClick={() => { setIsProfileOpen(false); setIsDashboardOpen(true) }}
                    className="flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition cursor-pointer"
                  >
                    <span className="flex items-center gap-2"><BarChart3 size={14} className="text-emerald-500" /> Session Dashboard</span>
                    <ChevronRight size={13} className="text-slate-300" />
                  </button>
                  <div className="px-1 py-1"><LanguageSwitch /></div>
                  <div className="my-1 border-t border-slate-100" />
                  <button
                    onClick={() => { setIsProfileOpen(false); onCloseSession() }}
                    className="flex w-full items-center gap-2 rounded-xl px-3 py-2.5 text-xs font-semibold text-orange-600 hover:bg-orange-50 transition cursor-pointer"
                  >
                    <LogOut size={14} />
                    <span>Close Session</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Terminal Body */}
      <div className="flex flex-1 overflow-hidden relative">
        
        {/* Category Sidebar: Slide-out on Mobile, Collapsible on Desktop */}
        <aside className={`
          absolute inset-y-0 left-0 z-30 bg-white border-r border-slate-200/80 transform transition-all duration-355 ease-in-out md:relative md:translate-x-0
          ${isSidebarOpen ? 'translate-x-0 w-[min(16rem,85vw)]' : '-translate-x-full'}
          ${isSidebarCollapsed ? 'md:w-0 md:opacity-0 md:pointer-events-none md:border-r-0' : 'md:w-64 md:opacity-100'}
        `}>
          <CategorySidebar 
            selectedCategoryId={selectedCategory} 
            onSelectCategory={(id) => {
              setSelectedCategory(id)
              setIsSidebarOpen(false) // auto close on mobile select
            }} 
          />
        </aside>

        {/* Backdrop for mobile sidebar */}
        {isSidebarOpen && (
          <div 
            onClick={() => setIsSidebarOpen(false)}
            className="absolute inset-0 z-20 bg-slate-900/20 backdrop-blur-xs md:hidden"
          />
        )}

        {/* Central area: Search & Grid */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-slate-50/50">
          {/* Sticky Search bar row */}
          <div className="border-b border-slate-200/60 bg-white/70 px-3 py-2.5 sm:px-4 md:px-6 backdrop-blur-xs md:px-6">
            <SearchBar
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              onSearchSubmit={handleSearchSubmit}
            />
          </div>

          {/* Product grid viewport */}
          <div className="flex-1 overflow-y-auto pb-24 md:pb-0">
            <ProductGrid
              categoryId={selectedCategory}
              searchQuery={searchQuery}
              barcodeInput=""
              onBarcodeSubmit={() => {}}
              showroomId={showroomId}
            />
          </div>
        </main>

        {/* Cart Panel: Slide-out Drawer on Mobile, Fixed Panel on Desktop */}
        <aside className={`
          absolute inset-y-0 right-0 z-30 w-full sm:max-w-md bg-white border-l border-slate-200/80 transform transition-transform duration-300 ease-in-out md:relative md:translate-x-0 md:w-96 md:shrink-0
          ${isCartOpen ? 'translate-x-0' : 'translate-x-full'}
        `}>
          <CartPanel onCloseSession={onCloseSession} isMobileDrawer={true} onCloseDrawer={() => setIsCartOpen(false)} />
        </aside>

        {/* Backdrop for mobile cart */}
        {isCartOpen && (
          <div 
            onClick={() => setIsCartOpen(false)}
            className="absolute inset-0 z-20 bg-slate-900/20 backdrop-blur-xs md:hidden"
          />
        )}
      </div>

      {/* Floating Action Button (FAB) for Cart on Mobile */}
      {!isCartOpen && (
      <button
        onClick={() => setIsCartOpen(true)}
        aria-label="Open cart"
        className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-40 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500 text-slate-950 shadow-xl border border-emerald-400 hover:bg-emerald-400 hover:scale-105 active:scale-95 transition-all md:hidden cursor-pointer"
      >
        <div className="relative">
          <ShoppingCart size={22} />
          {items.length > 0 && (
            <span className="absolute -right-2.5 -top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-rose-500 text-[10px] font-black text-white border-2 border-slate-950 animate-bounce">
              {items.length}
            </span>
          )}
        </div>
      </button>
      )}

      {/* Variant selection modal for exact match lookup triggers */}
      <VariantModal 
        open={variantModalOpen}
        onOpenChange={setVariantModalOpen}
        product={selectedProduct}
        onAdd={handleAddVariant}
      />

      {/* Cashier Session Dashboard */}
      <CashierDashboard
        open={isDashboardOpen}
        onOpenChange={setIsDashboardOpen}
      />

      {/* POS Sales Analytics (full-screen view) */}
      <SalesAnalytics
        open={isAnalyticsOpen}
        onOpenChange={setIsAnalyticsOpen}
      />
    </div>
  )
}
