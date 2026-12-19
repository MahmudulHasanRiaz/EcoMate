"use client";

import React, { useMemo, useState, useEffect, useTransition } from 'react';
import { ChevronRight, Filter, ChevronDown, LayoutGrid, List, Search, X, Loader2, AlertCircle, Plus, Minus } from 'lucide-react';
import ProductCard from '@/components/ProductCard';
import { useRouter, useSearchParams } from 'next/navigation';
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { getProductCards } from '@/lib/api/products';
import { useInfiniteScroll } from '@/lib/hooks/useInfiniteScroll';
import { trackSearch, normalizeSearchQuery } from '@/lib/tracking';
import { useAuth } from '@/context/AuthContext';
import type { ProductCardData, Category } from '@/lib/types';

/** One global facet entry (brand or tag) as fetched server-side. */
export interface ArchiveFacetOption {
  name: string;
  slug: string;
}

export interface ArchivePageClientProps {
  initialItems: ProductCardData[];
  initialCursor: string | null;
  initialHasMore: boolean;
  initialTotal?: number;
  categories: Category[];
  /**
   * Global brand/tag facet lists from the server (PLP scale round).
   * Optional: when absent or empty (older page payload, facet fetch
   * failed), the sidebar falls back to deriving options from the loaded
   * items — the pre-facet behaviour — so the page never breaks.
   */
  brandFacets?: ArchiveFacetOption[];
  tagFacets?: ArchiveFacetOption[];
  filters: { search?: string; category?: string; categoryId?: string; tag?: string; brand?: string; minPrice?: string; maxPrice?: string; sort?: string; page?: string };
  hasStock?: boolean;
}

const PAGE_SIZE = 24;

