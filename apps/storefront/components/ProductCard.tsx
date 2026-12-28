"use client";

import React from 'react';
import { ShoppingCart, Heart } from "lucide-react";
import Image from "next/image";
import Link from 'next/link';
import type { Product, ProductCardData } from "@/lib/types";
import { useCart } from "@/context/CartContext";
import { useWishlist } from "@/context/WishlistContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { hasPlanFeature } from "@/lib/api/storefront-config";
import { PLACEHOLDER_IMAGE, PRODUCT_BLUR_DATA_URL } from "@/lib/constants";
import { trackAddToCart } from "@/lib/tracking";
import { getAspectStyle } from "@/lib/utils/image-ratio";
import dynamic from 'next/dynamic';

// P5 (JS diet): the variant picker used to be statically imported, so it
// shipped in the bundle graph of every product card on every listing page.
// It is now loaded on first open intent only (see the everOpened latch
// below, which keeps the modal mounted after its first open so picker state
// persists across close/reopen exactly as it did when statically imported).
// The loading fallback mirrors the PDP SheetLoading spinner.
const VariantPickerModal = dynamic(
  () => import('@/components/VariantPickerModal').then((m) => m.VariantPickerModal),
  {
    ssr: false,
    loading: () => (
      <div className="fixed inset-0 z-[100] flex items-end justify-center min-[901px]:items-center" aria-hidden="true">
        <div className="w-8 h-8 m-auto border-2 border-gray-200 border-t-brand-blue rounded-full animate-spin" />
      </div>
    ),
  },
);
import { useAuth } from '@/context/AuthContext';
import { resolveCatalogId } from '@/lib/catalog-id';
import { getProduct } from '@/lib/api/products';
import { resolveDerivativeUrl, resolveBlurUrl } from '@/lib/image-derivative';

interface ProductCardProps {
  /**
   * Full product (PDP-adjacent callers) OR the slim card projection
   * (list surfaces, P2). When only the projection is present, the
   * variant picker lazy-fetches the full product on open — the card
   * itself renders identically from the projection alone.
   */
  product: Product | ProductCardData;
  index?: number;
  /**
   * Explicit image-priority budget. Priority images load eager with
   * fetchPriority="high" and get preloaded — every surface that grants it
   * to many cards makes them compete with the page's real LCP image.
   * Callers that know their position on the page (e.g. homepage sections
   * below a hero) should pass this explicitly; when omitted, the first
   * cards by index get priority (archive grids).
   */
  priority?: boolean;
  /** Builder product-card variant (S2); default fashion-large. */
  variant?: string;
}

const MAX_RETRIES = 2;
const RETRY_DELAY = 3000;

