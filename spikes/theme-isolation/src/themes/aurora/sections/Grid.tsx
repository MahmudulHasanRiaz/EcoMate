import Link from "next/link";
import { PRODUCTS } from "../../../core/catalog";
import { Price, RatingStars } from "../../../shared/primitives";
import styles from "../theme.module.css";
export function AuroraGrid({ heading }: { heading: string }) {
  return (
    <section>
      <h2>{heading}</h2>
      <div className={styles.grid}>
        {PRODUCTS.map((p) => (
          <Link key={p.slug} className={styles.card} href={`/products/${p.slug}`}>
            <div className={styles.cardArt} aria-hidden />
            <RatingStars rating={p.rating} />
            <h3>{p.nameBn}</h3>
            <Price amount={p.price} compareAt={p.compareAt} />
          </Link>
        ))}
      </div>
    </section>
  );
}
