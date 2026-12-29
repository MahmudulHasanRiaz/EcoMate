"use client";
/**
 * Food timeline hero anatomy (A3, mangolover story slider):
 * mobile = story panels first with progress bars overlaid on
 * top, copy + CTA below (never under the dock); desktop = copy
 * left, expanding panels right (active flex 3.6, radius 22).
 * 4.5s autoplay, tap zones, swipe, arrow keys, pause on press,
 * reduced-motion off. Slides are tenant config; demo slides
 * (A5 ghost, signed preview only) render as labelled gradient
 * panels — no fake photo is ever implied.
 */
import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import styles from "./food.module.css";

export interface FoodSlide { image?: string; title?: string; subtitle?: string; alt?: string; href?: string }

export default function FoodHero({ slides, heading, subheading, ctaLabel, ctaHref, demoBadge }: {
  slides: FoodSlide[]; heading?: string; subheading?: string;
  ctaLabel?: string; ctaHref?: string; demoBadge?: string;
}) {
  const usable = (slides || []).filter((s) => s?.image || s?.title);
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const touchX = useRef<number | null>(null);
  useEffect(() => {
    if (paused || usable.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(() => setActive((a) => (a + 1) % usable.length), 4500);
    return () => clearInterval(t);
  }, [paused, usable.length]);
  if (!usable.length && !heading) return null;
  const slide = usable[active] || {};
  const title = slide.title || heading || "";
  const go = (d: number) =>
    setActive((a) => (a + d + usable.length) % Math.max(usable.length, 1));

  const timeline = usable.length > 1 ? (
    <div className={styles.timeline} role="tablist" aria-label="Slides">
      {usable.map((s, i) => (
        <button key={i} type="button" role="tab" aria-selected={i === active}
          aria-label={s.title || `Slide ${i + 1}`}
          className={`${styles.timelineDot} ${i === active ? styles.timelineOn : ""}`}
          onClick={() => setActive(i)}>
          <span className={styles.timelineBar}>
            <span key={active} className={i === active && !paused ? styles.timelineFill : i < active ? styles.timelineDone : ""} />
          </span>
          {s.title ? <span className={styles.timelineLabel}>{s.title}</span> : null}
        </button>
      ))}
    </div>
  ) : null;

  return (
    <section className={styles.hero} aria-label={title || "Featured"}
      onPointerDown={() => setPaused(true)} onPointerUp={() => setPaused(false)}
      onPointerLeave={() => setPaused(false)}
      onKeyDown={(e) => { if (e.key === "ArrowRight") go(1); if (e.key === "ArrowLeft") go(-1); }}>
      <div className={styles.heroInner}>
        <div className={styles.heroCopy}>
          {demoBadge ? <span className={styles.demoBadge}>{demoBadge}</span> : null}
          {title ? <h1 className={styles.heroTitle}>{title}</h1> : null}
          {(slide.subtitle || subheading) ? <p className={styles.heroSub}>{slide.subtitle || subheading}</p> : null}
          {ctaLabel && ctaHref ? <Link href={ctaHref} className={styles.heroCta}>{ctaLabel}</Link> : null}
          <div className={styles.timelineDesktop}>{timeline}</div>
        </div>
        {usable.length ? (
          <div className={styles.panels}
            onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
            onTouchEnd={(e) => {
              if (touchX.current === null) return;
              const dx = e.changedTouches[0].clientX - touchX.current;
              if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1);
              touchX.current = null;
            }}>
            {usable.map((s, i) => (
              <button key={i} type="button" aria-label={s.title || `Slide ${i + 1}`}
                aria-current={i === active || undefined}
                className={`${styles.panel} ${i === active ? styles.panelOn : ""} ${s.image ? "" : styles.panelDemo}`}
                data-demo-index={i % 4}
                onClick={() => setActive(i)}>
                {s.image ? <Image src={s.image} alt={s.alt || s.title || ""} fill
                  sizes="(max-width: 768px) 100vw, 60vw" priority={i === 0} /> : null}
                {s.title ? <span className={styles.panelLabel}>{s.title}</span> : null}
              </button>
            ))}
            <div className={styles.timelineMobile}>{timeline}</div>
            <button type="button" aria-label="Previous slide" className={`${styles.tapZone} ${styles.tapPrev}`}
              onClick={() => go(-1)} />
            <button type="button" aria-label="Next slide" className={`${styles.tapZone} ${styles.tapNext}`}
              onClick={() => go(1)} />
          </div>
        ) : null}
      </div>
    </section>
  );
}
