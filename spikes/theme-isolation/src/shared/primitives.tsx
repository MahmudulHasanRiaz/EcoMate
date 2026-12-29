"use client";
// Shared primitives: the ONLY cross-theme UI. Themes import from shared/,
// never from another theme. Keep this layer tiny and stable — every byte
// here ships to every tenant.
import { useState } from "react";

export function Price({ amount, compareAt }: { amount: number; compareAt?: number }) {
  return (
    <span>
      <strong>৳{amount.toLocaleString("bn-BD")}</strong>
      {compareAt ? <s style={{ marginInlineStart: 6, opacity: 0.55 }}>৳{compareAt.toLocaleString("bn-BD")}</s> : null}
    </span>
  );
}

export function QtyStepper({ initial = 1, max = 99 }: { initial?: number; max?: number }) {
  const [qty, setQty] = useState(initial);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
      <button type="button" aria-label="কমান" onClick={() => setQty(Math.max(1, qty - 1))} style={{ width: 44, height: 44 }}>−</button>
      <span aria-live="polite">{qty}</span>
      <button type="button" aria-label="বাড়ান" onClick={() => setQty(Math.min(max, qty + 1))} style={{ width: 44, height: 44 }}>+</button>
    </span>
  );
}

export function RatingStars({ rating }: { rating: number }) {
  return <span aria-label={`রেটিং ${rating}`}>{"★".repeat(Math.round(rating))} {rating}</span>;
}
