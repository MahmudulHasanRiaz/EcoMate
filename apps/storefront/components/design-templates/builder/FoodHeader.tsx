"use client";
/** Food header — exact Space DOM (announce/nav/dock) plus the
 * Space overlays (search/menu/cart drawer/toast) with verbatim
 * food-space.css. Amount/logo/categories/socials/phone are
 * tenant config truth; absent = hidden. Cart/search run on the
 * engine (CartContext, product API) — checkout itself is the
 * engine checkout page (single-column variant), never fake. */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { getItemKey, useCart } from "@/context/CartContext";
import { useStorefrontConfig } from "@/context/StorefrontConfigContext";
import { openCheckoutPopup } from "@/lib/design-templates/checkout-style";
import { StoreBrand } from "@/components/StoreBrand";
import { getMenuCategories, getProductCards } from "@/lib/api/products";
import { sortFoodCats } from "@/lib/design-templates/food-cats";
import "./food-space.css";


const Ico = {
  menu: <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 7h16M4 12h16M4 17h16" /></svg>,
  menu20: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" style={{ transform: "scale(1.25)", opacity: 0.7 }}><path d="M4 7h16M4 12h16M4 17h16" /></svg>,
  search: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>,
  bag: <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="M5.5 8h13l-1 12.5H6.5L5.5 8Z" /><path d="M9 10.5V6a3 3 0 0 1 6 0v4.5" strokeLinecap="round" /></svg>,
  bag32: <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="M5.5 8h13l-1 12.5H6.5L5.5 8Z" /><path d="M9 10.5V6a3 3 0 0 1 6 0v4.5" strokeLinecap="round" /></svg>,
  home: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"><path d="m3 10.5 9-7.5 9 7.5V21h-6v-6H9v6H3z" /></svg>,
  grid: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></svg>,
  arrowR: <svg width="27" height="27" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M4 12h16m-6-6 6 6-6 6" /></svg>,
  arrowL: <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 12H4m6-6-6 6 6 6" /></svg>,
  arrowUR: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 18 18 6M8 6h10v10" /></svg>,
  x: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg>,
  x19: <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg>,
  x16: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg>,
};

type Cat = { id?: string; slug: string; name: string };

