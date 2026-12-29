import Link from "next/link";
import { getProduct } from "../../../core/catalog";
import { Price, QtyStepper, RatingStars } from "../../../shared/primitives";
import styles from "../theme.module.css";
export default function AuroraProduct({ slug }: { slug: string }) {
  const p = getProduct(slug);
  if (!p) return <main className={styles.root} data-theme="aurora"><h1>পণ্য পাওয়া যায়নি</h1></main>;
  return (
    <main className={styles.root} data-theme="aurora">
      <header className={styles.topbar}><span className={styles.brand}>অরোরা স্টোর</span></header>
      <section className={styles.hero}>
        <div className={styles.heroArt} aria-hidden />
        <div>
          <RatingStars rating={p.rating} />
          <h1>{p.nameBn}</h1>
          <p><Price amount={p.price} compareAt={p.compareAt} /></p>
          <QtyStepper max={p.stock} />
          <p><Link className={styles.cta} href="/checkout">অর্ডার করুন</Link></p>
        </div>
      </section>
    </main>
  );
}
