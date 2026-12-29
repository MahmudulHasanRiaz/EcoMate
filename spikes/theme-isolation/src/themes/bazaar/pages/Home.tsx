import styles from "../theme.module.css";
import { BazaarRail } from "../sections/Rail";
import { BazaarList } from "../sections/List";
export default function BazaarHome() {
  return (
    <main className={styles.root} data-theme="bazaar">
      <div className={styles.brandRow}><span className={styles.brand}>বাজার</span><span>ঢাকা</span></div>
      <BazaarRail heading="আজকের বাছাই" />
      <div className={styles.deal}>আজকের ডিল: সব পাঞ্জাবিতে ২৫% ছাড়</div>
      <BazaarList heading="সব পণ্য" />
      <nav className={styles.dock}><span>হোম</span><span>কার্ট</span><span>অ্যাকাউন্ট</span></nav>
    </main>
  );
}
