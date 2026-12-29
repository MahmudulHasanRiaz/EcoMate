"use client";
/**
 * A3 Food header anatomy (plan §3.1: variant = real component,
 * not a skin). Mangolover structure, EcoMate engine data:
 * amber announce strip (config truth only) → warm cream bar with
 * logo left, pill search centre, amber cart pill right (count
 * inside the pill, not a blue badge) → category chip row that
 * scrolls on every width. Mobile: menu + logo + cart pill, then
 * search full-width, then chips. No Classic blue anywhere.
 * Reached only when header variant is food-bar; Classic header
 * downloads none of this beyond the shared Header chunk.
 */
import Link from "next/link";
import { Menu, Phone, ShoppingCart, User } from "lucide-react";
import { useCart } from "@/context/CartContext";
import { useAuth } from "@/context/AuthContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { StoreBrand } from "@/components/StoreBrand";
import { HeaderSearch } from "@/components/HeaderSearch";

export default function FoodHeader({ settings }: {
  settings?: { showSearch?: boolean; showCategories?: boolean; sticky?: boolean };
}) {
  const { cartCount } = useCart();
  const { user } = useAuth();
  const { config } = useStorefrontConfig();
  const navItems = config.menu?.header?.items || [];
  const freeMin = config.delivery?.freeDeliveryMin || 0;
  const codEnabled = config.checkout?.paymentOptions?.CASH_ON_DELIVERY === true;
  const phone = config.store?.phone || "";

  const hrefOf = (it: any) =>
    it.type === "category"
      ? it.slug ? `/products?category=${it.slug}`
        : it.categoryId ? `/products?categoryId=${it.categoryId}` : "/products"
      : it.url || "/";

  return (
    <>
      {(freeMin > 0 || codEnabled) && (
        <div className="w-full bg-[#fbbb14] text-[#1a0e04] text-center text-[12px] font-bold leading-snug py-2 px-4 text-balance">
          {freeMin > 0 && codEnabled
            ? <>৳{freeMin.toLocaleString()}+ অর্ডারে ডেলিভারি ফ্রি<span className="hidden sm:inline"> · সারাদেশে ক্যাশ অন ডেলিভারি</span></>
            : freeMin > 0
              ? <>৳{freeMin.toLocaleString()}+ অর্ডারে ডেলিভারি ফ্রি</>
              : <>সারাদেশে ক্যাশ অন ডেলিভারি</>}
        </div>
      )}
      <header
        data-header-variant="food-bar"
        className={`${settings?.sticky === false ? "relative" : "sticky top-0"} z-50 w-full bg-[#fffdf6] border-b border-[#e7ddd0]`}
      >
        <div className="mx-auto max-w-[1500px] px-4 md:px-8 xl:px-12">
          <div className="flex items-center gap-3 md:gap-8 py-3">
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent("open-mobile-menu"))}
              aria-label="মেনু খুলুন"
              className="md:hidden -ml-1 flex h-11 w-11 items-center justify-center rounded-full text-[#2a1205] hover:bg-[#fbbb14]/20"
            >
              <Menu size={22} strokeWidth={2.2} />
            </button>
            <Link href="/" className="flex shrink-0 items-center" aria-label={config.store?.name || "Home"}>
              <StoreBrand />
            </Link>
            {settings?.showSearch !== false && (
              <div className="hidden md:block flex-1 max-w-xl mx-auto [&_input]:!rounded-full [&_input]:!border-[#e7ddd0] [&_input]:!bg-white">
                <HeaderSearch />
              </div>
            )}
            <div className="ml-auto flex items-center gap-2 md:gap-3">
              {phone && (
                <a href={`tel:${phone}`}
                  className="hidden lg:flex items-center gap-2 rounded-full border border-[#e7ddd0] bg-white px-4 h-11 text-[13px] font-bold text-[#2a1205] hover:border-[#fbbb14]">
                  <Phone size={16} className="text-[#ab3819]" /> {phone}
                </a>
              )}
              <Link href="/account" aria-label={user ? "আমার অ্যাকাউন্ট" : "লগইন"}
                className="hidden md:flex h-11 w-11 items-center justify-center rounded-full border border-[#e7ddd0] bg-white text-[#2a1205] hover:border-[#fbbb14]">
                {user?.image
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={user.image} alt="" width={28} height={28} className="h-7 w-7 rounded-full object-cover" />
                  : <User size={19} />}
              </Link>
              <Link href="/cart" aria-label={`কার্ট, ${cartCount}টি পণ্য`}
                className="flex h-11 items-center gap-2 rounded-full bg-[#fbbb14] px-4 text-[#1a0e04] font-extrabold text-[13px] hover:bg-[#e5a80f] transition-colors">
                <ShoppingCart size={18} strokeWidth={2.4} />
                <span className="hidden sm:inline">কার্ট</span>
                <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[#2a1205] px-1 text-[11px] font-extrabold text-[#fbbb14]">
                  {cartCount}
                </span>
              </Link>
            </div>
          </div>
          {settings?.showSearch !== false && (
            <div className="md:hidden pb-3 [&_input]:!rounded-full [&_input]:!border-[#e7ddd0]">
              <HeaderSearch />
            </div>
          )}
        </div>
        {navItems.length > 0 && settings?.showCategories !== false && (
          <nav aria-label="ক্যাটাগরি" className="border-t border-[#f3e3c2] bg-[#fbbb14]/10">
            <div className="mx-auto flex max-w-[1500px] gap-2 overflow-x-auto px-4 py-2 md:px-8 xl:px-12 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {navItems.map((item: any) => (
                <Link key={item.id} href={hrefOf(item)}
                  className="flex h-9 shrink-0 items-center rounded-full bg-white px-4 text-[13px] font-bold text-[#2a1205] border border-[#f3e3c2] hover:bg-[#fbbb14] hover:border-[#fbbb14] transition-colors whitespace-nowrap">
                  {item.label}
                </Link>
              ))}
            </div>
          </nav>
        )}
      </header>
    </>
  );
}