export default function ProductCard({ product, index = 99, priority, variant }: ProductCardProps) {
  const { items, addToCart, updateQuantity } = useCart();
  const { config } = useStorefrontConfig();
  const { isWishlisted, toggle } = useWishlist();
  const { user } = useAuth();
  const [retryKey, setRetryKey] = React.useState(0);
  const [imageLoaded, setImageLoaded] = React.useState(false);
  const [imageFailed, setImageFailed] = React.useState(false);
  const retriesRef = React.useRef(0);

  const derivativeUrl = resolveDerivativeUrl(product.mediaMeta, product.image, 'small');
  // P3/P6: per-image blur stored by the backend, generic constant as fallback.
  const blurUrl = resolveBlurUrl(product.mediaMeta, product.image) || PRODUCT_BLUR_DATA_URL;

  React.useEffect(() => {
    retriesRef.current = 0;
    setRetryKey(0);
    setImageLoaded(false);
    setImageFailed(false);
  }, [derivativeUrl, product.id]);

  const handleImageError = () => {
    if (retriesRef.current < MAX_RETRIES) {
      retriesRef.current++;
      setTimeout(() => setRetryKey(k => k + 1), RETRY_DELAY);
    } else {
      setImageFailed(true);
    }
  };

const fullVariants = (product as Product).variants;
const isVar = product.type === 'variable' && (
  fullVariants ? fullVariants.length > 0 : (product as ProductCardData).hasVariants === true
);

  // OOS logic based on availabilityMode:
  //   ALWAYS_OUT_OF_STOCK  → always OOS
  //   ALWAYS_IN_STOCK      → never OOS
  //   MANAGED_STOCK        → use stock field (simple) or variants (variable)
  //   INVENTORY_CONTROLLED → stock managed via PhysicalInventory (not managedStockQuantity).
  //                          Fall back to stock field if set, else assume available.
  //   undefined/unknown    → fall back to old behavior: check stock field
  const isOos = (() => {
    switch (product.availabilityMode) {
      case 'ALWAYS_OUT_OF_STOCK':
        return true;
      case 'ALWAYS_IN_STOCK':
        return false;
      case 'INVENTORY_CONTROLLED':
        // PhysicalInventory-controlled: stock field may be 0 even if items exist.
        // Only OOS if stock field explicitly says 0/negative (admin set it).
        return product.stock != null && product.stock <= 0;
      case 'MANAGED_STOCK':
      default:
        if (isVar) {
          // Full product: inspect variants. Card projection: the
          // projection precomputed the same predicate (anyVariantInStock).
          if (fullVariants) return !(fullVariants.some(v => v.isActive && v.stock > 0));
          return !(product as ProductCardData).anyVariantInStock;
        }
        return product.stock != null && product.stock <= 0;
    }
  })();

  const cartItem = items.find((item) => item.id === product.id);
  const inCart = !!cartItem && !isVar;
  const quantity = cartItem?.quantity ?? 0;
  // Priority budget: at most the first row (4) by default — was 6, and
  // homepage sections each granted their own 6, flooding the hero's
  // bandwidth with competing high-priority images.
  const isPriority = priority ?? index < 2;

  const [variantPickerOpen, setVariantPickerOpen] = React.useState(false);
  const [variantPickerEverOpened, setVariantPickerEverOpened] = React.useState(false);
  const [flyTarget, setFlyTarget] = React.useState<{ x: number; y: number } | undefined>(undefined);
  // Full product for the variant picker, lazy-fetched only when a
  // card-projection product's picker is opened (list payloads no longer
  // carry the variant tree — P2). Full-product callers skip the fetch.
  const [pickerProduct, setPickerProduct] = React.useState<Product | null>(
    fullVariants ? (product as Product) : null,
  );
  const pickerLoadingRef = React.useRef(false);

  const handleAddToCart = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (isVar) {
      const rect = e.currentTarget.getBoundingClientRect();
      setFlyTarget({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      if (pickerProduct) {
        setVariantPickerEverOpened(true);
        setVariantPickerOpen(true);
        return;
      }
      if (pickerLoadingRef.current) return;
      pickerLoadingRef.current = true;
      getProduct(product.id)
        .then((full) => {
          setPickerProduct(full);
          setVariantPickerEverOpened(true);
          setVariantPickerOpen(true);
        })
        .catch((err) => { console.error('Request failed:', err); })
        .finally(() => { pickerLoadingRef.current = false; });
      return;
    }
    const img = document.getElementById(`img-${product.id}`);
    let x = 0, y = 0;
    if (img) {
      const rect = img.getBoundingClientRect();
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    } else {
      const rect = e.currentTarget.getBoundingClientRect();
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    }
    window.dispatchEvent(new CustomEvent('fly-to-cart', {
      detail: { x, y, image: product.image || PLACEHOLDER_IMAGE }
    }));
    addToCart({
      id: product.id,
      name: product.name,
      price: product.price,
      originalPrice: product.originalPrice,
      image: product.image,
      quantity: 1,
      slug: product.slug,
      category: product.category,
      catalogId: resolveCatalogId(product),
    });
    trackAddToCart({
      contentId: resolveCatalogId(product),
      contentName: product.name,
      contentCategory: product.category,
      unitPrice: product.price,
      quantityAdded: 1,
      currency: config.currency.code,
      email: user?.email,
      country: 'BD',
    });
  };

  const linkUrl = product.slug ? `/products/${product.slug}` : `/products/${product.id}`;
  const aspect = getAspectStyle(config.catalogImageRatio);

  return (
    <div data-card-variant={variant || "fashion-large"} className={`bg-white ${variant === "food" ? "rounded-[8px]" : "rounded-[3px]"} overflow-hidden flex ${variant === "list-row" ? "flex-row" : "flex-col"} h-full ${variant === "compact-price" ? "border border-transparent shadow-none" : "border border-gray-200"} relative group transition-shadow duration-[var(--duration-med)] ease-out hover:shadow-[0_12px_30px_-12px_rgba(0,0,0,0.18)] select-none`}>
      {(product.saveAmount && product.originalPrice) && (
        <div className={`absolute top-2 right-2 ${variant === "food" ? "bg-[#ab3819]" : "bg-brand-success-dark"} text-white ${variant === "badge-heavy" ? "text-[13px] md:text-[14px] px-3 py-1" : "text-[10px] md:text-[11px] px-2 py-0.5"} rounded-sm z-10 font-bold shadow-sm`}>
          {variant === "food" ? `Save ${config.currency.symbol}${Math.round(product.saveAmount).toLocaleString()}` : `Save ${Math.round((product.saveAmount / product.originalPrice) * 100)}%`}
        </div>
      )}
      {isOos && (
        <div className="absolute top-2 left-12 z-10">
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">
            Out of Stock
          </span>
        </div>
      )}

      <Link href={linkUrl} className={`relative w-full ${aspect.className} bg-gray-50 flex items-center justify-center p-0 cursor-pointer overflow-hidden select-none`}
        style={'style' in aspect ? aspect.style : undefined}
        scroll={true}>
        {!product.image ? (
          <Image
            src={PLACEHOLDER_IMAGE}
            alt={product.name}
            fill
            sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 25vw"
            className="object-contain pointer-events-none"
            unoptimized
          />
        ) : (
          <Image
            key={retryKey}
            id={`img-${product.id}`}
            src={derivativeUrl}
            alt={product.name}
            fill
            sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 25vw"
            priority={isPriority}
            fetchPriority={isPriority ? "high" : "auto"}
            loading={isPriority ? "eager" : "lazy"}
            decoding="async"
            placeholder="blur"
            blurDataURL={blurUrl}
            className={`object-contain img-fade-in group-hover:scale-[1.03] pointer-events-none ${imageFailed ? 'opacity-60' : imageLoaded ? 'opacity-100' : 'opacity-0'}`}
            onLoad={() => setImageLoaded(true)}
            onError={handleImageError}
          />
        )}
        {hasPlanFeature(config, 'storefront_wishlist') && (
        <button
          onClick={(e) => { e.stopPropagation(); toggle(product.id); }}
          aria-label={isWishlisted(product.id) ? `Remove ${product.name} from wishlist` : `Add ${product.name} to wishlist`}
          className={`absolute top-2 left-2 w-8 h-8 rounded-full flex items-center justify-center transition-all z-10 ${
            isWishlisted(product.id)
              ? 'bg-red-500 text-white shadow-md'
              : 'bg-white/80 text-gray-400 hover:text-red-500 hover:bg-white'
          }`}>
          <Heart size={16} className={isWishlisted(product.id) ? 'fill-white' : ''} />
        </button>
        )}
      </Link>

      <div className="p-2 md:p-3 flex flex-col flex-1 bg-white">
        <Link href={linkUrl} className="text-[12px] md:text-[14px] text-gray-800 line-clamp-2 mb-2 font-medium leading-normal cursor-pointer hover:text-brand-blue transition-colors min-h-[2.2rem] md:min-h-[2.5rem]"
          scroll={true}>
          {product.name}
        </Link>

        {variant === "food" && (fullVariants?.[0]?.attributeValues?.length || (product as any).variantLabel) ? (
          <span className="mb-2 inline-block w-fit rounded-full bg-[#fbbb14]/20 px-2 py-0.5 text-[11px] font-bold text-[#7a4a00]">{fullVariants?.[0]?.attributeValues?.map((av: any) => av.attributeValue?.value).filter(Boolean).join(" / ") || (product as any).variantLabel}</span>
        ) : null}
        <div className="mt-auto space-y-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {product.priceRange ? (
              <span className="text-[15px] md:text-[18px] font-black text-brand-blue-text">{config.currency.symbol}{product.priceRange.min.toLocaleString()} – {config.currency.symbol}{product.priceRange.max.toLocaleString()}</span>
            ) : (
              <>
                {isVar && <span className="text-[11px] text-gray-500 font-medium">From</span>}
                <span className="text-[15px] md:text-[18px] font-black text-brand-blue-text">{config.currency.symbol}{product.price.toLocaleString()}</span>
              </>
            )}
            {product.originalPrice && (
              <span className="text-[12px] md:text-[14px] font-medium text-gray-500 line-through">{config.currency.symbol}{product.originalPrice.toLocaleString()}</span>
            )}
          </div>

          {inCart ? (
            <div className="flex items-center h-[34px] md:h-[40px] w-full border-2 border-brand-blue/20 rounded-lg overflow-hidden">
              <button onClick={() => updateQuantity(product.id, quantity - 1)}
                className="w-10 h-full bg-white text-brand-blue-text border-r border-brand-blue/10 flex items-center justify-center font-black hover:bg-brand-blue/5 transition-colors">-</button>
              <div className="flex-1 h-full flex items-center justify-center font-black text-brand-blue-text bg-brand-blue/5 text-[14px]">{quantity}</div>
              <button onClick={() => updateQuantity(product.id, quantity + 1)}
                className="w-10 h-full bg-white text-brand-blue-text border-l border-brand-blue/10 flex items-center justify-center font-black hover:bg-brand-blue/5 transition-colors">+</button>
            </div>
          ) : isOos ? (
            <button disabled
              className="w-full h-[34px] md:h-[40px] bg-gray-100 text-gray-400 font-bold text-[12px] md:text-[13px] rounded-lg flex items-center justify-center gap-2 cursor-not-allowed">
              Out of Stock
            </button>
          ) : (
            <button onClick={handleAddToCart}
              className={`w-full ${variant === "food" ? "h-11 bg-[#fbbb14] text-[#1a0e04] border-2 border-[#fbbb14] rounded-[8px] hover:bg-[#e5a80f] hover:border-[#e5a80f]" : "h-[34px] md:h-[40px] bg-white text-brand-blue-text border-2 border-brand-blue/20 rounded-lg hover:bg-brand-blue hover:text-white hover:border-brand-blue"} font-bold text-[12px] md:text-[13px] flex items-center justify-center gap-2 transition-all group/btn`}>
              <ShoppingCart size={16} strokeWidth={2.5} className="group-hover/btn:scale-110 transition-transform" />
              {isVar ? 'ADD TO CART' : 'ADD TO CART'}
            </button>
          )}
        </div>
      </div>
      {variantPickerEverOpened && pickerProduct && (
        <VariantPickerModal
          product={pickerProduct}
          open={variantPickerOpen}
          onClose={() => setVariantPickerOpen(false)}
          flyTarget={flyTarget}
        />
      )}
    </div>
  );
}
