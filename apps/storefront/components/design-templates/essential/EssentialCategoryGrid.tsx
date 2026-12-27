import Link from "next/link";
import Image from "next/image";
import { getCategoriesServer } from "@/lib/api/products-server";
import styles from "./essential.module.css";

/**
 * Essential variant: category grid first screen (general/minimal).
 * Server component, engine data only, empty = hidden. Loaded via
 * next/dynamic from the homepage ONLY when the resolved template
 * is essential, so Classic pages download zero Essential bytes
 * (JS + this CSS module alike).
 */
export default async function EssentialCategoryGrid() {
  const categories = await getCategoriesServer().catch(() => []);
  const visible = (categories as any[]).filter((c) => c?.slug && c?.name).slice(0, 12);
  if (!visible.length) return null;
  return (
    <section className={styles.grid} aria-label="Categories">
      {visible.map((c: any) => (
        <Link key={c.id ?? c.slug} href={`/products?category=${c.slug}`} className={styles.cell}>
          {c.image ? (
            <Image src={c.image} alt="" width={72} height={72} className={styles.thumb} />
          ) : (
            <span className={styles.thumb} aria-hidden="true" />
          )}
          <span className={styles.name}>{c.name}</span>
        </Link>
      ))}
    </section>
  );
}
