import { PRODUCTS } from "../../../core/catalog";
import styles from "../theme.module.css";
export function BazaarRail({ heading }: { heading: string }) {
  return (
    <section>
      <h2>{heading}</h2>
      <div className={styles.rail}>
        {PRODUCTS.map((p) => (
          <div key={p.slug} className={styles.railItem}>
            <div className={styles.railArt} aria-hidden />
            <span>{p.nameBn}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
