"use client";

import { Home, LayoutGrid, ShoppingBag, User, Search, Menu } from "lucide-react";
import { useCart } from "@/context/CartContext";
import Link from "next/link";
import { usePathname } from "next/navigation";

export default function BottomNav({ variant }: { variant?: string } = {}) {
  const pathname = usePathname();
  const { cartCount } = useCart();
  const dock = variant === "food-bar";
  // FoodHeader renders the exact Space dock (Home/Products/
  // cart/Search/Menu); rendering this nav too stacked two
  // docks on mobile (Boss screenshot: Classic Account dock
  // over the Food dock). Classic/other variants unchanged.
  if (dock) return null;

  if (pathname && (pathname.startsWith('/checkout') || pathname.startsWith('/products/'))) return null;

  return (
    <div className={`fixed bottom-[calc(var(--ecomate-mobile-dock-offset)+env(safe-area-inset-bottom))] left-0 right-0 z-50 md:hidden flex justify-center pointer-events-none ${dock ? "px-3" : "px-4"}`}>
      <nav data-dock-variant={dock ? "food" : "classic"} className={`${dock ? "bg-[#737373]/60 text-white rounded-[8px] h-16 border border-white/10 px-2 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)]" : "bg-white/95 border border-gray-100/80 rounded-[4px] h-[52px] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"} backdrop-blur-md w-full ${dock ? "" : "max-w-sm"} pointer-events-auto flex items-center justify-around`}>
          <Link 
            href="/"
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? `min-w-[52px] gap-1 py-1.5 ${pathname === '/' ? 'text-white' : 'text-white/55 hover:text-white'}` : (pathname === '/' ? 'text-brand-blue' : 'text-gray-400 hover:text-gray-800')}`}
          >
            <Home size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">Home</span>
          </Link>
          {dock ? (
          <Link href="/products"
            className={`flex min-w-[52px] flex-col items-center gap-1 py-1.5 text-[9px] font-medium tracking-[0.04em] transition-colors ${pathname === '/products' ? 'text-white' : 'text-white/55 hover:text-white'}`}>
            <LayoutGrid size={20} />
            <span>Products</span>
          </Link>
          ) : (
          <button
            onClick={() => window.dispatchEvent(new CustomEvent('open-mobile-menu'))}
            aria-label="Open menu"
            className="flex flex-col items-center justify-center w-12 h-full transition-colors text-gray-400 hover:text-gray-800"
          >
            <LayoutGrid size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">Menu</span>
          </button>
          )}
          {dock ? (
          <Link href="/cart" aria-label="Cart"
            className="relative flex h-12 w-16 flex-row items-center justify-center rounded-full bg-[#c8f45a] text-black">
            <ShoppingBag size={24} />
            {cartCount > 0 && <span className="absolute right-2 top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-[#163b33] px-1 text-[10px] font-bold text-[#c8f45a]">{cartCount}</span>}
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
            className={`flex flex-col items-center justify-center w-12 h-full transition-colors ${dock ? "min-w-[52px] gap-1 py-1.5 text-white/55 hover:text-white" : "text-gray-400 hover:text-gray-800"}`}
          >
            <Search size={20} className="stroke-[2.5]" />
            <span className="text-[9px] font-medium mt-0.5">Search</span>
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
