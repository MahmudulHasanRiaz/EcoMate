"use client";
/** Food hero — exact Space DOM: mobile timeline + story card,
 * desktop expanding panels, verbatim food-space.css, 4.5s
 * autoplay, tap zones, swipe, pause on press, reduced-motion
 * off. Slides are tenant config; template fallback slides are
 * the Space hero files under /templates/food/. */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import "./food-space.css";

export interface FoodSlide { image?: string; title?: string; subtitle?: string; alt?: string; href?: string }
const FALLBACK: FoodSlide[] = [
  { image: "/templates/food/hero-1.webp", title: "ভোর ৪টা", subtitle: "গাছে ওঠা" },
  { image: "/templates/food/hero-2.webp", title: "ভোর ৬টা", subtitle: "রস নিয়ে পথে" },
  { image: "/templates/food/hero-3.webp", title: "সকাল ৮টা", subtitle: "উঠোনে রস জ্বাল" },
  { image: "/templates/food/hero-4.webp", title: "দুপুর ১২টা", subtitle: "গুড় তৈরি" },
];
const Arrow = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9" /></svg>
);
export default function FoodHero({ slides, heading, subheading, ctaLabel, ctaHref }: {
  slides: FoodSlide[]; heading?: string; subheading?: string;
  ctaLabel?: string; ctaHref?: string; demoBadge?: string;
}) {
  const usable = (slides || []).filter((s) => s?.image);
  const list = usable.length ? usable : FALLBACK;
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const touchX = useRef<number | null>(null);
  useEffect(() => {
    if (paused || list.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(() => setActive((a) => (a + 1) % list.length), 4500);
    return () => clearInterval(t);
  }, [paused, list.length]);
  const slide = list[active] || {};
  const go = (d: number) => setActive((a) => (a + d + list.length) % Math.max(list.length, 1));
  const head = heading || "খেজুরের খাঁটি গুড়";
  const sub = subheading || "শীতের ভোরের রস, মাটির চুলায় জ্বাল।";
  const cta = ctaLabel && ctaHref ? { label: ctaLabel, href: slide.href || ctaHref } : { label: "অর্ডার করুন", href: "/products" };
  const bars = (
    <div className="story-bars" data-bars aria-hidden="true">
      {list.map((_, i) => (
        <span key={i}>{i < active ? <i></i> : i === active ? <i key={active} className="story-progress" style={{ animationDuration: "4500ms", animationPlayState: paused ? "paused" : "running" }}></i> : null}</span>
      ))}
    </div>
  );
  return (
    <div className="food-space">
      <section className="hero" aria-label={head}
        onPointerDown={() => setPaused(true)} onPointerUp={() => setPaused(false)} onPointerLeave={() => setPaused(false)}
        onKeyDown={(e) => { if (e.key === "ArrowRight") go(1); if (e.key === "ArrowLeft") go(-1); }}>
        <div className="hero-m">
          <div className="hero-m-head">
            <h1>{head}</h1><p className="sub">{sub}</p>
            <div className="timeline"><ol>
              <span className="tl-line"></span>
              <span className="tl-fill" id="tlFill" style={{ transform: `scaleX(${list.length > 1 ? active / (list.length - 1) : 0})` }}></span>
              {list.map((s, i) => {
                const at = list.length > 1 ? (i / (list.length - 1)) * 100 : 0;
                const above = i % 2 === 0;
                return (
                  <li key={i} className="tl-item" style={at === 100 ? { right: 0 } : { left: `${at}%` }}>
                    <button type="button" onClick={() => setActive(i)} aria-label={`${s.title || ""} · ${s.subtitle || ""}`} style={at === 100 ? { right: 0 } : { left: 0 }}>
                      <span className="tl-dot" data-dot={i} style={{
                        ...(at === 100 ? { right: 0 } : at === 0 ? { left: 0 } : { left: 0, transform: "translate(-50%,-50%)" }),
                        background: i === active ? "#f28c1b" : i < active ? "#3d1c0c" : "#f6f6f6",
                        borderColor: i === active ? "#f28c1b" : i < active ? "#3d1c0c" : "rgba(61,28,12,.4)",
                      }}></span>
                      <span className="tl-tick" style={{ ...(above ? { bottom: "calc(50% + 7px)" } : { top: "calc(50% + 7px)" }), ...(at === 100 ? { right: 4.5 } : at === 0 ? { left: 4.5 } : { left: 0 }) }}></span>
                      <span className="tl-label" style={{
                        ...(at === 0 ? { left: 0, alignItems: "flex-start", textAlign: "left" } : at === 100 ? { right: 0, alignItems: "flex-end", textAlign: "right" } : { transform: "translateX(-50%)", alignItems: "center", textAlign: "center" }),
                        ...(above ? { bottom: "calc(50% + 22px)" } : { top: "calc(50% + 22px)" }),
                      } as React.CSSProperties}>
                        <span className="t">{s.title}</span><span className={`s${i === active ? " on" : ""}`}>{s.subtitle}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol></div>
          </div>
          <div className="hero-m-card" id="heroCardM"
            onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
            onTouchEnd={(e) => { if (touchX.current === null) return; const dx = e.changedTouches[0].clientX - touchX.current; if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1); touchX.current = null; }}>
            {list.map((s, i) => (
              <div key={i} className={`hero-slide${i === active ? " on" : ""}`} data-slide={i}>
                <img src={s.image} alt={s.alt || s.title || ""} draggable={false} {...(i === 0 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} />
                <div className="hero-grad"></div>
                <div className="hero-slide-txt"><p className="ttl">{s.title}</p><p className="cap">{s.subtitle}</p></div>
              </div>
            ))}
            {bars}
            <button type="button" className="tap-prev" aria-label="আগের ছবি" onClick={() => go(-1)}></button>
            <button type="button" className="tap-next" aria-label="পরের ছবি" onClick={() => go(1)}></button>
            <div className="hero-m-cta"><span className="lab">শীতের নতুন<b>খেজুরের গুড়</b></span><Link className="btn-order-m" href={cta.href}>{cta.label} <Arrow /></Link></div>
          </div>
        </div>
        <div className="hero-d">
          <div className="hero-d-head"><div><h1>{head}</h1><p className="sub">{sub}</p></div>
            <Link className="btn-order-d" href={cta.href}>{cta.label} <Arrow /></Link></div>
          <div className="hero-panels" id="heroPanels">
            {list.map((s, i) => (
              <button key={i} type="button" className={`panel${i === active ? " on" : ""}`} data-panel={i}
                style={{ flexGrow: i === active ? 3.6 : 1 }} onClick={() => setActive(i)} aria-label={`${s.title || ""} · ${s.subtitle || ""}`}>
                <img src={s.image} alt={s.alt || s.title || ""} draggable={false} {...(i === 0 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} />
                <div className="panel-grad"></div>
                <div className="panel-mini"><span className="t">{s.title}</span><b>{s.subtitle}</b></div>
                <div className="panel-full">{bars}<span className="when">{s.title} · {s.subtitle}</span>
                  <div className="txt"><p className="ttl">{s.title}</p><p className="cap">{s.subtitle}</p></div></div>
              </button>
            ))}
          </div>
          <div className="hero-under" id="heroUnder">
            {list.map((_, i) => <span key={i} data-under={i} className={i === active ? "on" : ""} style={{ flexGrow: i === active ? 3.6 : 1 }}></span>)}
          </div>
        </div>
      </section>
    </div>
  );
}
