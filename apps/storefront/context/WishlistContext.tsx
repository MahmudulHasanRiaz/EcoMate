"use client";

import React, { createContext, useContext, useState, useEffect } from 'react';
import { trackEvent } from '@/lib/tracking';

const STORAGE_KEY = 'ecomate_wishlist';

interface WishlistContextType {
  ids: string[];
  isWishlisted: (id: string) => boolean;
  toggle: (id: string, catalogId?: string) => void;
  add: (id: string, catalogId?: string) => void;
  remove: (id: string) => void;
}

const WishlistContext = createContext<WishlistContextType | undefined>(undefined);

function loadIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function saveIds(ids: string[]) {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
}

export function WishlistProvider({ children }: { children: React.ReactNode }) {
  const [ids, setIds] = useState<string[]>(() => loadIds());
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (loaded) saveIds(ids);
  }, [ids, loaded]);

  const isWishlisted = (id: string) => ids.includes(id);
  // AddToWishlist (browser + CAPI mirror) on a genuine add only —
  // previously defined in the tracking module but never fired on
  // any template. catalogId = sku-resolved id when the caller has
  // the product; internal id otherwise.
  const fireAddToWishlist = (id: string, catalogId?: string) =>
    trackEvent('AddToWishlist', {
      content_type: 'product',
      content_ids: [catalogId || id],
      contents: [{ id: catalogId || id, quantity: 1 }],
    });
  const add = (id: string, catalogId?: string) => {
    if (!ids.includes(id)) fireAddToWishlist(id, catalogId);
    setIds(prev => prev.includes(id) ? prev : [...prev, id]);
  };
  const remove = (id: string) => setIds(prev => prev.filter(i => i !== id));
  const toggle = (id: string, catalogId?: string) => {
    if (!ids.includes(id)) fireAddToWishlist(id, catalogId);
    setIds(prev => prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]);
  };

  return (
    <WishlistContext.Provider value={{ ids, isWishlisted, toggle, add, remove }}>
      {children}
    </WishlistContext.Provider>
  );
}

export function useWishlist() {
  const ctx = useContext(WishlistContext);
  if (!ctx) throw new Error('useWishlist must be used within WishlistProvider');
  return ctx;
}