export default function FoodHeader({ settings }: {
  settings?: { showSearch?: boolean; showCategories?: boolean; sticky?: boolean };
}) {
  const { cartCount, cartTotal, items, updateQuantity, removeFromCart, isCartOpen, setIsCartOpen } = useCart();
  const { config } = useStorefrontConfig();
  const pathname = usePathname();
  const router = useRouter();
  const [searchOpen, setSearchOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<"main" | "collections">("main");
  const [toast, setToast] = useState<{ name: string; size: string; image: string } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuItems = config.menu?.header?.items || [];
  const [cats, setCats] = useState<Cat[]>([]);
  useEffect(() => {
    let live = true;
    getMenuCategories()
      .then((list) => {
        if (!live) return;
        setCats(sortFoodCats((list as any[])
          .filter((c) => c?.slug && c?.name && c.slug !== "uncategorized")
          .slice(0, 24)));
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  const navItems = menuItems.length
    ? menuItems
    : cats.slice(0, 8).map((c) => ({ id: c.id ?? c.slug, label: c.name, type: "category", slug: c.slug }));
  const freeMin = config.delivery?.freeDeliveryMin || 0;
  const sym = config.currency?.symbol || "৳";

  const anyOverlay = searchOpen || menuOpen || isCartOpen;
  useEffect(() => {
    if (!anyOverlay) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setSearchOpen(false); setMenuOpen(false); setIsCartOpen(false); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.body.style.overflow = prev; document.removeEventListener("keydown", onKey); };
  }, [anyOverlay, setIsCartOpen]);

  useEffect(() => {
    const openSearch = () => setSearchOpen(true);
    const openMenu = () => { setMenuView("main"); setMenuOpen(true); };
    window.addEventListener("open-mobile-search", openSearch);
    window.addEventListener("open-mobile-menu", openMenu);
    return () => {
      window.removeEventListener("open-mobile-search", openSearch);
      window.removeEventListener("open-mobile-menu", openMenu);
    };
  }, []);

  // Space showToast: 3.5s, pause on hover/focus, dock pulse on
  // expiry (mobile). ProductCard/PDP dispatch the event.
  useEffect(() => {
    const onAdded = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      setToast({ name: d.name || "", size: d.size || "", image: d.image || "" });
    };
    window.addEventListener("food-added-to-cart", onAdded);
    return () => window.removeEventListener("food-added-to-cart", onAdded);
  }, []);
  const armToast = () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      setToast(null);
      if (window.innerWidth < 768) {
        const d = document.querySelector(".food-space .dock-cart");
        if (d) { d.classList.remove("cart-dock-pulse"); void (d as HTMLElement).offsetWidth; d.classList.add("cart-dock-pulse"); }
      }
    }, 3500);
  };
  useEffect(() => {
    if (toast) armToast();
    return () => { if (toastTimer.current) clearTimeout(toastTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast]);

  // Space initReveal + initDock + catAutoInit.
  useEffect(() => {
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

    // Category row streams in behind Suspense; observe until it
    // lands, then run Space catAutoInit (2.5s, pause on
    // hover/touch, off under reduced-motion).
    let catTimer: ReturnType<typeof setInterval> | null = null;
    let catPaused = false;
    let row: HTMLElement | null = null;
    const on = () => { catPaused = true; };
    const off = () => { catPaused = false; };
    const attachCat = () => {
      const el = document.getElementById("catRow");
      if (!el || el === row) return;
      row = el;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      row.addEventListener("pointerenter", on);
      row.addEventListener("pointerleave", off);
      row.addEventListener("touchstart", on, { passive: true });
      row.addEventListener("touchend", off, { passive: true });
      if (catTimer) clearInterval(catTimer);
      catTimer = setInterval(() => {
        if (!row || catPaused || !document.body.contains(row)) return;
        if (row.scrollWidth <= row.clientWidth + 4) return;
        const step = Math.max(row.clientWidth * 0.34, 104);
        if (row.scrollLeft + row.clientWidth >= row.scrollWidth - 4) row.scrollTo({ left: 0, behavior: "smooth" });
        else row.scrollBy({ left: step, behavior: "smooth" });
      }, 2500);
    };
    attachCat();
    const catMo = new MutationObserver(attachCat);
    catMo.observe(document.body, { childList: true, subtree: true });

    const dock = document.getElementById("dock");
    const onScroll = () => {
      if (!dock) return;
      const max = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
      dock.classList.toggle("hide", window.innerHeight + window.scrollY >= max - 24);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      io?.disconnect(); mo.disconnect(); catMo.disconnect();
      if (catTimer) clearInterval(catTimer);
      window.removeEventListener("scroll", onScroll);
    };
  }, [pathname]);

  // Space recent[]: viewed product slugs (max 8, newest first).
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
      ? it.slug ? `/category/${it.slug}` : it.categoryId ? `/products?categoryId=${it.categoryId}` : "/products"
      : it.url || "/";
  const wa = (config.social?.whatsapp || config.order?.whatsapp || "").replace(/[^0-9]/g, "");
  const phone = config.store?.phone || config.order?.callNumber || "";
  const deskLinks: [string, string][] = [
    ["Home", "/"], ["Products", "/products"],
    ...cats.slice(0, 8).map((c): [string, string] => [c.name, `/category/${c.slug}`]),
    ["Top Selling Products - সেরা বিক্রিত পণ্য", "/products?sort=popularity"],
    ["Track Order", "/orders"], ["Contact Us", "/support"],
  ];

  return (
    // display:contents: sticky nav must travel the whole page,
    // not be trapped in this short wrapper (Space #app > nav.top).
    <div className="food-space" style={{ display: "contents" }}>
      {freeMin > 0 && (
        <div className="announce"><div className="announce-in"><p>Free shipping on orders over <strong>৳{Math.round(freeMin)}</strong> <span aria-hidden="true">—</span> <Link href="/products">Shop now</Link></p></div></div>
      )}
      <nav className="top" data-header-variant="food-bar" style={settings?.sticky === false ? { position: "relative" } : undefined}>
        <div className="nav-in">
          <div className="nav-left">
            <div className="nav-burger"><button type="button" className="icon-btn" aria-label="Open menu" onClick={() => { setMenuView("main"); setMenuOpen(true); }}>{Ico.menu}</button></div>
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
            <button type="button" className="icon-btn" aria-label="Cart" onClick={() => setIsCartOpen(true)}>
              {Ico.bag}
              {cartCount > 0 && <span className="cart-badge">{cartCount > 99 ? "99+" : cartCount}</span>}
            </button>
          </div>
        </div>
      </nav>
      <nav className="dock" id="dock" aria-label="Mobile navigation">
        <Link href="/" className={pathname === "/" ? "on" : ""}>{Ico.home}<span>Home</span></Link>
        <Link href="/products" className={pathname === "/products" ? "on" : ""}>{Ico.grid}<span>Products</span></Link>
        <button type="button" className="dock-cart" aria-label="Cart" onClick={() => setIsCartOpen(true)}>{Ico.bag32}{cartCount > 0 && <span className="cb">{cartCount > 99 ? "99+" : cartCount}</span>}</button>
        <button type="button" onClick={() => setSearchOpen(true)}>{Ico.search}<span>Search</span></button>
        <button type="button" onClick={() => { setMenuView("main"); setMenuOpen(true); }}>{Ico.menu20}<span>Menu</span></button>
      </nav>

      {searchOpen && (
        <FoodSearch onClose={() => setSearchOpen(false)}
          onGo={(href) => { setSearchOpen(false); router.push(href); }} />
      )}

      {menuOpen && (
        <div className="menu-wrap">
          <div className="scrim" onClick={() => setMenuOpen(false)}></div>
          <div className="menu-box">
            <div className="menu-m">
              <button type="button" className="menu-close" aria-label="Close menu" onClick={() => setMenuOpen(false)}>{Ico.x}</button>
              {menuView === "main" ? (
                <>
                  <nav className="menu-links" aria-label="Mobile menu">
                    <Link href="/" onClick={() => setMenuOpen(false)}><span>Home <span className="bn">/ হোম</span></span>{Ico.arrowR}</Link>
                    <Link href="/products" onClick={() => setMenuOpen(false)}><span>Products <span className="bn">/ পণ্যসমূহ</span></span>{Ico.arrowR}</Link>
                    <Link href="/products?sort=popularity" onClick={() => setMenuOpen(false)}><span>Top Selling Products <span className="bn">/ সেরা বিক্রিত পণ্য</span></span>{Ico.arrowR}</Link>
                    <button type="button" onClick={() => setMenuView("collections")}><span>Collection <span className="bn">/ ক্যাটাগরিসমূহ</span></span>{Ico.arrowR}</button>
                  </nav>
                  <div className="menu-social">
                    {config.social?.facebook ? <a href={config.social.facebook} target="_blank" rel="noopener noreferrer">Facebook</a> : null}
                    {config.social?.instagram ? <a href={config.social.instagram} target="_blank" rel="noopener noreferrer">Instagram</a> : null}
                    {wa ? <a href={`https://api.whatsapp.com/send/?phone=${wa}`} target="_blank" rel="noopener noreferrer">WhatsApp</a> : null}
                    {phone ? <a href={`tel:${phone}`}>Call {config.store?.name || "Store"} Team</a> : null}
                  </div>
                </>
              ) : (
                <div className="menu-collections">
                  <button type="button" className="back" onClick={() => setMenuView("main")}>{Ico.arrowL} Back</button>
                  <h2>Collections</h2>
                  <nav>
                    {cats.slice(0, 8).map((c) => (
                      <Link key={c.slug} href={`/category/${c.slug}`} onClick={() => setMenuOpen(false)}>{c.name}</Link>
                    ))}
                  </nav>
                </div>
              )}
            </div>
            <div className="menu-d">
              <button type="button" className="menu-close" aria-label="Close menu" onClick={() => setMenuOpen(false)}>{Ico.x}</button>
              <div className="menu-d-links">
                {deskLinks.map(([label, href], i) => (
                  <div key={label} style={{ animationDelay: `${i * 0.06 + 0.2}s` }}>
                    <Link href={href} onClick={() => setMenuOpen(false)}>{label}</Link>
                  </div>
                ))}
              </div>
              <div className="menu-d-foot">
                <div className="ln"></div>
                <div className="ship-to"><span style={{ display: "flex", alignItems: "center", gap: 12 }}>Shipping to: <span className="bd"><span>BD</span> Bangladesh</span></span></div>
                <div className="menu-copy">{config.footer?.copyright?.trim() || `© ${new Date().getFullYear()} ${config.store?.name || ""}`}</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {isCartOpen && (
        <div className="overlay">
          <div className="scrim" onClick={() => setIsCartOpen(false)}></div>
          <aside className="cart-drawer" aria-label="Cart">
            <div className="cart-head"><div className="cart-head-in">
              <div><span className="t">Your Cart</span><span className="c">{cartCount} {cartCount === 1 ? "Item" : "Items"}</span></div>
              <button type="button" className="cart-close" aria-label="Close cart" onClick={() => setIsCartOpen(false)}>
                {typeof window !== "undefined" && window.innerWidth >= 768 ? Ico.x16 : Ico.x}
              </button>
            </div></div>
            {!items.length ? (
              <div className="cart-items"><div className="cart-empty">
                <h3>Your cart is empty</h3><p>Discover our curated collection</p>
                <Link href="/products" onClick={() => setIsCartOpen(false)}>Continue Shopping</Link>
              </div></div>
            ) : (
              <>
                <div className="cart-items">
                  {items.map((item, idx) => {
                    const key = getItemKey(item);
                    const min = item.slug === "date-palm-patali-gur" ? 2 : 1;
                    const size = item.variantLabel
                      || item.variantAttributes?.map((a) => a.value).filter(Boolean).join(" / ")
                      || "";
                    return (
                      <div key={key} className="cart-item" style={{ animationDelay: `${idx * 0.055}s` }}>
                        <span className="th">{item.image ? <img src={item.image} alt="" /> : null}</span>
                        <div className="body">
                          <div className="nm">{item.name}</div>
                          {size ? <div className="sz">Size: {size}</div> : null}
                          <div className="pr">{sym}{item.price.toLocaleString("en-US")}</div>
                          <div className="row">
                            <div className="mini-qty">
                              <button type="button" disabled={item.quantity <= min} aria-label="কমান"
                                onClick={() => updateQuantity(key, Math.max(min, item.quantity - 1))}>−</button>
                              <span className="n">{item.quantity}</span>
                              <button type="button" disabled={item.quantity >= 10} aria-label="বাড়ান"
                                onClick={() => updateQuantity(key, Math.min(10, item.quantity + 1))}>+</button>
                            </div>
                            <button type="button" className="remove-btn" onClick={() => removeFromCart(key)}>Remove</button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="cart-foot">
                  <div className="subtotal-row"><span className="lab">Subtotal</span><span className="val">{sym}{cartTotal.toLocaleString("en-US")}</span></div>
                  <p className="cart-note">Shipping and taxes calculated at checkout</p>
                  <button type="button" className="btn-checkout"
                    onClick={() => { setIsCartOpen(false); if (!openCheckoutPopup(config.themeDocument)) router.push("/checkout"); }}>
                    Proceed to Checkout {Ico.arrowUR}
                  </button>
                  <button type="button" className="btn-continue" onClick={() => setIsCartOpen(false)}>Continue Shopping</button>
                </div>
              </>
            )}
          </aside>
        </div>
      )}

      {toast && (
        <div className="toast" role="status"
          onMouseEnter={() => { if (toastTimer.current) clearTimeout(toastTimer.current); }}
          onMouseLeave={armToast} onFocus={() => { if (toastTimer.current) clearTimeout(toastTimer.current); }} onBlur={armToast}>
          <div className="toast-in">
            <span className="th">{toast.image ? <img src={toast.image} alt="" /> : null}<span className="ck">✓</span></span>
            <span className="tx">
              <span className="t" style={{ display: "block" }}>Added to cart</span>
              <span className="s" style={{ display: "block" }}>{toast.name}{toast.size ? ` · ${toast.size}` : ""}</span>
            </span>
            <button type="button" className="view" onClick={() => { setToast(null); setIsCartOpen(true); }}>View cart</button>
            <span className="bar"></span>
          </div>
        </div>
      )}
    </div>
  );
}

function FoodSearch({ onClose, onGo }: { onClose: () => void; onGo: (href: string) => void }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState<any[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 60);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const needle = q.trim();
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      getProductCards({
        search: needle || undefined, perPage: 5, isActive: true,
        sort: "createdAt", order: "asc", signal: ctrl.signal,
      })
        .then((res) => setItems(res.data || []))
        .catch(() => {});
    }, needle ? 200 : 0);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q]);
  return (
    <div className="overlay">
      <div className="scrim" onClick={onClose}></div>
      <div className="search-wrap">
        <div className="search-box" onClick={(e) => e.stopPropagation()}>
          <form className="search-form" onSubmit={(e) => {
            e.preventDefault();
            onGo(q.trim() ? `/products?search=${encodeURIComponent(q.trim())}` : "/products");
          }}>
            {Ico.search}
            <input ref={inputRef} placeholder="Search products" aria-label="Search products"
              autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
            <button type="button" aria-label="Close search" onClick={onClose}
              style={{ padding: 4, borderRadius: "50%", color: "rgba(0,0,0,.5)" }}>{Ico.x19}</button>
          </form>
          <div className="search-body">
            <p className="lab">{q.trim() ? "Suggestions" : "Popular searches"}</p>
            <div>
              {items.length ? items.map((p) => (
                <button key={p.id} type="button" className="sugg"
                  onClick={() => onGo(`/products/${p.slug || p.id}`)}>
                  <span className="l">
                    <span className="th">{p.image ? <img src={p.image} alt="" /> : null}</span>
                    <span className="nm">{p.name}</span>
                  </span>
                  <span style={{ color: "rgba(0,0,0,.35)", marginLeft: 12, display: "inline-flex" }}>{Ico.arrowUR}</span>
                </button>
              )) : (
                <p style={{ padding: "8px 12px", fontSize: 14, color: "rgba(0,0,0,.45)" }}>No matching products.</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
