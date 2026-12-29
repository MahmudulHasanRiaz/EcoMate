"use client";
// Aurora checkout markup (two-column page). State/validation/submit: core.
import { useCheckout } from "../../../core/use-checkout";
import styles from "../theme.module.css";
export default function AuroraCheckout() {
  const { state, setField, submit } = useCheckout();
  if (state.status === "placed") return <main className={styles.root} data-theme="aurora"><h1>ধন্যবাদ! অর্ডার নম্বর {state.orderId}</h1></main>;
  return (
    <main className={styles.root} data-theme="aurora">
      <h1>চেকআউট</h1>
      <div className={styles.checkout}>
        <form onSubmit={(e) => { e.preventDefault(); void submit().catch(() => {}); }}>
          <label className={styles.field}>নাম<input value={state.fields.name} onChange={(e) => setField("name", e.target.value)} autoComplete="name" />{state.errors.name ? <span className={styles.error}>{state.errors.name}</span> : null}</label>
          <label className={styles.field}>মোবাইল নম্বর<input value={state.fields.phone} onChange={(e) => setField("phone", e.target.value)} inputMode="tel" autoComplete="tel" />{state.errors.phone ? <span className={styles.error}>{state.errors.phone}</span> : null}</label>
          <label className={styles.field}>ঠিকানা<input value={state.fields.address} onChange={(e) => setField("address", e.target.value)} autoComplete="street-address" />{state.errors.address ? <span className={styles.error}>{state.errors.address}</span> : null}</label>
          <button className={styles.cta} type="submit" disabled={state.status === "submitting"}>অর্ডার নিশ্চিত করুন</button>
        </form>
        <aside className={styles.summary}><h2>অর্ডার সারসংক্ষেপ</h2><p>ক্যাশ অন ডেলিভারি</p></aside>
      </div>
    </main>
  );
}
