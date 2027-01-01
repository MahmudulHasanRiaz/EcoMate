"use client";
/** Food hero — exact Space DOM: mobile timeline + story card,
 * desktop expanding panels, verbatim food-space.css, 4.5s
 * autoplay, tap zones, swipe, pause on press, reduced-motion
 * off. Slides are tenant config; template fallback slides are
 * the Space hero files under /templates/food/. */
import { useRef, useState } from "react";
import Link from "next/link";
import "./food-space.css";

export interface FoodSlide { image?: string; title?: string; subtitle?: string; time?: string; step?: string; caption?: string; at?: number; alt?: string; href?: string }
// Space HERO verbatim (food.js): time/step/title/caption/at.
const FALLBACK: FoodSlide[] = [
  { image: "/templates/food/hero-1.webp", alt: "গ্রামের পটভূমিতে ফুড লাভার খেজুরের বীজ গুড় ও ঝোলা গুড়ের জার, পাটালি ও মাটির বাটিতে গুড়", title: "শীতের প্রথম ব্যাচ", step: "রস নামানো", time: "ভোর ৪টা", at: 0, caption: "গ্রামের গাছিদের হাতে বানানো খেজুরের গুড়" },
  { image: "/templates/food/hero-2.webp", alt: "ফুড লাভার খেজুরের ঝোলা গুড়ের জার ও চামচে গুড়", title: "ঝোলা গুড়", step: "ঝোলা গুড়", time: "সকাল ৮টা", at: 50, caption: "রুটি, মুড়ি আর পায়েসে এক চামচ" },
  { image: "/templates/food/hero-3.webp", alt: "ফুড লাভার খেজুরের বীজ গুড়ের জার", title: "বীজ গুড়", step: "বীজ গুড়", time: "সকাল ১০টা", at: 75, caption: "দানাদার আর ঘন, পিঠার জন্য সেরা" },
  { image: "/templates/food/hero-4.webp", alt: "তালপাতার উপর খেজুরের পাটালি", title: "পাটালি", step: "পাটালি", time: "দুপুর ১২টা", at: 100, caption: "ভেতরে দানাদার, শীতের সকালের সঙ্গী" },
];
const Arrow = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 12h16m-6-6 6 6-6 6" /></svg>
);
export default function FoodHero({ slides, heading, subheading, ctaLabel, ctaHref }: {
  slides: FoodSlide[]; heading?: string; subheading?: string;
  ctaLabel?: string; ctaHref?: string; demoBadge?: string;
}) {
  const usable = (slides || []).filter((s) => s?.image);
  const list = usable.length ? usable : FALLBACK;
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  // Space heroRender recreates the story-progress bar on every
  // pause/resume, restarting the 4.5s slide timer; the epoch
  // key reproduces that (bar and slide can never desync).
  const [barEpoch, setBarEpoch] = useState(0);
  const touchX = useRef<number | null>(null);
  const setPause = (v: boolean) => {
    setPaused((prev) => {
      if (prev !== v) setBarEpoch((e) => e + 1);
      return v;
    });
  };
  const slide = list[active] || {};
  const go = (d: number) => setActive((a) => (a + d + list.length) % Math.max(list.length, 1));
  const head = heading || "খেজুরের\nখাঁটি গুড়";
  const headNode = head.split("\n").map((part, i) => <span key={i}>{i > 0 ? <br /> : null}{part}</span>);
  const sub = subheading || "শীতের ভোরের রস, মাটির চুলায় জ্বাল।";
  const cta = ctaLabel && ctaHref ? { label: ctaLabel, href: ctaHref } : { label: "অর্ডার করুন", href: "/category/jaggery" };
  const bars = (
    <div className="story-bars" data-bars aria-hidden="true">
      {list.map((_, i) => (
        <span key={i}>{i < active ? <i></i> : i === active ? <i key={`${active}-${barEpoch}`} className="story-progress" style={{ animationDuration: "4500ms", animationPlayState: paused ? "paused" : "running" }} onAnimationEnd={() => { if (!paused && list.length > 1) setActive((active + 1) % list.length); }}></i> : null}</span>
      ))}
    </div>
  );
  return (
    <div className="food-space">
      <section className="hero" aria-label={head}
        onKeyDown={(e) => { if (e.key === "ArrowRight") go(1); if (e.key === "ArrowLeft") go(-1); }}>
        <div className="hero-m">
          <div className="hero-m-head">
            <h1>{headNode}</h1><p className="sub">{sub}</p>
            <div className="timeline"><ol>
              <span className="tl-line"></span>
              <span className="tl-fill" id="tlFill" style={{ transform: `scaleX(${typeof slide.at === "number" ? slide.at / 100 : list.length > 1 ? active / (list.length - 1) : 0})` }}></span>
              {list.map((s, i) => {
                const at = typeof s.at === "number" ? s.at : list.length > 1 ? (i / (list.length - 1)) * 100 : 0;
                const above = i % 2 === 0;
                return (
                  <li key={i} className="tl-item" style={at === 100 ? { right: 0 } : { left: `${at}%` }}>
                    <button type="button" onClick={() => setActive(i)} aria-label={`${s.time || s.title || ""} · ${s.step || s.subtitle || ""}`} style={at === 100 ? { right: 0 } : { left: 0 }}>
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
                        <span className="t">{s.time || s.title}</span><span className={`s${i === active ? " on" : ""}`}>{s.step || s.subtitle}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol></div>
          </div>
          <div className="hero-m-card" id="heroCardM"
            onPointerDown={(e) => { if (!(e.target as HTMLElement).closest("a")) setPause(true); }}
            onPointerUp={() => setPause(false)} onPointerLeave={() => setPause(false)} onPointerCancel={() => setPause(false)}
            onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
            onTouchEnd={(e) => { if (touchX.current === null) return; const dx = e.changedTouches[0].clientX - touchX.current; if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1); touchX.current = null; }}>
            {list.map((s, i) => (
              <div key={i} className={`hero-slide${i === active ? " on" : ""}`} data-slide={i}>
                <img src={s.image} alt={s.alt || s.title || ""} draggable={false} {...(i === 0 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} />
                <div className="hero-grad"></div>
                <div className="hero-slide-txt"><p className="ttl">{s.title}</p><p className="cap">{s.caption || s.subtitle}</p></div>
              </div>
            ))}
            {bars}
            <button type="button" className="tap-prev" aria-label="আগের ছবি" onClick={() => go(-1)}></button>
            <button type="button" className="tap-next" aria-label="পরের ছবি" onClick={() => go(1)}></button>
            <div className="hero-m-cta"><span className="lab">শীতের নতুন<b>খেজুরের গুড়</b></span><Link className="btn-order-m" href={cta.href}>{cta.label} <Arrow /></Link></div>
          </div>
        </div>
        <div className="hero-d">
          <div className="hero-d-head"><div><h1>{headNode}</h1><p className="sub">{sub}</p></div>
            <Link className="btn-order-d" href={cta.href}>{cta.label} <Arrow /></Link></div>
          <div className="hero-panels" id="heroPanels"
            onPointerDown={() => setPause(true)}
            onPointerUp={() => setPause(false)} onPointerLeave={() => setPause(false)} onPointerCancel={() => setPause(false)}>
            {list.map((s, i) => (
              <button key={i} type="button" className={`panel${i === active ? " on" : ""}`} data-panel={i}
                style={{ flexGrow: i === active ? 3.6 : 1 }} onClick={() => setActive(i)} aria-label={`${s.time || s.title || ""} · ${s.step || s.subtitle || ""}`}>
                <img src={s.image} alt={s.alt || s.title || ""} draggable={false} {...(i === 0 ? { fetchPriority: "high" as const } : { loading: "lazy" as const })} />
                <div className="panel-grad"></div>
                <div className="panel-mini"><span className="t">{s.time || s.title}</span><b>{s.step || s.subtitle}</b></div>
                <div className="panel-full">{bars}<span className="when">{s.time || s.title} · {s.step || s.subtitle}</span>
                  <div className="txt"><p className="ttl">{s.title}</p><p className="cap">{s.caption || s.subtitle}</p></div></div>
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
