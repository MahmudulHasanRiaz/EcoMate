"use client";

import React, { useState, useEffect } from 'react';
import { Heart, ShoppingCart, Trash2, ArrowRight } from 'lucide-react';
import Image from 'next/image';
import { useCart } from '@/context/CartContext';
import { useWishlist } from '@/context/WishlistContext';
import { getProductCards } from '@/lib/api/products';
import type { ProductCardData } from '@/lib/types';
import { useRouter } from 'next/navigation';
import { PLACEHOLDER_IMAGE } from "@/lib/constants";
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { hasPlanFeature } from '@/lib/api/storefront-config';
import { useCatalogImageStyle } from '@/lib/utils/image-ratio';
import { useAuth } from '@/context/AuthContext';
import { useTemplateLanguage } from '@/lib/template-language';
import { trackAddToCart } from '@/lib/tracking';
import { resolveCatalogId } from '@/lib/catalog-id';

export default function WishlistPage() {
  const { addToCart } = useCart();
  const { ids, remove } = useWishlist();
  const { config } = useStorefrontConfig();
  const { user } = useAuth();
  const router = useRouter();
  const bn = useTemplateLanguage() === 'bn';

  // These must be declared ABOVE the licence early-return below.
  // `useStorefrontConfig` resolves asynchronously, so the first render almost
  // always has no features yet and takes the early-return path. Declaring any
  // hook after that return changed the hook count between renders and threw
  // "Rendered more hooks than during the previous render" — the page crashed
  // on load for every plan whose licence lacked the wishlist flag.
  const [products, setProducts] = useState<ProductCardData[]>([]);
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const aspect = useCatalogImageStyle('product');

  useEffect(() => {
    if (ids.length === 0) {
      setProducts([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(false);
    getProductCards({ ids: ids.join(','), perPage: 50 })
      .then(res => setProducts(res.data || []))
      .catch((err) => {
        // Error is not empty: never present a failed fetch as an
        // empty wishlist.
        console.error('Failed to load wishlist products:', err);
        setLoadError(true);
      })
      .finally(() => setLoading(false));
  }, [ids, retryNonce]);

  if (!hasPlanFeature(config, 'storefront_wishlist')) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center text-center px-4">
        <div className="w-16 h-16 bg-gray-100 rounded-full flex items-center justify-center mx-auto mb-6">
          <Heart size={32} className="text-gray-400" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-3">Not Available</h2>
        <p className="text-gray-500 max-w-md">Wishlist isn&apos;t available in this store right now.</p>
      </div>
    );
  }

  const handleAddToCart = (e: React.MouseEvent, product: ProductCardData) => {
    e.stopPropagation();
    addToCart({ id: product.id, name: product.name, price: product.price, originalPrice: product.originalPrice, image: product.image, productImage: product.image, quantity: 1, catalogId: resolveCatalogId(product) });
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

  const s = config.currency.symbol;

  return (
    <div className="bg-[#fcfcfc] min-h-screen pb-20">
      <div className="max-w-7xl mx-auto px-4 pt-12 md:pt-20 mb-12">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-3 mb-2 underline decoration-brand-blue decoration-4 underline-offset-8">
              <Heart size={32} className="text-brand-blue fill-brand-blue/10" />
              <h1 className="text-3xl md:text-5xl font-black text-gray-900 tracking-tighter uppercase">{bn ? 'আমার উইশলিস্ট' : 'My Wishlist'}</h1>
            </div>
            <p className="text-gray-500 font-medium text-sm md:text-base mt-6">{bn ? `${ids.length}টি পণ্য সেভ করা আছে। দাম ও স্টক বদলাতে পারে।` : `${ids.length} items saved. Prices and availability are subject to change.`}</p>
          </div>
          <button onClick={() => router.push('/')} className="hidden md:flex items-center gap-2 text-xs font-black uppercase tracking-widest text-gray-400 hover:text-brand-blue transition-colors">
            Back to Shopping <ArrowRight size={14} />
          </button>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4">
        {loading ? (
          <div className="text-center py-20 text-gray-400 font-medium">Loading...</div>
        ) : loadError ? (
          <div className="text-center py-20" role="alert">
            <p className="text-gray-500 font-medium">Your wishlist couldn&apos;t be loaded.</p>
            <button onClick={() => setRetryNonce(n => n + 1)} className="mt-4 rounded-[4px] bg-brand-blue px-6 py-3 text-sm font-bold text-white">Try again</button>
          </div>
        ) : products.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6">
            {products.map((product) => (
              <div key={product.id} className="group bg-white rounded-[4px] overflow-hidden shadow-sm hover:shadow-2xl transition-all duration-500 border border-gray-100 flex flex-col relative"
                onClick={() => router.push(`/products/${product.slug || product.id}`)}>
                <div className={`relative ${aspect.className} overflow-hidden bg-gray-50`}
                  style={'style' in aspect ? aspect.style : undefined}>
                  <Image src={imgErrors[product.id] ? PLACEHOLDER_IMAGE : (product.image || PLACEHOLDER_IMAGE)} alt={product.name} fill sizes="(max-width: 640px) 100vw, (max-width: 768px) 50vw, (max-width: 1024px) 33vw, 25vw" className="object-cover transition-transform duration-700 group-hover:scale-110"
                    onError={() => setImgErrors(prev => ({ ...prev, [product.id]: true }))} />
                  {product.saveAmount && product.saveAmount > 0 && (
                    <div className="absolute top-4 left-4 bg-black text-white text-[10px] font-black uppercase tracking-widest px-3 py-1.5 rounded-full">
                      -{Math.round((product.saveAmount / (product.originalPrice || product.price)) * 100)}%
                    </div>
                  )}
                  <div className="absolute inset-0 bg-black/5 opacity-0 group-hover:opacity-100 transition-opacity" />
                  <button className="absolute top-4 right-4 w-10 h-10 bg-white/90 backdrop-blur-md text-red-500 rounded-full shadow-lg flex items-center justify-center translate-x-12 group-hover:translate-x-0 transition-transform duration-500 hover:bg-red-500 hover:text-white"
                    onClick={(e) => { e.stopPropagation(); remove(product.id); }}><Trash2 size={18} /></button>
                </div>
                <div className="p-6 flex flex-col flex-1">
                  <h3 className="font-bold text-gray-900 leading-tight text-lg mb-4 line-clamp-2 min-h-[3rem] group-hover:text-brand-blue transition-colors">{product.name}</h3>
                  <div className="flex items-center gap-3 mb-6 mt-auto">
                    <span className="text-brand-blue font-black text-2xl">{s}{product.price}</span>
                    {product.originalPrice && <span className="text-gray-300 text-sm line-through font-medium">{s}{product.originalPrice}</span>}
                  </div>
                  <button onClick={(e) => handleAddToCart(e, product)}
                    className="w-full py-4 bg-gray-900 text-white rounded-2xl text-sm font-bold hover:bg-brand-blue transition-all flex items-center justify-center gap-3 active:scale-95 shadow-xl shadow-gray-200">
                    <ShoppingCart size={18} />
                    <span>Move to Cart</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="bg-white rounded-[4px] shadow-sm border border-gray-100 p-20 text-center max-w-2xl mx-auto">
            <div className="w-24 h-24 bg-gray-50 rounded-full flex items-center justify-center mx-auto mb-8">
              <Heart size={48} className="text-gray-200" />
            </div>
            <h3 className="text-3xl font-black text-gray-900 mb-4 tracking-tight uppercase">{bn ? 'আপনার উইশলিস্ট খালি' : 'Your wishlist is empty'}</h3>
            <p className="text-gray-500 mb-10 leading-relaxed font-medium">{bn ? 'পছন্দের পণ্য এখানে সেভ করে রাখুন, পরে সহজে খুঁজে পাবেন।' : 'Save items you love here to find them later.'}</p>
            <button onClick={() => router.push('/')} className="bg-brand-blue hover:bg-black text-white px-12 py-4 rounded-full font-bold transition-all shadow-xl shadow-brand-blue/20 uppercase text-xs tracking-widest">{bn ? 'কেনাকাটা শুরু করুন' : 'Start Shopping'}</button>
          </div>
        )}
      </div>
    </div>
  );
}
