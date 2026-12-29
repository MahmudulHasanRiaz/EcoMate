import Link from "next/link";
import styles from "../theme.module.css";
export function AuroraHero({ heading, subheading }: { heading: string; subheading: string }) {
  return (
    <section className={styles.hero}>
      <div>
        <h1>{heading}</h1>
        <p>{subheading}</p>
        <Link className={styles.cta} href="/products/panjabi-1">এখনই কিনুন</Link>
      </div>
      <div className={styles.heroArt} aria-hidden />
    </section>
  );
}
