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
import { getMenuCategories } from "@/lib/api/products";
import "./food-space.css";

const Ico = {
  menu: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg>,
  search: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>,
  bag: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="M5.5 8h13l-1 12.5H6.5L5.5 8Z" /><path d="M9 10.5V6a3 3 0 0 1 6 0v4.5" strokeLinecap="round" /></svg>,
  bag32: <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M5.5 8h13l-1 12.5H6.5L5.5 8Z" /><path d="M9 10.5V6a3 3 0 0 1 6 0v4.5" strokeLinecap="round" /></svg>,
  home: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="m3 10.5 9-7.5 9 7.5V21h-6v-6H9v6H3z" /></svg>,
  grid: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></svg>,
};
export default function FoodHeader({ settings }: {
  settings?: { showSearch?: boolean; showCategories?: boolean; sticky?: boolean };
}) {
  const { cartCount } = useCart();
  const { config } = useStorefrontConfig();
  const pathname = usePathname();
  const [searchOpen, setSearchOpen] = useState(false);
  const menuItems = config.menu?.header?.items || [];
  // Space nav is the category row; a tenant who never built a
  // header menu got an empty nav (demo). Menu config wins,
  // otherwise fall back to real menu categories.
  const [catItems, setCatItems] = useState<any[]>([]);
  useEffect(() => {
    if (menuItems.length || settings?.showCategories === false) return;
    let live = true;
    getMenuCategories()
      .then((cats) => {
        if (!live) return;
        setCatItems((cats as any[])
          .filter((c) => c?.slug && c?.name && c.slug !== "uncategorized")
          .slice(0, 8)
          .map((c) => ({ id: c.id ?? c.slug, label: c.name, type: "category", slug: c.slug })));
      })
      .catch(() => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuItems.length, settings?.showCategories]);
  const navItems = menuItems.length ? menuItems : catItems;
  const freeMin = config.delivery?.freeDeliveryMin || 0;
  // Space initReveal + initDock: .reveal/.card start hidden in
  // the verbatim CSS and only become visible with .inview.
  useEffect(() => {
    // Space initReveal. Rails stream in behind Suspense after
    // this header mounts, so a one-shot scan left late rail
    // headings/banners at opacity:0 forever; observe DOM
    // additions and register new .reveal/.card as they land.
    let io: IntersectionObserver | null = null;
    const seen = new WeakSet<Element>();
    const register = () => {
      document.querySelectorAll(".food-space .reveal:not(.inview), .food-space .card:not(.inview)").forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (io) io.observe(el); else el.classList.add("inview");
      });
    };
    if ("IntersectionObserver" in window) {
      io = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (en.isIntersecting) { en.target.classList.add("inview"); io?.unobserve(en.target); }
        });
      }, { threshold: 0, rootMargin: "-10% 0px -10% 0px" });
    }
    register();
    const mo = new MutationObserver(register);
    mo.observe(document.body, { childList: true, subtree: true });
    // Space catAutoInit: mobile category row auto-scrolls
    // every 2.5s, pauses on hover/touch, off reduced-motion.
    let catTimer: ReturnType<typeof setInterval> | null = null;
    let catPaused = false;
    const row = document.getElementById("catRow");
    if (row && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const on = () => { catPaused = true; };
      const off = () => { catPaused = false; };
      row.addEventListener("pointerenter", on);
      row.addEventListener("pointerleave", off);
      row.addEventListener("touchstart", on, { passive: true });
      row.addEventListener("touchend", off, { passive: true });
      catTimer = setInterval(() => {
        if (catPaused || !document.body.contains(row)) return;
        if (row.scrollWidth <= row.clientWidth + 4) return;
        const step = Math.max(row.clientWidth * 0.34, 104);
        if (row.scrollLeft + row.clientWidth >= row.scrollWidth - 4) row.scrollTo({ left: 0, behavior: "smooth" });
        else row.scrollBy({ left: step, behavior: "smooth" });
      }, 2500);
    }
    const dock = document.getElementById("dock");
    const onScroll = () => {
      if (!dock) return;
      const max = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
      dock.classList.toggle("hide", window.innerHeight + window.scrollY >= max - 24);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => { io?.disconnect(); mo.disconnect(); if (catTimer) clearInterval(catTimer); window.removeEventListener("scroll", onScroll); };
  }, [pathname]);
  useEffect(() => {
    const open = () => setSearchOpen(true);
    window.addEventListener("open-mobile-search", open);
    return () => window.removeEventListener("open-mobile-search", open);
  }, []);
  // Space recent[]: remember viewed product slugs (max 8,
  // most-recent first) for the home RECENTLY VIEWED rail.
  useEffect(() => {
    const m = pathname?.match(/^\/products\/([^/]+)$/);
    if (!m) return;
    try {
      const slug = decodeURIComponent(m[1]);
      const prev: string[] = JSON.parse(localStorage.getItem("food-recent") || "[]");
      localStorage.setItem("food-recent", JSON.stringify([slug, ...prev.filter((x) => x !== slug)].slice(0, 8)));
    } catch { /* private mode: rail simply stays hidden */ }
  }, [pathname]);
  const hrefOf = (it: any) =>
    it.type === "category"
      ? it.slug ? `/products?category=${it.slug}` : it.categoryId ? `/products?categoryId=${it.categoryId}` : "/products"
      : it.url || "/";
  return (
    // display:contents: sticky nav must travel the whole page,
    // not be trapped in this short wrapper (Space #app > nav.top).
    <div className="food-space" style={{ display: "contents" }}>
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
        <Link className="dock-cart" href="/cart" aria-label="Cart">{Ico.bag32}{cartCount > 0 && <span className="cb">{cartCount > 99 ? "99+" : cartCount}</span>}</Link>
        <button type="button" onClick={() => setSearchOpen(true)}>{Ico.search}<span>Search</span></button>
        <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("open-mobile-menu"))}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg><span>Menu</span></button>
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
