"use client";
/**
 * Food Lover timeline hero (Boss 2026-12-29): exact reference
 * behaviour — 4.5s story autoplay, progress bars, tap prev/next
 * zones, pause on press, timeline dots; desktop expanding panels
 * (active flex-grow 3.6, radius 22). Slides are tenant config
 * (hero slides); no slide = hidden. Reduced-motion: no autoplay.
 */
import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import styles from "./food.module.css";

export interface FoodSlide { image?: string; title?: string; subtitle?: string; alt?: string; href?: string }

export default function FoodHero({ slides, heading, subheading, ctaLabel, ctaHref }: {
  slides: FoodSlide[]; heading?: string; subheading?: string; ctaLabel?: string; ctaHref?: string;
}) {
  const usable = (slides || []).filter((s) => s?.image || s?.title);
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (paused || usable.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    timer.current = setInterval(() => setActive((a) => (a + 1) % usable.length), 4500);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [paused, usable.length]);
  if (!usable.length && !heading) return null;
  const slide = usable[active] || {};
  const title = slide.title || heading || "";
  return (
    <section className={styles.hero} aria-label={title || "Featured"}
      onPointerDown={() => setPaused(true)} onPointerUp={() => setPaused(false)}
      onPointerLeave={() => setPaused(false)}>
      <div className={styles.heroInner}>
        <div className={styles.heroCopy}>
          {title ? <h1 className={styles.heroTitle}>{title}</h1> : null}
          {(slide.subtitle || subheading) ? <p className={styles.heroSub}>{slide.subtitle || subheading}</p> : null}
          {ctaLabel && ctaHref ? <Link href={ctaHref} className={styles.heroCta}>{ctaLabel}</Link> : null}
          {usable.length > 1 ? (
            <div className={styles.timeline} role="tablist" aria-label="Slides">
              {usable.map((s, i) => (
                <button key={i} type="button" role="tab" aria-selected={i === active}
                  aria-label={s.title || `Slide ${i + 1}`}
                  className={`${styles.timelineDot} ${i === active ? styles.timelineOn : ""}`}
                  onClick={() => setActive(i)}>
                  <span className={styles.timelineBar}>
                    <span className={i === active && !paused ? styles.timelineFill : ""} />
                  </span>
                  {s.title ? <span className={styles.timelineLabel}>{s.title}</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {usable.some((s) => s.image) ? (
        <div className={styles.panels}>
          {(usable.length ? usable : [{ image: "", title }]).map((s, i) => (
            <button key={i} type="button" aria-label={s.title || `Slide ${i + 1}`}
              className={`${styles.panel} ${i === active ? styles.panelOn : ""}`}
              onClick={() => setActive(i)}>
              {s.image ? <Image src={s.image} alt={s.alt || s.title || ""} fill
                sizes="(max-width: 768px) 100vw, 60vw" priority={i === 0} /> : null}
              {s.title ? <span className={styles.panelLabel}>{s.title}</span> : null}
            </button>
          ))}
          <button type="button" aria-label="Previous slide" className={`${styles.tapZone} ${styles.tapPrev}`}
            onClick={() => setActive((a) => (a - 1 + usable.length) % Math.max(usable.length, 1))} />
          <button type="button" aria-label="Next slide" className={`${styles.tapZone} ${styles.tapNext}`}
            onClick={() => setActive((a) => (a + 1) % Math.max(usable.length, 1))} />
        </div>
        ) : null}
      </div>
    </section>
  );
}