/** The archive's long-standing name→slug derivation for facet values. */
function slugifyFacetValue(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

function SkeletonCard() {
  return (
    <div className="bg-gray-100 rounded-lg animate-pulse aspect-square" />
  );
}

/** On-page search box — commit-only; typing never fires tracking. */
function SearchBox({
  value,
  onChange,
  onSubmit,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  className?: string;
}) {
  return (
    <form
      role="search"
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <div className="relative flex items-center h-9 rounded-lg border border-gray-200 bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition-[border-color,box-shadow] duration-150 focus-within:border-brand-blue/60 focus-within:ring-2 focus-within:ring-brand-blue/10 hover:border-gray-300">
        <Search size={15} className="absolute left-3 text-gray-400 pointer-events-none" aria-hidden="true" />
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label="Search products"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search products…"
          className="w-full h-full pl-9 pr-9 bg-transparent outline-none text-[13px] text-gray-700 placeholder:text-gray-400 border-none focus:ring-0"
        />
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            aria-label="Clear search"
            className="absolute right-1.5 p-1.5 text-gray-400 hover:text-gray-600 transition-colors rounded-[4px] hover:bg-gray-50"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </form>
  );
}

function buildCategoryTree(categories: Category[]) {
  if (!Array.isArray(categories)) return [];
  const map = new Map<string, Category & { children: any[] }>();
  categories.forEach(c => map.set(c.id, { ...c, children: [] }));
  const roots: any[] = [];
  categories.forEach(c => {
    if (c.parentId && map.has(c.parentId)) {
      map.get(c.parentId)!.children.push(map.get(c.id));
    } else {
      roots.push(map.get(c.id));
    }
  });
  return roots;
}

function hasSelectedDescendant(category: any, selectedSlug: string | null): boolean {
  if (!selectedSlug) return false;
  if (category.slug === selectedSlug) return true;
  if (category.children?.length > 0) {
    return category.children.some((child: any) => hasSelectedDescendant(child, selectedSlug));
  }
  return false;
}

function CategoryNode({ category, selectedSlug, onSelect, depth = 0 }: { category: any; selectedSlug: string | null; onSelect: (slug: string) => void; depth?: number }) {
  const isSelected = selectedSlug === category.slug;
  const hasChildren = category.children?.length > 0;
  
  const containsSelected = React.useMemo(() => {
    return hasSelectedDescendant(category, selectedSlug);
  }, [category, selectedSlug]);

  const [isExpanded, setIsExpanded] = React.useState(containsSelected);

  React.useEffect(() => {
    if (containsSelected) {
      setIsExpanded(true);
    }
  }, [containsSelected]);

  const handleSelect = () => {
    onSelect(category.slug);
    if (hasChildren) {
      setIsExpanded(true);
    }
  };

  const isLevel1 = depth === 0;

  return (
    <div className="flex flex-col">
      <div 
        onClick={handleSelect}
        className={`flex items-center justify-between py-1.5 px-2 rounded-lg transition-all duration-200 cursor-pointer group ${
          isSelected 
            ? 'bg-brand-blue/5 text-brand-blue font-semibold border-l-2 border-brand-blue rounded-l-none' 
            : 'text-gray-650 hover:text-gray-900 hover:bg-gray-50/80'
        }`}
      >
        <div className="flex items-center gap-2 flex-1 min-w-0">
          {/* Chevron (only for items with children) */}
          {hasChildren ? (
            <button 
              type="button"
              onClick={(e) => {
                e.stopPropagation(); // prevent triggering category selection
                setIsExpanded(!isExpanded);
              }}
              className="w-4 h-4 flex items-center justify-center rounded hover:bg-gray-100 transition-colors text-gray-400 hover:text-gray-700 shrink-0"
              aria-label={isExpanded ? "Collapse" : "Expand"}
            >
              <ChevronRight 
                size={12} 
                className={`transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`} 
                strokeWidth={2.5}
              />
            </button>
          ) : (
            // Spacer to align with chevroned items
            <div className="w-4 h-4 shrink-0" />
          )}

          {/* Checkbox (only for Level 1 categories) */}
          {isLevel1 && (
            <div className="relative flex items-center justify-center shrink-0">
              <div className={`w-[15px] h-[15px] border rounded transition-all ${
                isSelected 
                  ? 'border-brand-blue bg-brand-blue' 
                  : 'border-gray-300 group-hover:border-gray-400 bg-white'
              }`}>
                {isSelected && (
                  <svg className="w-full h-full text-white p-0.5" viewBox="0 0 14 14" fill="none">
                    <path d="M2.5 7.5L5.5 10.5L11.5 3.5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                )}
              </div>
            </div>
          )}

          {/* Category Name */}
          <span className={`text-[13px] select-none truncate ${
            isSelected ? 'font-semibold text-brand-blue' : 'font-medium'
          }`}>
            {category.name}
          </span>
        </div>

        {/* Product Count Badge */}
        {category._count?.products !== undefined && (
          <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0 min-w-[20px] text-center ${
            isSelected 
              ? 'bg-brand-blue/10 text-brand-blue' 
              : 'bg-gray-100 text-gray-500'
          }`}>
            {category._count.products}
          </span>
        )}
      </div>

      {/* Subcategories (children) */}
      {hasChildren && isExpanded && (
        <div className="flex flex-col mt-0.5 border-l border-brand-blue/20 ml-[9px] pl-2">
          {category.children.map((child: any) => (
            <CategoryNode 
              key={child.id} 
              category={child} 
              selectedSlug={selectedSlug} 
              onSelect={onSelect} 
              depth={depth + 1} 
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default function ArchivePageClient({
  initialItems,
  initialCursor,
  initialHasMore,
  initialTotal,
  categories,
  brandFacets,
  tagFacets,
  filters,
  hasStock,
}: ArchivePageClientProps) {
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSearch = filters.search || '';
  const categoryFromId = filters.categoryId
    ? categories.find(c => c.id === filters.categoryId)?.slug || null
    : null;
  const initialCategory = categoryFromId || filters.category || '';
  const initialTag = filters.tag || '';
  const initialMinPrice = filters.minPrice || '';
  const initialMaxPrice = filters.maxPrice || '';
  const initialSort = filters.sort || 'default';

  const [searchQuery, setSearchQuery] = React.useState(initialSearch);
  const [selectedCategorySlug, setSelectedCategorySlug] = React.useState<string | null>(initialCategory || null);
  const [sortBy, setSortBy] = React.useState(initialSort);
  const [viewMode, setViewMode] = React.useState<'grid' | 'list'>('grid');
  const [isFilterOpen, setIsFilterOpen] = React.useState(false);
  // The filter rail is a fixed off-canvas drawer only below md; at md+
  // it is the always-visible sidebar. `inert` may therefore apply only
  // in the mobile + closed state — inert on the desktop sidebar would
  // disable the filters entirely. matchMedia mirrors the Tailwind md
  // breakpoint (768px); environments without matchMedia (jsdom) keep
  // the default false, i.e. never inert.
  const [isMobileViewport, setIsMobileViewport] = React.useState(false);
  React.useEffect(() => {
    if (typeof window === 'undefined' || !('matchMedia' in window)) return;
    const mq = window.matchMedia('(max-width: 767.98px)');
    const update = () => setIsMobileViewport(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  const [brandSearch, setBrandSearch] = React.useState('');
  const [tagSearch, setTagSearch] = React.useState('');
  const [priceMin, setPriceMin] = React.useState(initialMinPrice);
  const [priceMax, setPriceMax] = React.useState(initialMaxPrice);
  // Navigation pending state is owned by React's transition, not by a manual
  // flag: the old `navigating` useState was set on push and cleared only by an
  // effect on the `filters` object, so any navigation that did not deliver a
  // new filters object (e.g. pushing the unchanged URL) left the "Updating…"
  // overlay stuck forever. A transition always settles — with the new page,
  // or immediately when the navigation is a no-op — so it cannot stick.
  const [isPending, startTransition] = useTransition();
  const navigating = isPending;

  // REFETCH BUG FIX: every piece of filter UI state must re-sync when the
  // server delivers new filters for the SAME mounted component (same-route
  // navigation re-renders in place; correctness must not depend on the old
  // page-level remount key). Previously only searchQuery was synced;
  // selectedCategorySlug / sortBy / priceMin / priceMax stayed at their
  // mount-time values, and useInfiniteScroll kept the mount-time items.
  // Keyed on the serialized filter VALUES (stable across re-renders), so
  // local typing in the search/price boxes never triggers a spurious sync.
  const filterSignature = JSON.stringify(filters);
  useEffect(() => {
    setSearchQuery(filters.search || '');
    const categoryFromIdSync = filters.categoryId
      ? categories.find(c => c.id === filters.categoryId)?.slug || null
      : null;
    setSelectedCategorySlug(categoryFromIdSync || filters.category || null);
    setSortBy(filters.sort || 'default');
    setPriceMin(filters.minPrice || '');
    setPriceMax(filters.maxPrice || '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterSignature]);

  /**
   * COMMIT semantics for the on-page search box: a Search event fires ONLY on
   * an explicit commit (Enter / search button). Typing, autocomplete, filter,
   * sort and pagination changes never fire Search. trackSearch dedupes
   * accidental double-submissions via its event_id.
   */
  const commitSearch = (raw: string) => {
    const q = normalizeSearchQuery(raw);
    if (!q) return;
    trackSearch({
      query: q,
      currency: config?.currency?.code,
      email: user?.email,
      country: 'BD',
    });
    applyFilters({ search: q });
  };

  // NO ViewContent here: archive/category/search/grid listings are PASSIVE
  // product grids — rendered cards are not a content view (spec: category page
  // product grid → 0 ViewContent, strictly tested). Only a genuine product
  // content open (ProductDetailClient / ComboDetailClient / landing primary
  // product) fires the event.

  const { items, isLoading, hasMore, sentinelRef, error, retry, loadMore, requiresManualLoad } =
    useInfiniteScroll<ProductCardData>({
      initialItems,
      initialCursor,
      initialHasMore,
      pageSize: PAGE_SIZE,
      // A new filter signature = a new result set: the hook replaces its
      // accumulated items with the new server page instead of keeping the
      // mount-time list (the refetch bug).
      resetKey: `${filterSignature}|${hasStock ? 'stock' : ''}`,
      fetchPage: async (cursor, signal) => {
        // Sort comes from the URL filters (server truth), not the local
        // sortBy state — that state was mount-time stale whenever the sort
        // changed via navigation (back/forward, shared link, header nav).
        const effSort = filters.sort || 'default';
        const res = await getProductCards({
          isActive: true,
          hasStock: hasStock || undefined,
          search: filters.search || undefined,
          category: filters.category || undefined,
          categoryId: filters.categoryId || undefined,
          tagSlug: filters.tag || undefined,
          brandSlug: filters.brand || undefined,
          minPrice: filters.minPrice ? parseFloat(filters.minPrice) : undefined,
          maxPrice: filters.maxPrice ? parseFloat(filters.maxPrice) : undefined,
          sort:
            effSort === 'price-low' || effSort === 'price-high' ? 'basePrice'
            : effSort === 'newest' ? 'createdAt'
            : effSort === 'popularity' || effSort === 'best-selling' ? 'popularity'
            : effSort === 'featured' ? 'isFeatured'
            : undefined,
          order: effSort === 'price-low' ? 'asc' : (effSort === 'price-high' || effSort === 'newest' || effSort === 'popularity' || effSort === 'best-selling' || effSort === 'featured') ? 'desc' : undefined,
          perPage: PAGE_SIZE,
          cursor: cursor ?? undefined,
          signal,
        });
        return {
          items: res.data,
          nextCursor: res.meta.nextCursor ?? null,
          hasMore: res.meta.hasMore,
        };
      },
      getId: (p) => p.id,
    });

  // Facet options come from the SERVER-provided global lists (complete
  // on first render, no scrolling). The pre-facet derivation from loaded
  // infinite-scroll items remains ONLY as a fallback for when the server
  // list is absent/empty (facet fetch failed or an older page payload) —
  // it was incomplete until the visitor scrolled far enough, which at
  // catalog scale is a correctness bug, not just a perf one.
  const brandOptions = useMemo(() => {
    const facetNames = (brandFacets || [])
      .map((f) => f?.name)
      .filter((n): n is string => typeof n === 'string' && n !== '');
    if (facetNames.length > 0) {
      return Array.from(new Set(facetNames)).sort();
    }
    const set = new Set<string>();
    for (const p of items || []) {
      if (p?.brand?.name) {
        set.add(p.brand.name);
      }
    }
    return Array.from(set).sort();
  }, [brandFacets, items]);

  const tagOptions = useMemo(() => {
    const facetNames = (tagFacets || [])
      .map((f) => f?.name)
      .filter((n): n is string => typeof n === 'string' && n !== '');
    if (facetNames.length > 0) {
      return Array.from(new Set(facetNames)).sort();
    }
    const set = new Set<string>();
    for (const p of items || []) {
      if (!p) continue;
      for (const tag of p.tags || []) {
        if (typeof tag === 'string') set.add(tag);
      }
    }
    return Array.from(set).sort();
  }, [tagFacets, items]);

  const categoryTree = useMemo(() => buildCategoryTree(categories || []), [categories]);

  const selectedBrands = useMemo(() => {
    if (!filters.brand) return [];
    // Server facet list first: the selected brand may not be among the
    // loaded items at all (its products sit beyond the scrolled pages),
    // in which case the old item lookup left the checkbox unchecked
    // while the filter was active.
    const facet = (brandFacets || []).find(
      (f) => f?.slug && f.slug.toLowerCase() === filters.brand?.toLowerCase(),
    );
    if (facet?.name) return [facet.name];
    const match = items.find((p) => p.brand?.slug?.toLowerCase() === filters.brand?.toLowerCase());
    return match?.brand?.name ? [match.brand.name] : [];
  }, [filters.brand, brandFacets, items]);

  const selectedTags = useMemo(() => {
    if (!filters.tag) return [];
    return tagOptions.filter((t) => {
      const facet = (tagFacets || []).find((f) => f?.name === t);
      if (facet?.slug && facet.slug.toLowerCase() === filters.tag?.toLowerCase()) return true;
      return slugifyFacetValue(t) === filters.tag;
    });
  }, [filters.tag, tagOptions, tagFacets]);

  const visibleItems = useMemo(() => {
    return items || [];
  }, [items]);

  const applyFilters = (next: { search?: string; category?: string; tag?: string; brand?: string; minPrice?: string; maxPrice?: string; sort?: string }) => {
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    if (next.search !== undefined) {
      if (next.search) params.set('search', next.search);
      else params.delete('search');
    }
    if (next.category !== undefined) {
      if (next.category) params.set('category', next.category);
      else params.delete('category');
      params.delete('categoryId');
    }
    if (next.tag !== undefined) {
      if (next.tag) params.set('tag', next.tag);
      else params.delete('tag');
    }
    if (next.brand !== undefined) {
      if (next.brand) params.set('brand', next.brand);
      else params.delete('brand');
    }
    if (next.minPrice !== undefined) {
      if (next.minPrice) params.set('minPrice', next.minPrice);
      else params.delete('minPrice');
    }
    if (next.maxPrice !== undefined) {
      if (next.maxPrice) params.set('maxPrice', next.maxPrice);
      else params.delete('maxPrice');
    }
    if (next.sort !== undefined) {
      if (next.sort && next.sort !== 'default') params.set('sort', next.sort);
      else params.delete('sort');
    }
    const qs = params.toString();
    // Transition navigation (React 19 / Next 16 pattern): the current grid
    // stays mounted and interactive while the server round-trip runs, and
    // `isPending` drives the existing "Updating…" overlay. No full remount.
    startTransition(() => {
      router.push(`/products${qs ? `?${qs}` : ''}`);
    });
  };

  const toggleBrand = (brandName: string) => {
    // Slug resolution order: server facet list (authoritative, covers
    // brands whose products are not loaded), then a loaded item's brand,
    // then the name-derived slug — the last two are the pre-facet paths.
    const facet = (brandFacets || []).find(
      (f) => f?.name?.toLowerCase() === brandName.toLowerCase(),
    );
    const match = items.find((p) => p.brand?.name?.toLowerCase() === brandName.toLowerCase());
    const slug = facet?.slug || match?.brand?.slug;
    if (slug) {
      if (filters.brand === slug) {
        applyFilters({ brand: '' });
      } else {
        applyFilters({ brand: slug });
      }
    } else {
      const fallbackSlug = slugifyFacetValue(brandName);
      if (filters.brand === fallbackSlug) {
        applyFilters({ brand: '' });
      } else {
        applyFilters({ brand: fallbackSlug });
      }
    }
  };

  const toggleTag = (tagName: string) => {
    const facet = (tagFacets || []).find((f) => f?.name === tagName);
    const slug = facet?.slug || slugifyFacetValue(tagName);
    if (filters.tag === slug) {
      applyFilters({ tag: '' });
    } else {
      applyFilters({ tag: slug });
    }
  };

  const clearAll = () => {
    startTransition(() => {
      router.push('/products');
    });
  };

  const safeCategories = Array.isArray(categories) ? categories : [];
  const currentCategorySlug = selectedCategorySlug || filters.category || '';
  const currentCategory =
    safeCategories.find((c) => c.slug === currentCategorySlug)?.name ||
    safeCategories.find((c) => c.id === currentCategorySlug)?.name ||
    'Products';

  return (
    <div className="bg-white min-h-screen pb-20 font-sans">
      <div className="bg-gray-50/80 border-b border-gray-100 py-2.5 md:py-4">
        <div className="max-w-screen-xl mx-auto px-4">
          <nav className="flex items-center gap-1.5 text-[12px] md:text-[14px] text-gray-500 font-medium">
            <button onClick={() => router.push('/')} className="hover:text-brand-blue transition-colors">Home</button>
            <ChevronRight size={14} className="opacity-40" strokeWidth={2} />
            <h1 className="text-gray-900 font-bold truncate text-[13px] md:text-[16px] m-0">
              {filters.search ? `Search results for “${filters.search}”` : currentCategory}
            </h1>
          </nav>
          {filters.search && initialTotal !== undefined && (
            <p className="mt-0.5 md:mt-1 text-[11px] md:text-[12px] font-medium text-gray-500">
              {initialTotal} {initialTotal === 1 ? 'product' : 'products'} found
            </p>
          )}
        </div>
      </div>

      <div className="max-w-screen-xl mx-auto px-4 py-4 md:py-6">
        <div className="bg-white rounded-[4px] border border-gray-200 p-1.5 md:p-2 mb-4 md:mb-6 flex items-center justify-between gap-2 overflow-x-auto [&::-webkit-scrollbar]:hidden">
          <button onClick={() => setIsFilterOpen(true)} className="flex items-center gap-2 border border-brand-blue text-brand-blue px-4 py-1.5 md:py-2 rounded-[4px] font-medium text-[12px] md:text-[13px] uppercase hover:bg-brand-blue/5 transition-colors whitespace-nowrap">
            <Filter size={15} strokeWidth={2}/> FILTERS
          </button>
          <SearchBox
            className="hidden md:flex flex-1 max-w-md ml-2"
            value={searchQuery}
            onChange={setSearchQuery}
            onSubmit={() => commitSearch(searchQuery)}
          />
          <div className="flex items-center gap-2">
            <div className="relative flex-shrink-0">
              <select
                value={sortBy}
                aria-label="Sort products"
                onChange={(e) => {
                  const next = e.target.value;
                  setSortBy(next);
                  applyFilters({ sort: next });
                }}
                className="appearance-none bg-white border border-gray-200 rounded-[4px] px-3 py-1.5 md:px-4 md:py-2 pr-8 text-[12px] md:text-[13px] text-gray-600 outline-none focus:border-brand-blue transition-all cursor-pointer"
              >
                 <option value="default">Default Sorting</option>
                 <option value="popularity">Popularity</option>
                 <option value="best-selling">Best Selling</option>
                 <option value="price-low">Price: Low to High</option>
                 <option value="price-high">Price: High to Low</option>
                 <option value="newest">Newest Arrival</option>
                 <option value="featured">Featured</option>
              </select>
              <ChevronDown className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" size={14} />
            </div>
            <div className="hidden md:flex flex-shrink-0 items-center gap-1 bg-white border border-gray-200 p-0.5 rounded ml-1">
              <button onClick={() => setViewMode('grid')} className={`p-1.5 rounded transition-all ${viewMode === 'grid' ? 'bg-[#f5f5f5] text-gray-800' : 'text-gray-400 hover:text-gray-600'}`}><LayoutGrid size={16} /></button>
              <button onClick={() => setViewMode('list')} className={`p-1.5 rounded transition-all ${viewMode === 'list' ? 'bg-[#f5f5f5] text-gray-800' : 'text-gray-400 hover:text-gray-600'}`}><List size={16} /></button>
            </div>
          </div>
        </div>

        <SearchBox
          className="md:hidden mb-4"
          value={searchQuery}
          onChange={setSearchQuery}
          onSubmit={() => commitSearch(searchQuery)}
        />

        <div className="flex flex-col md:flex-row gap-6 md:gap-8">
          <aside inert={isMobileViewport && !isFilterOpen} className={`
            fixed inset-y-0 left-0 z-[100] w-80 max-w-[85vw] bg-white p-6 shadow-2xl transition-transform duration-300 ease-in-out
            md:relative md:inset-auto md:z-0 md:w-64 lg:w-[280px] md:p-0 md:bg-transparent md:shadow-none md:transform-none md:translate-x-0
            md:sticky md:top-24 md:max-h-[calc(100vh-8rem)] md:overflow-y-auto pr-2
            [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-gray-200 [&::-webkit-scrollbar-thumb]:rounded-full
            ${isFilterOpen ? 'translate-x-0' : '-translate-x-full'}
          `}>
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <h3 className="text-[16px] font-bold text-gray-800 uppercase tracking-widest">Filters</h3>
                <div className="flex items-center gap-4">
                  <button onClick={clearAll} className="text-[12px] font-bold text-gray-400 hover:text-brand-blue uppercase tracking-wider transition-colors">Clear All</button>
                  <button onClick={() => setIsFilterOpen(false)} className="md:hidden text-gray-400 hover:text-gray-800"><X size={20} /></button>
                </div>
              </div>

              <div className="bg-white border border-gray-100 md:rounded-[4px] shadow-[0_2px_12px_-4px_rgba(0,0,0,0.02)]">
                <div className="p-5 border-b border-gray-100">
                  <h4 className="text-[13px] font-bold text-gray-800 mb-4 uppercase tracking-wider flex items-center justify-between">
                    <span>Categories</span>
                    {selectedCategorySlug && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCategorySlug(null);
                          applyFilters({ category: '' });
                        }}
                        className="text-[11px] font-bold text-gray-400 hover:text-brand-blue normal-case transition-colors"
                      >
                        Clear all
                      </button>
                    )}
                  </h4>
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-2 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-gray-200 [&::-webkit-scrollbar-thumb]:rounded-full">
                    {categoryTree.map((cat) => (
                      <CategoryNode
                        key={cat.id}
                        category={cat}
                        selectedSlug={selectedCategorySlug}
                        onSelect={(slug) => {
                          setSelectedCategorySlug(slug);
                          applyFilters({ category: slug });
                        }}
                      />
                    ))}
                  </div>
                </div>

                <div className="p-5 border-b border-gray-100">
                  <h4 className="text-[13px] font-bold text-gray-800 mb-4 uppercase tracking-wider flex items-center justify-between">
                    Price Range <ChevronDown size={14} className="text-gray-400"/>
                  </h4>
                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <div className="flex-1 border border-gray-200 rounded-md py-2 px-3 flex items-center gap-1 bg-gray-50 focus-within:border-brand-blue focus-within:bg-white transition-colors">
                        <span className="text-gray-400 text-[13px] font-medium font-mono">{config.currency.symbol}</span>
                        <input
                          type="number"
                          value={priceMin}
                          onChange={(e) => setPriceMin(e.target.value)}
                          placeholder="Min"
                          className="w-full text-[13px] font-bold text-gray-800 outline-none bg-transparent"
                          min="0"
                        />
                      </div>
                      <span className="text-gray-300 font-bold flex-shrink-0">-</span>
                      <div className="flex-1 border border-gray-200 rounded-md py-2 px-3 flex items-center gap-1 bg-gray-50 focus-within:border-brand-blue focus-within:bg-white transition-colors">
                        <span className="text-gray-400 text-[13px] font-medium font-mono">{config.currency.symbol}</span>
                        <input
                          type="number"
                          value={priceMax}
                          onChange={(e) => setPriceMax(e.target.value)}
                          placeholder="Max"
                          className="w-full text-[13px] font-bold text-gray-800 outline-none bg-transparent"
                          min="0"
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => applyFilters({ minPrice: priceMin || undefined, maxPrice: priceMax || undefined })}
                        className="flex-1 bg-brand-blue text-white text-[12px] font-bold py-2 rounded-md hover:bg-brand-blue/90 transition-colors"
                      >
                        Apply
                      </button>
                      {(filters.minPrice || filters.maxPrice) && (
                        <button
                          onClick={() => { setPriceMin(''); setPriceMax(''); applyFilters({ minPrice: undefined, maxPrice: undefined }); }}
                          className="text-[11px] text-gray-500 hover:text-brand-blue underline"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {brandOptions.length > 0 && (
                  <div className="p-5 border-b border-gray-100">
                    <h4 className="text-[13px] font-bold text-gray-800 mb-4 uppercase tracking-wider flex items-center justify-between">
                      Brands <ChevronDown size={14} className="text-gray-400"/>
                    </h4>
                    <div className="relative mb-4">
                      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                      <input type="text" value={brandSearch} onChange={(e) => setBrandSearch(e.target.value)} placeholder="Search brands..." className="w-full bg-[#f8f9fa] border border-gray-100 rounded-md py-2 pl-8 pr-3 text-[12px] outline-none focus:border-brand-blue transition-colors" />
                    </div>
                    <div className="space-y-3 max-h-56 overflow-y-auto pr-2 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-gray-200 [&::-webkit-scrollbar-thumb]:rounded-full">
                      {brandOptions.filter((b) => b.toLowerCase().includes(brandSearch.toLowerCase())).map((brand) => (
                        <label key={brand} className="flex items-center justify-between cursor-pointer group">
                          <div className="flex items-center gap-3">
                            <div className="relative flex items-center justify-center">
                              <input
                                type="checkbox"
                                checked={selectedBrands.includes(brand)}
                                onChange={() => toggleBrand(brand)}
                                className="peer sr-only"
                              />
                              <div className="w-[18px] h-[18px] border border-gray-300 rounded-[4px] bg-white peer-checked:bg-brand-blue peer-checked:border-brand-blue transition-all"></div>
                              <svg className="absolute w-[10px] h-[10px] text-white opacity-0 peer-checked:opacity-100 pointer-events-none transition-opacity" viewBox="0 0 14 14" fill="none">
                                <path d="M2.5 7.5L5.5 10.5L11.5 3.5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
                              </svg>
                            </div>
                            <span className={`text-[13px] transition-colors ${selectedBrands.includes(brand) ? 'font-bold text-gray-900' : 'font-medium text-gray-600 group-hover:text-gray-900'}`}>
                              {brand}
                            </span>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {tagOptions.length > 0 && (
                  <div className="p-5">
                    <h4 className="text-[13px] font-bold text-gray-800 mb-4 uppercase tracking-wider flex items-center justify-between">
                      Tags <ChevronDown size={14} className="text-gray-400"/>
                    </h4>
                    <div className="relative mb-4">
                      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                      <input type="text" value={tagSearch} onChange={(e) => setTagSearch(e.target.value)} placeholder="Search tags..." className="w-full bg-[#f8f9fa] border border-gray-100 rounded-md py-2 pl-8 pr-3 text-[12px] outline-none focus:border-brand-blue transition-colors" />
                    </div>
                    <div className="space-y-3 max-h-56 overflow-y-auto pr-2 [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-gray-200 [&::-webkit-scrollbar-thumb]:rounded-full">
                      {tagOptions.filter((t) => t.toLowerCase().includes(tagSearch.toLowerCase())).map((tag) => (
                        <label key={tag} className="flex items-center justify-between cursor-pointer group">
                          <div className="flex items-center gap-3">
                            <div className="relative flex items-center justify-center">
                              <input
                                type="checkbox"
                                checked={selectedTags.includes(tag)}
                                onChange={() => toggleTag(tag)}
                                className="peer sr-only"
                              />
                              <div className="w-[18px] h-[18px] border border-gray-300 rounded-[4px] bg-white peer-checked:bg-brand-blue peer-checked:border-brand-blue transition-all"></div>
                              <svg className="absolute w-[10px] h-[10px] text-white opacity-0 peer-checked:opacity-100 pointer-events-none transition-opacity" viewBox="0 0 14 14" fill="none">
                                <path d="M2.5 7.5L5.5 10.5L11.5 3.5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
                              </svg>
                            </div>
                            <span className={`text-[13px] transition-colors ${selectedTags.includes(tag) ? 'font-bold text-gray-900' : 'font-medium text-gray-600 group-hover:text-gray-900'}`}>
                              {tag}
                            </span>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </aside>

          <main className="flex-1 relative" aria-busy={navigating || undefined}>
            {navigating && (
              <div className="absolute inset-0 bg-white/70 z-10 flex items-center justify-center rounded-lg">
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="w-6 h-6 animate-spin text-brand-blue" />
                  <span className="text-sm text-gray-500 font-medium">Updating…</span>
                </div>
              </div>
            )}
            {visibleItems.length === 0 && !isLoading ? (
              <div className="col-span-full py-20 text-center bg-white rounded-3xl border border-dashed border-gray-200">
                <div className="w-20 h-20 bg-gray-50 rounded-full flex items-center justify-center mx-auto mb-4 text-gray-300"><Search size={40} /></div>
                <h3 className="text-xl font-bold text-gray-800 mb-2">No Products Found</h3>
                <p className="text-gray-500">Try adjusting your filters or search criteria.</p>
                <button onClick={clearAll} className="mt-6 text-brand-blue font-bold uppercase text-[13px] hover:underline">Clear All Filters</button>
              </div>
            ) : (
              <div className={`grid gap-3 md:gap-4 ${viewMode === 'grid' ? 'grid-cols-2 lg:grid-cols-3' : 'grid-cols-1'}`}>
                {visibleItems.map((product, index) => (
                  // content-visibility:auto lets the browser skip layout/
                  // paint for off-screen cards in long infinite-scroll
                  // sessions (24 × N mounted cards) with zero visual or
                  // behavior change; contain-intrinsic-size:auto remembers
                  // each card's real height after its first render, so the
                  // scrollbar/scroll position stay stable. True windowing
                  // was rejected: it fights the cursor sentinel, URL cursor
                  // sync and scroll restoration for no extra user gain here.
                  <div
                    key={product.id}
                    data-plp-card
                    className="h-full [content-visibility:auto] [contain-intrinsic-size:auto_384px]"
                  >
                    <ProductCard product={product} index={index} />
                  </div>
                ))}
              </div>
            )}

            {isLoading && (
              <div className="grid gap-3 md:gap-4 grid-cols-2 lg:grid-cols-3 mt-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  <SkeletonCard key={`skel-${i}`} />
                ))}
              </div>
            )}

            {error && (
              <div className="mt-4 flex flex-col items-center gap-3 text-center">
                <AlertCircle className="w-8 h-8 text-red-500" />
                <p className="text-gray-700">Couldn&rsquo;t load more products.</p>
                <button onClick={retry} className="bg-brand-blue text-white px-5 py-2 rounded-lg font-bold text-sm hover:bg-brand-blue/90 transition-colors">
                  Retry
                </button>
              </div>
            )}

            {hasMore && !error && !isLoading && requiresManualLoad && (
              <div className="flex justify-center mt-6">
                <button onClick={loadMore} className="bg-white border border-brand-blue text-brand-blue px-6 py-2.5 rounded-lg font-bold text-sm hover:bg-brand-blue/5 transition-colors">
                  Load more
                </button>
              </div>
            )}

            {hasMore && !error && !isLoading && !requiresManualLoad && (
              <div ref={sentinelRef} aria-hidden="true" className="h-1 w-full" />
            )}

            {isLoading && !requiresManualLoad && (
              <div className="mt-4 flex items-center justify-center gap-2 text-gray-500 text-sm">
                <Loader2 className="w-4 h-4 animate-spin" />
                Loading more products…
              </div>
            )}

            {!hasMore && visibleItems.length > 0 && (
              <div className="mt-6 flex flex-col items-center text-center text-gray-400 text-sm">
                <span>You&rsquo;ve reached the end.</span>
              </div>
            )}
          </main>
        </div>
      </div>

      {isFilterOpen && (
        <div className="fixed inset-0 bg-black/40 z-[90] md:hidden backdrop-blur-sm transition-opacity" onClick={() => setIsFilterOpen(false)} />
      )}
    </div>
  );
}
