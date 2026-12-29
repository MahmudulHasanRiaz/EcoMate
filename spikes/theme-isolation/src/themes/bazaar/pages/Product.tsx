"use client";
// Bazaar product page: popup (bottom-sheet) checkout is part of THIS
// theme's markup; the checkout state machine is core's.
import { useRef } from "react";
import { getProduct } from "../../../core/catalog";
import { Price, QtyStepper, RatingStars } from "../../../shared/primitives";
import { BazaarCheckoutSheet } from "./CheckoutSheet";
import styles from "../theme.module.css";
export default function BazaarProduct({ slug }: { slug: string }) {
  const p = getProduct(slug);
  const dialog = useRef<HTMLDialogElement>(null);
  if (!p) return <main className={styles.root} data-theme="bazaar"><h1>পণ্য পাওয়া যায়নি</h1></main>;
  return (
    <main className={styles.root} data-theme="bazaar">
      <div className={styles.brandRow}><span className={styles.brand}>বাজার</span></div>
      <div className={styles.rowArt} style={{ width: "100%", height: 280 }} aria-hidden />
      <h1>{p.nameBn}</h1>
      <RatingStars rating={p.rating} />
      <p><Price amount={p.price} compareAt={p.compareAt} /></p>
      <QtyStepper max={p.stock} />
      <p><button className={styles.cta} type="button" onClick={() => dialog.current?.showModal()}>অর্ডার করুন</button></p>
      <BazaarCheckoutSheet ref={dialog} />
      <nav className={styles.dock}><span>হোম</span><span>কার্ট</span><span>অ্যাকাউন্ট</span></nav>
    </main>
  );
}
