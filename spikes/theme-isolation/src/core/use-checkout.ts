"use client";
// React binding for the headless checkout core. Theme markup calls this;
// validation/submit/idempotency stay in core (checkout.ts).
import { useRef, useState } from "react";
import { createCheckout, type CheckoutFields } from "./checkout";

export function useCheckout() {
  const ref = useRef<ReturnType<typeof createCheckout> | null>(null);
  if (!ref.current) {
    ref.current = createCheckout({
      submitOrder: async (payload) => {
        const res = await fetch("/api/spike/orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error("order failed");
        return res.json();
      },
      newIdempotencyKey: () => crypto.randomUUID(),
    });
  }
  const [, force] = useState(0);
  const checkout = ref.current;
  return {
    state: checkout.state,
    setField: (k: keyof CheckoutFields, v: string) => { checkout.setField(k, v); force((n) => n + 1); },
    submit: async () => { try { return await checkout.submit(); } finally { force((n) => n + 1); } },
  };
}
