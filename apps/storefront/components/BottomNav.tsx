"use client";

import { Home, LayoutGrid, ShoppingBag, User, Search, ShoppingCart } from "lucide-react";
import { useCart } from "@/context/CartContext";
import Link from "next/link";
import { usePathname } from "next/navigation";

export default function BottomNav({ variant }: { variant?: string } = {}) {
  const pathname = usePathname();
  const { cartCount } = useCart();
  const dock = variant === "food-bar";

  if (pathname && (pathname.startsWith('/checkout') || pathname.startsWith('/products/'))) return null;

  return (
    <div className="fixed bottom-[calc(var(--ecomate-mobile-dock-offset)+env(safe-area-inset-bottom))] left-0 right-0 z-50 md:hidden flex justify-center pointer-events-none px-4">
      <nav data-dock-variant={dock ? "food" : "classic"} className={`${dock ? "bg-[#737373]/60 text-white rounded-[8px] h-16 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)]" : "bg-white/95 border border-gray-100/80 rounded-[4px] h-[52px] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"} backdrop-blur-md w-full max-w-sm pointer-events-auto flex items-center justify-around`}>
          <Link 
            href="/"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? (pathname === '/' ? 'text-[#fbbb14]' : 'text-white/70') : (pathname === '/' ? 'text-brand-blue' : 'text-gray-400 hover:text-gray-800')}`}
          >
            <Home size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-bold mt-0.5">{dock ? "হোম" : "Home"}</span>
          </Link>
          <button 
            onClick={() => window.dispatchEvent(new CustomEvent('open-mobile-menu'))}
            aria-label="Open menu"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? "text-white/70" : "text-gray-400 hover:text-gray-800"}`}
          >
            <LayoutGrid size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">{dock ? "মেনু" : "Menu"}</span>
          </button>
          {dock ? (
          <Link href="/cart" aria-label="Cart" className="relative flex flex-col items-center justify-center w-14 h-full text-white">
            <span className="flex h-11 w-11 -mt-5 items-center justify-center rounded-full bg-[#fbbb14] text-[#1a0e04] shadow-lg">
              <ShoppingCart size={20} className="stroke-[2.5]" />
            </span>
            {cartCount > 0 && <span className="absolute top-0 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#ab3819] px-1 text-[9px] font-bold text-white">{cartCount}</span>}
            <span className="text-[9px] font-bold mt-0.5">কার্ট</span>
          </Link>
          ) : (
          <Link
            href="/products"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${pathname === '/products' ? 'text-brand-blue' : 'text-gray-400 hover:text-gray-800'}`}
          >
            <ShoppingBag size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">Shop</span>
          </Link>
          )}
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('open-mobile-search'))}
            aria-label="Search"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? "text-white/70" : "text-gray-400 hover:text-gray-800"}`}
          >
            <Search size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">{dock ? "খুঁজুন" : "Search"}</span>
          </button>
          <Link
            href="/account"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? (pathname?.startsWith('/account') ? 'text-[#fbbb14]' : 'text-white/70') : (pathname?.startsWith('/account') ? 'text-brand-blue' : 'text-gray-400 hover:text-gray-800')}`}
          >
            <User size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">{dock ? "অ্যাকাউন্ট" : "Account"}</span>
          </Link>
      </nav>
    </div>
  );
}
