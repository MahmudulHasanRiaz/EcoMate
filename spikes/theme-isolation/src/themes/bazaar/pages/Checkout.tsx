"use client";
// Direct /checkout visit on a popup-checkout theme: same sheet content as a
// page (deep link / refresh must never break). Markup is theme's, core same.
import { useCheckout } from "../../../core/use-checkout";
import styles from "../theme.module.css";
export default function BazaarCheckout() {
  const { state, setField, submit } = useCheckout();
  if (state.status === "placed") return <main className={styles.root} data-theme="bazaar"><h1>ধন্যবাদ! অর্ডার নম্বর {state.orderId}</h1></main>;
  return (
    <main className={styles.root} data-theme="bazaar">
      <h1>অর্ডার করুন</h1>
      <form onSubmit={(e) => { e.preventDefault(); void submit().catch(() => {}); }}>
        <label className={styles.field}>নাম<input value={state.fields.name} onChange={(e) => setField("name", e.target.value)} autoComplete="name" />{state.errors.name ? <span className={styles.error}>{state.errors.name}</span> : null}</label>
        <label className={styles.field}>মোবাইল নম্বর<input value={state.fields.phone} onChange={(e) => setField("phone", e.target.value)} inputMode="tel" autoComplete="tel" />{state.errors.phone ? <span className={styles.error}>{state.errors.phone}</span> : null}</label>
        <label className={styles.field}>ঠিকানা<input value={state.fields.address} onChange={(e) => setField("address", e.target.value)} autoComplete="street-address" />{state.errors.address ? <span className={styles.error}>{state.errors.address}</span> : null}</label>
        <button className={styles.cta} type="submit" disabled={state.status === "submitting"}>অর্ডার নিশ্চিত করুন</button>
      </form>
    </main>
  );
}
