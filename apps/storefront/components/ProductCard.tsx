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
import "./design-templates/builder/food-space.css";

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

  // Product image is product data only (seeded into the
  // product row / merchant upload). No template name-matched
  // fallback: card, PDP, cart and picker must agree.
  const effectiveImage = product.image;
  const derivativeUrl = resolveDerivativeUrl(product.mediaMeta, effectiveImage ?? '', 'small');
  // P3/P6: per-image blur stored by the backend, generic constant as fallback.
  const blurUrl = resolveBlurUrl(product.mediaMeta, effectiveImage ?? '') || PRODUCT_BLUR_DATA_URL;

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
    const foodCard = variant === "food";
    if (!foodCard) {
      window.dispatchEvent(new CustomEvent('fly-to-cart', {
        detail: { x, y, image: effectiveImage || PLACEHOLDER_IMAGE }
      }));
    }
    addToCart({
      id: product.id,
      name: product.name,
      price: product.price,
      originalPrice: product.originalPrice,
      image: effectiveImage,
      quantity: 1,
      slug: product.slug,
      category: product.category,
      catalogId: resolveCatalogId(product),
    }, foodCard);
    if (foodCard) {
      // Space showToast: FoodHeader renders the .toast DOM.
      window.dispatchEvent(new CustomEvent('food-added-to-cart', {
        detail: { name: product.name, size: (product as any).variantLabel || "", image: effectiveImage || "" },
      }));
    }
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
  // Food card = mangolover exact: FLUSH (no white card/border/
  // shadow/radius), square photo, meta below, uppercase title,
  // coral price, save pill inline in the price row, amber
  // uppercase Add to Cart bar (hover black). Weight stays as a
  // plain line under the title (Boss price-clarity rule).
  const food = variant === "food";
  const weightLabel = food
    ? (fullVariants?.[0]?.attributeValues?.map((av: any) => av.attributeValue?.value).filter(Boolean).join(" / ")
      || (product as any).variantLabel || "")
    : "";
  const aspect = getAspectStyle(config.catalogImageRatio);

  if (food) {
    // Exact Space cardHTML DOM: article.card > a(flex:1) >
    // .ph + .meta(h3 + .price-row), then button.add-btn.
    // No wishlist heart, weight line, From/range price,
    // placeholder image or in-cart stepper — Space has none;
    // product image is Product.images[0] only, absent = empty .ph.
    const price = product.priceRange ? product.priceRange.min : product.price;
    const cmp = product.originalPrice && product.originalPrice > price
      ? product.originalPrice : undefined;
    const sym = config.currency.symbol;
    return (
      <article data-card-variant="food" className="food-space card"
        style={{ transitionDelay: `${(index || 0) * 0.08}s` }}>
        <Link href={linkUrl} style={{ display: "block", flex: 1 }} scroll={true}>
          <div className="ph">
            {effectiveImage ? (
              <Image key={retryKey} id={`img-${product.id}`} src={derivativeUrl}
                alt={product.name} fill
                sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 25vw"
                priority={priority === true}
                fetchPriority={priority === true ? "high" : "auto"}
                loading={priority === true ? "eager" : "lazy"}
                decoding="async" onError={handleImageError} />
            ) : null}
            {isOos ? <span className="soldout">Sold out</span> : null}
          </div>
          <div className="meta">
            <h3>{product.name}</h3>
            <div className="price-row">
              <span className="price">{sym}{price.toLocaleString("en-US")}</span>
              {cmp ? <span className="compare">{sym}{cmp.toLocaleString("en-US")}</span> : null}
              {cmp ? <span className="save">Save {sym}{(cmp - price).toLocaleString("en-US")}</span> : null}
            </div>
          </div>
        </Link>
        <button type="button" className="add-btn" disabled={isOos}
          onClick={handleAddToCart}>Add to Cart</button>
        {variantPickerEverOpened && pickerProduct && (
          <VariantPickerModal
            product={pickerProduct}
            open={variantPickerOpen}
            onClose={() => setVariantPickerOpen(false)}
            flyTarget={flyTarget}
          />
        )}
      </article>
    );
  }

  return (
    <div data-card-variant={variant || "fashion-large"} className={`${food ? "food-space card bg-transparent" : "bg-white rounded-[3px]"} overflow-hidden flex ${variant === "list-row" ? "flex-row" : "flex-col"} h-full ${variant === "compact-price" ? "border border-transparent shadow-none" : food ? "" : "border border-gray-200"} relative group transition-shadow duration-[var(--duration-med)] ease-out ${food ? "" : "hover:shadow-[0_12px_30px_-12px_rgba(0,0,0,0.18)]"} select-none`} style={food ? { transitionDelay: `${Math.min((index || 0) * 0.08, 0.48)}s` } : undefined}>
      {!food && (product.saveAmount && product.originalPrice) && (
        <div className={`absolute top-2 right-2 bg-brand-success-dark rounded-sm ${variant === "badge-heavy" ? "text-[13px] md:text-[14px] px-3 py-1" : "text-[10px] md:text-[11px] px-2 py-0.5"} text-white z-10 font-extrabold shadow-sm`}>
          {`Save ${Math.round((product.saveAmount / product.originalPrice) * 100)}%`}
        </div>
      )}
      {isOos && !food && (
        <div className="absolute top-2 left-12 z-10">
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">
            Out of Stock
          </span>
        </div>
      )}

      <Link href={linkUrl} className={`relative w-full ${aspect.className} ${food ? "ph bg-[#e5e5e5]" : "bg-gray-50"} flex items-center justify-center p-0 cursor-pointer overflow-hidden select-none`}
        style={food ? { aspectRatio: '1' } : 'style' in aspect ? aspect.style : undefined}
        scroll={true}>
        {!effectiveImage ? (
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
            className={`${food ? "object-cover" : "object-contain"} img-fade-in ${food ? "group-hover:scale-105 duration-700" : "group-hover:scale-[1.03]"} pointer-events-none ${imageFailed ? 'opacity-60' : imageLoaded ? 'opacity-100' : 'opacity-0'}`}
            onLoad={() => setImageLoaded(true)}
            onError={handleImageError}
          />
        )}
        {food && isOos && <span className="soldout">Sold out</span>}
        {hasPlanFeature(config, 'storefront_wishlist') && (
        <button
          onClick={(e) => { e.stopPropagation(); toggle(product.id, resolveCatalogId(product)); }}
          aria-label={isWishlisted(product.id) ? `Remove ${product.name} from wishlist` : `Add ${product.name} to wishlist`}
          className={`absolute ${food ? "top-2 right-2" : "top-2 left-2"} w-8 h-8 rounded-full flex items-center justify-center transition-all z-10 ${
            isWishlisted(product.id)
              ? 'bg-red-500 text-white shadow-md'
              : 'bg-white/80 text-gray-400 hover:text-red-500 hover:bg-white'
          }`}>
          <Heart size={16} className={isWishlisted(product.id) ? 'fill-white' : ''} />
        </button>
        )}
      </Link>

      <div className={`${food ? "meta" : "p-2 md:p-3 bg-white"} flex flex-col flex-1`} style={food ? { display: "flex", flexDirection: "column", flex: 1 } : undefined}>
        <Link href={linkUrl} className={`${food ? "text-[14px] md:text-[16px] font-bold uppercase leading-[1.25] tracking-[0.06em] md:tracking-[0.08em] text-black whitespace-nowrap overflow-hidden text-ellipsis" : "text-[13px] md:text-[15px] line-clamp-2 mb-2 leading-snug min-h-[2.2rem] md:min-h-[2.5rem] font-medium text-gray-800 hover:text-brand-blue"} cursor-pointer transition-colors`}
          scroll={true}>
          {product.name}
        </Link>

        {food && weightLabel ? <span className="text-[12px] font-semibold text-black/60">{weightLabel}</span> : null}
        <div className={`${food ? "mt-auto grid gap-2" : "mt-auto space-y-3"}`}>
          <div className={food ? "price-row" : "flex items-center gap-1.5 flex-wrap"}>
            {product.priceRange ? (
              <span className={`${food ? "price" : "text-[16px] md:text-[20px] font-black text-brand-blue-text"}`}>{config.currency.symbol}{product.priceRange.min.toLocaleString()} – {config.currency.symbol}{product.priceRange.max.toLocaleString()}</span>
            ) : (
              <>
                {isVar && <span className="text-[11px] text-gray-500 font-medium">{food ? "থেকে" : "From"}</span>}
                <span className={`${food ? "price" : "text-[16px] md:text-[20px] font-black text-brand-blue-text"}`}>{config.currency.symbol}{product.price.toLocaleString()}</span>
              </>
            )}
            {product.originalPrice && (
              <span className={`${food ? "compare" : "text-[12px] md:text-[14px] font-medium text-gray-500 line-through"}`}>{config.currency.symbol}{product.originalPrice.toLocaleString()}</span>
            )}
            {food && product.saveAmount && product.originalPrice ? (
              <span className="save">
                Save {config.currency.symbol}{Math.round(product.saveAmount).toLocaleString()}
              </span>
            ) : null}
          </div>

          {inCart ? (
            <div className={`flex items-center w-full overflow-hidden ${food ? "bg-[#fbbb14] border border-black/15" : "h-[34px] md:h-[40px] border-2 border-brand-blue/20 rounded-lg"}`}>
              <button onClick={() => updateQuantity(product.id, quantity - 1)} aria-label="কমান"
                className={`w-11 h-full flex items-center justify-center font-black text-[16px] transition-colors ${food ? "text-[#1a0e04] hover:bg-[#e5a80f]" : "bg-white text-brand-blue-text border-r border-brand-blue/10 hover:bg-brand-blue/5"}`}>-</button>
              <div className={`flex-1 h-full flex items-center justify-center font-black text-[14px] ${food ? "text-[#1a0e04]" : "text-brand-blue-text bg-brand-blue/5"}`}>{quantity}</div>
              <button onClick={() => updateQuantity(product.id, quantity + 1)} aria-label="বাড়ান"
                className={`w-11 h-full flex items-center justify-center font-black text-[16px] transition-colors ${food ? "text-[#1a0e04] hover:bg-[#e5a80f]" : "bg-white text-brand-blue-text border-l border-brand-blue/10 hover:bg-brand-blue/5"}`}>+</button>
            </div>
          ) : isOos ? (
            <button disabled
              className={`w-full font-bold flex items-center justify-center gap-2 cursor-not-allowed ${food ? "add-btn" : "h-[34px] md:h-[40px] bg-gray-100 text-gray-400 text-[12px] md:text-[13px] rounded-lg"}`}>
              {food ? "Add to Cart" : "Out of Stock"}
            </button>
          ) : (
            <button onClick={handleAddToCart}
              className={`w-full ${food ? "add-btn" : "h-[34px] md:h-[40px] bg-white text-brand-blue-text border-2 border-brand-blue/20 rounded-lg hover:bg-brand-blue hover:text-white hover:border-brand-blue font-bold text-[12px] md:text-[13px]"} flex items-center justify-center gap-2 transition-colors group/btn`}>
              {!food && <ShoppingCart size={16} strokeWidth={2.5} className="group-hover/btn:scale-110 transition-transform" />}
              {food ? 'Add to Cart' : 'ADD TO CART'}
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
