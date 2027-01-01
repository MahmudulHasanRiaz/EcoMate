"use client";
/** Food RECENTLY VIEWED — exact Space DOM (recent-sec/head/
 * nav/row). Slugs recorded by FoodHeader on PDP views; product
 * data (incl. image) fetched live from the engine API, so a
 * deleted/inactive product simply drops out. No recent views
 * = hidden, exactly like Space. */
import { useEffect, useRef, useState } from "react";
import ProductCard from "@/components/ProductCard";
import { getProductBySlug, toCardProduct } from "@/lib/api/products";
import "./food-space.css";

const Chev = ({ d }: { d: string }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);

export default function FoodRecent({ excludeSlug }: { excludeSlug?: string } = {}) {
  const [products, setProducts] = useState<any[]>([]);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(true);
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    let slugs: string[] = [];
    try { slugs = JSON.parse(localStorage.getItem("food-recent") || "[]"); } catch { slugs = []; }
    if (excludeSlug) slugs = slugs.filter((x) => x !== excludeSlug);
    if (!Array.isArray(slugs) || !slugs.length) return;
    Promise.all(slugs.slice(0, 8).map((slug) =>
      getProductBySlug(slug).then((p: any) => (p ? toCardProduct(p) : null)).catch(() => null),
    )).then((items) => { if (live) setProducts(items.filter(Boolean)); });
    return () => { live = false; };
  }, [excludeSlug]);

  const syncBtns = () => {
    const r = rowRef.current;
    if (!r) return;
    setCanPrev(r.scrollLeft > 1);
    setCanNext(r.scrollLeft + r.clientWidth < r.scrollWidth - 2);
  };
  useEffect(syncBtns, [products.length]);
  const scroll = (d: number) => {
    const r = rowRef.current;
    if (!r) return;
    r.scrollBy({ left: d * r.clientWidth, behavior: "smooth" });
    setTimeout(syncBtns, 450);
  };

  if (!products.length) return null;
  return (
    <div className="food-space">
      <section className="blk recent-sec"><div className="wrap">
        <div className="recent-head reveal">
          <h2 className="recent-title">RECENTLY <span className="hlbox">VIEWED</span></h2>
          <div className="recent-nav">
            <button type="button" aria-label="Previous recently viewed products" onClick={() => scroll(-1)} disabled={!canPrev}><Chev d="m14.5 5.5-6 6.5 6 6.5" /></button>
            <button type="button" aria-label="Next recently viewed products" onClick={() => scroll(1)} disabled={!canNext}><Chev d="m9.5 5.5 6 6.5-6 6.5" /></button>
          </div>
        </div>
        <div className="recent-row no-scrollbar" id="recentRow" ref={rowRef} onScroll={syncBtns}>
          {products.map((product, index) => (
            <ProductCard key={product.id} product={product} index={index} priority={false} variant="food" />
          ))}
        </div>
      </div></section>
    </div>
  );
}
