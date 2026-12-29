import Link from "next/link";
import { PRODUCTS } from "../../../core/catalog";
import { Price, RatingStars } from "../../../shared/primitives";
import styles from "../theme.module.css";
export function BazaarList({ heading }: { heading: string }) {
  return (
    <section>
      <h2>{heading}</h2>
      <div className={styles.list}>
        {PRODUCTS.map((p) => (
          <Link key={p.slug} className={styles.row} href={`/products/${p.slug}`}>
            <div className={styles.rowArt} aria-hidden />
            <div>
              <h3>{p.nameBn}</h3>
              <RatingStars rating={p.rating} />
              <p><Price amount={p.price} compareAt={p.compareAt} /></p>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
