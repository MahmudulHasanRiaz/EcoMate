import styles from "../theme.module.css";
import { AuroraHero } from "../sections/Hero";
import { AuroraGrid } from "../sections/Grid";
// Merchant document (declarative JSON) would supply these settings; the
// spike inlines the published document for measurement.
const doc = { heading: "ঈদের নতুন কালেকশন", subheading: "সারা দেশে ক্যাশ অন ডেলিভারি", promo: "২,০০০ টাকার উপরে ডেলিভারি ফ্রি" };
export default function AuroraHome() {
  return (
    <main className={styles.root} data-theme="aurora">
      <header className={styles.topbar}>
        <span className={styles.brand}>অরোরা স্টোর</span>
        <nav className={styles.nav}><span>হোম</span><span>শপ</span><span>কার্ট</span></nav>
      </header>
      <AuroraHero heading={doc.heading} subheading={doc.subheading} />
      <div className={styles.promo}>{doc.promo}</div>
      <AuroraGrid heading="জনপ্রিয় পণ্য" />
    </main>
  );
}
