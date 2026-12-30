"use client";
/**
 * Food header = mangolover.com.bd exact anatomy (Boss 2026-12-30):
 * amber announce strip (10px uppercase, black bottom border, deep
 * green amount, red-underlined Shop now; amount is config truth,
 * hidden when unconfigured) -> sticky light bar (#F6F6F6/80 blur,
 * 56px mobile / 80px desktop): burger+logo mobile, logo left +
 * category text links centre (10px uppercase, gold hover) on
 * desktop, search + cart icons right (cart badge on the icon).
 * No pill search, no chip row, no phone/account pills — search
 * opens the reference overlay box with engine autocomplete.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Menu, Search, ShoppingBag, X } from "lucide-react";
import { useCart } from "@/context/CartContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { StoreBrand } from "@/components/StoreBrand";
import { HeaderSearch } from "@/components/HeaderSearch";

export default function FoodHeader({ settings }: {
  settings?: { showSearch?: boolean; showCategories?: boolean; sticky?: boolean };
}) {
  const { cartCount } = useCart();
  const { config } = useStorefrontConfig();
  const [searchOpen, setSearchOpen] = useState(false);
  const navItems = config.menu?.header?.items || [];
  const freeMin = config.delivery?.freeDeliveryMin || 0;

  useEffect(() => {
    const open = () => setSearchOpen(true);
    window.addEventListener("open-mobile-search", open);
    return () => window.removeEventListener("open-mobile-search", open);
  }, []);

  const hrefOf = (it: any) =>
    it.type === "category"
      ? it.slug ? `/products?category=${it.slug}`
        : it.categoryId ? `/products?categoryId=${it.categoryId}` : "/products"
      : it.url || "/";

  return (
    <>
      {freeMin > 0 && (
        <div className="border-b border-black bg-[#fbbb14] px-4 md:px-10 xl:px-16">
          <p className="mx-auto flex min-h-[34px] md:min-h-[42px] max-w-[1440px] items-center justify-center py-1.5 md:py-2.5 text-center text-[9.5px] md:text-[12px] font-semibold uppercase tracking-[0.05em] md:tracking-[0.12em] text-black whitespace-nowrap overflow-hidden">
            Free shipping on orders over&nbsp;
            <strong className="text-[#163b33]">৳{freeMin.toLocaleString()}</strong>
            <span aria-hidden="true">&nbsp;—&nbsp;</span>
            <Link href="/products"
              className="underline decoration-[#e53935] decoration-2 underline-offset-4 hover:text-[#e53935]">
              Shop now
            </Link>
          </p>
        </div>
      )}
      <header data-header-variant="food-bar"
        className={`${settings?.sticky === false ? "relative" : "sticky top-0"} z-50 w-full bg-[#f6f6f6]/80 backdrop-blur-md`}>
        <div className="flex h-14 md:h-20 items-center justify-between gap-4 pl-2.5 pr-1.5 md:px-10 xl:px-16">
          <div className="flex flex-1 md:flex-none md:basis-64 items-center">
            <button type="button"
              onClick={() => window.dispatchEvent(new CustomEvent("open-mobile-menu"))}
              aria-label="Open menu"
              className="md:hidden flex h-11 w-11 items-center justify-center text-black">
              <Menu size={22} />
            </button>
            <Link href="/" className="hidden md:flex items-center [&_img]:h-10 [&_img]:w-auto"
              aria-label={config.store?.name || "Home"}>
              <StoreBrand />
            </Link>
          </div>
          <Link href="/" className="md:hidden flex items-center [&_img]:h-7 [&_img]:w-auto"
            aria-label={config.store?.name || "Home"}>
            <StoreBrand />
          </Link>
          {navItems.length > 0 && settings?.showCategories !== false && (
            <nav aria-label="Categories"
              className="hidden md:flex min-w-0 flex-1 items-center justify-start xl:justify-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <div className="flex w-max items-center gap-5 xl:gap-8 text-[10px] font-medium uppercase tracking-[0.16em] text-black/70">
                {navItems.map((item: any) => (
                  <Link key={item.id} href={hrefOf(item)}
                    className="whitespace-nowrap py-2.5 transition-colors hover:text-[#c5a059]">
                    {item.label}
                  </Link>
                ))}
              </div>
            </nav>
          )}
          <div className="flex flex-1 md:flex-none md:basis-44 items-center justify-end gap-1">
            {settings?.showSearch !== false && (
              <button type="button" onClick={() => setSearchOpen(true)} aria-label="Search"
                className="flex h-11 w-11 items-center justify-center text-black">
                <Search size={21} />
              </button>
            )}
            <Link href="/cart" aria-label={`Cart, ${cartCount} items`}
              className="relative flex h-11 w-11 items-center justify-center text-black">
              <ShoppingBag size={21} />
              {cartCount > 0 && (
                <span className="absolute right-0.5 top-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#163b33] px-1 text-[10px] font-bold text-[#c8f45a]">
                  {cartCount}
                </span>
              )}
            </Link>
          </div>
        </div>
      </header>
      {searchOpen && (
        <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-label="Search">
          <button type="button" aria-label="Close search"
            className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            onClick={() => setSearchOpen(false)} />
          <div className="relative mx-auto mt-3 md:mt-[16vh] w-[calc(100%-24px)] max-w-xl rounded-[12px] md:rounded-[16px] bg-white p-5 pb-8 md:p-3 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)]">
            <button type="button" aria-label="Close search" onClick={() => setSearchOpen(false)}
              className="absolute right-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full text-black/50 hover:bg-black/5">
              <X size={19} />
            </button>
            <HeaderSearch autoFocus onCloseMobile={() => setSearchOpen(false)} />
          </div>
        </div>
      )}
    </>
  );
}
