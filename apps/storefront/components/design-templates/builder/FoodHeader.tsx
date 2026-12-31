"use client";
/** Food header — exact Space DOM (announce/nav/dock) with verbatim
 * food-space.css. Amount/logo/categories are tenant config truth;
 * absent = hidden. */
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCart } from "@/context/CartContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { StoreBrand } from "@/components/StoreBrand";
import { HeaderSearch } from "@/components/HeaderSearch";
import "./food-space.css";

const Ico = {
  menu: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg>,
  search: <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>,
  bag: <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 8h15l-1.5 12h-12z" /><path d="M6 8a6 6 0 0 1 12 0" /></svg>,
  home: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" /></svg>,
  grid: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /></svg>,
};
export default function FoodHeader({ settings }: {
  settings?: { showSearch?: boolean; showCategories?: boolean; sticky?: boolean };
}) {
  const { cartCount } = useCart();
  const { config } = useStorefrontConfig();
  const pathname = usePathname();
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
      ? it.slug ? `/products?category=${it.slug}` : it.categoryId ? `/products?categoryId=${it.categoryId}` : "/products"
      : it.url || "/";
  return (
    <div className="food-space">
      {freeMin > 0 && (
        <div className="announce"><div className="announce-in"><p>Free shipping on orders over <strong>৳{freeMin.toLocaleString()}</strong> <span aria-hidden="true">—</span> <Link href="/products">Shop now</Link></p></div></div>
      )}
      <nav className="top" data-header-variant="food-bar" style={settings?.sticky === false ? { position: "relative" } : undefined}>
        <div className="nav-in">
          <div className="nav-left">
            <div className="nav-burger"><button type="button" className="icon-btn" aria-label="Open menu" onClick={() => window.dispatchEvent(new CustomEvent("open-mobile-menu"))}>{Ico.menu}</button></div>
            <Link className="nav-logo-d" href="/" aria-label={config.store?.name || "Home"}><StoreBrand /></Link>
          </div>
          <Link className="nav-logo-m" href="/" aria-label={config.store?.name || "Home"}><StoreBrand /></Link>
          {navItems.length > 0 && settings?.showCategories !== false && (
            <div className="nav-cats no-scrollbar"><div className="nav-cats-in">
              {navItems.map((item: any) => <Link key={item.id} href={hrefOf(item)}>{item.label}</Link>)}
            </div></div>
          )}
          <div className="nav-right">
            {settings?.showSearch !== false && (
              <button type="button" className="icon-btn" aria-label="Search" onClick={() => setSearchOpen(true)}>{Ico.search}</button>
            )}
            <Link className="icon-btn" href="/cart" aria-label={`Cart, ${cartCount} items`}>
              {Ico.bag}
              {cartCount > 0 && <span className="cart-badge">{cartCount > 99 ? "99+" : cartCount}</span>}
            </Link>
          </div>
        </div>
      </nav>
      <nav className="dock" id="dock" aria-label="Mobile navigation">
        <Link href="/" className={pathname === "/" ? "on" : ""}>{Ico.home}<span>Home</span></Link>
        <Link href="/products" className={pathname?.startsWith("/products") ? "on" : ""}>{Ico.grid}<span>Products</span></Link>
        <Link className="dock-cart" href="/cart" aria-label="Cart">{Ico.bag}{cartCount > 0 && <span className="cb">{cartCount > 99 ? "99+" : cartCount}</span>}</Link>
        <button type="button" onClick={() => setSearchOpen(true)}>{Ico.search}<span>Search</span></button>
        <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("open-mobile-menu"))}>{Ico.menu}<span>Menu</span></button>
      </nav>
      {searchOpen && (
        <div className="fixed inset-0 z-[100]" role="dialog" aria-modal="true" aria-label="Search">
          <button type="button" aria-label="Close search" className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setSearchOpen(false)} />
          <div className="relative mx-auto mt-3 md:mt-[16vh] w-[calc(100%-24px)] max-w-xl rounded-[12px] md:rounded-[16px] bg-white p-5 pb-8 md:p-3 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.25)]">
            <HeaderSearch autoFocus onCloseMobile={() => setSearchOpen(false)} />
          </div>
        </div>
      )}
    </div>
  );
}
