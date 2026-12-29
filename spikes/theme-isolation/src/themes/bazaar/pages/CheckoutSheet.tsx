"use client";
// Popup checkout markup (bottom sheet). Same headless core as aurora's
// page checkout — proof popup vs page is a theme decision, not core fork.
import { forwardRef } from "react";
import { useCheckout } from "../../../core/use-checkout";
import styles from "../theme.module.css";
export const BazaarCheckoutSheet = forwardRef<HTMLDialogElement>(function BazaarCheckoutSheet(_, ref) {
  const { state, setField, submit } = useCheckout();
  return (
    <dialog ref={ref} className={styles.sheet} aria-label="চেকআউট">
      {state.status === "placed" ? (
        <h2>ধন্যবাদ! অর্ডার নম্বর {state.orderId}</h2>
      ) : (
        <form method="dialog" onSubmit={(e) => { e.preventDefault(); void submit().catch(() => {}); }}>
          <h2>অর্ডার করুন</h2>
          <label className={styles.field}>নাম<input value={state.fields.name} onChange={(e) => setField("name", e.target.value)} autoComplete="name" />{state.errors.name ? <span className={styles.error}>{state.errors.name}</span> : null}</label>
          <label className={styles.field}>মোবাইল নম্বর<input value={state.fields.phone} onChange={(e) => setField("phone", e.target.value)} inputMode="tel" autoComplete="tel" />{state.errors.phone ? <span className={styles.error}>{state.errors.phone}</span> : null}</label>
          <label className={styles.field}>ঠিকানা<input value={state.fields.address} onChange={(e) => setField("address", e.target.value)} autoComplete="street-address" />{state.errors.address ? <span className={styles.error}>{state.errors.address}</span> : null}</label>
          <button className={styles.cta} type="submit" disabled={state.status === "submitting"}>অর্ডার নিশ্চিত করুন</button>
        </form>
      )}
    </dialog>
  );
});
