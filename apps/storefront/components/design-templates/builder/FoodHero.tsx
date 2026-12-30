"use client";
/**
 * Food hero = mangolover.com.bd exact anatomy (Boss 2026-12-30):
 * LIGHT #F6F6F6 field, big brown headline + sub top-left, timeline
 * (line/dots/labels) under the head on mobile, brown pill CTA
 * right of the head on desktop; below the head a single 4:5 story
 * card on mobile (story bars, slide title/caption, white CTA pill
 * with orange order button inside the card) and expanding panels
 * (active flex 3.6, radius 22) + under-lines on desktop.
 * 4.5s autoplay, tap zones, swipe, arrow keys, pause on press,
 * reduced-motion off. Slides are tenant config; demo slides
 * (signed preview only) render as labelled gradient panels.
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
  const go = (d: number) =>
    setActive((a) => (a + d + usable.length) % Math.max(usable.length, 1));
  const cta = ctaLabel && ctaHref ? { label: ctaLabel, href: slide.href || ctaHref } : null;

  return (
    <section className={styles.hero} aria-label={heading || slide.title || "Featured"}
      onPointerDown={() => setPaused(true)} onPointerUp={() => setPaused(false)}
      onPointerLeave={() => setPaused(false)}
      onKeyDown={(e) => { if (e.key === "ArrowRight") go(1); if (e.key === "ArrowLeft") go(-1); }}>
      <div className={styles.heroInner}>
        <div className={styles.heroHead}>
          <div>
            {demoBadge ? <span className={styles.demoBadge}>{demoBadge}</span> : null}
            {heading ? <h1 className={styles.heroTitle}>{heading}</h1> : null}
            {subheading ? <p className={styles.heroSub}>{subheading}</p> : null}
            {usable.length > 1 ? (
              <div className={styles.timeline} role="tablist" aria-label="Slides">
                {usable.map((s, i) => (
                  <button key={i} type="button" role="tab" aria-selected={i === active}
                    aria-label={s.title || `Slide ${i + 1}`}
                    className={`${styles.timelineDot} ${i === active ? styles.timelineOn : ""}`}
                    onClick={() => setActive(i)}>
                    {s.title ? <span className={styles.timelineLabel}>{s.title}</span> : null}
                    <span className={styles.timelineBar} />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {cta ? <Link href={cta.href} className={styles.heroCta}>{cta.label}</Link> : null}
        </div>
        {usable.length ? (
          <>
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
                  <span className={styles.panelGrad} aria-hidden="true" />
                  {s.title ? (
                    <span className={styles.panelLabel}>{s.title}
                      {s.subtitle ? <span className={styles.panelCap}>{s.subtitle}</span> : null}
                    </span>
                  ) : null}
                  {s.title ? <span className={styles.panelMini} aria-hidden="true">{s.title}</span> : null}
                </button>
              ))}
              {usable.length > 1 ? (
                <div className={styles.storyBars} aria-hidden="true">
                  {usable.map((_, i) => (
                    <span key={i} className={styles.storyBar}>
                      <span key={active}
                        className={i === active && !paused ? styles.storyFill : i < active ? styles.storyDone : ""}
                        style={i > active ? { transform: "scaleX(0)" } : undefined} />
                    </span>
                  ))}
                </div>
              ) : null}
              <button type="button" aria-label="আগের ছবি" className={`${styles.tapZone} ${styles.tapPrev}`}
                onClick={() => go(-1)} />
              <button type="button" aria-label="পরের ছবি" className={`${styles.tapZone} ${styles.tapNext}`}
                onClick={() => go(1)} />
              {cta ? (
                <div className={styles.ctaBar}>
                  <span className={styles.ctaLab}><b>{slide.title || heading}</b></span>
                  <Link href={cta.href} className={styles.ctaBtn}>{cta.label}</Link>
                </div>
              ) : null}
            </div>
            {usable.length > 1 ? (
              <div className={styles.under} aria-hidden="true">
                {usable.map((_, i) => <span key={i} data-on={i === active} />)}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
