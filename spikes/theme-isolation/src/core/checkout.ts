// Headless checkout core. Themes own markup only; state, validation and
// submit live here and are identical for page checkout and popup checkout.

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";

export function normalizeBdPhone(raw: string): string {
  let s = "";
  for (const ch of raw) {
    const i = BN_DIGITS.indexOf(ch);
    s += i >= 0 ? String(i) : ch;
  }
  s = s.replace(/[^0-9+]/g, "");
  if (s.startsWith("+880")) s = "0" + s.slice(4);
  else if (s.startsWith("880") && s.length === 13) s = "0" + s.slice(3);
  return s;
}

export interface CheckoutFields { name: string; phone: string; address: string }
export interface ValidationResult { ok: boolean; errors: Partial<Record<keyof CheckoutFields, string>>; normalized: CheckoutFields }

export function validateCheckout(fields: CheckoutFields): ValidationResult {
  const normalized: CheckoutFields = {
    name: fields.name.trim(),
    phone: normalizeBdPhone(fields.phone),
    address: fields.address.trim(),
  };
  const errors: ValidationResult["errors"] = {};
  if (!normalized.name) errors.name = "নাম লিখুন";
  if (!/^01[3-9][0-9]{8}$/.test(normalized.phone)) errors.phone = "সঠিক ১১ সংখ্যার মোবাইল নম্বর লিখুন";
  if (!normalized.address) errors.address = "ঠিকানা লিখুন";
  return { ok: Object.keys(errors).length === 0, errors, normalized };
}

export type CheckoutStatus = "editing" | "submitting" | "placed" | "failed";

export interface CheckoutPorts {
  submitOrder: (payload: CheckoutFields & { idempotencyKey: string }) => Promise<{ orderId: string }>;
  newIdempotencyKey: () => string;
}

export function createCheckout(ports: CheckoutPorts) {
  const state = {
    status: "editing" as CheckoutStatus,
    fields: { name: "", phone: "", address: "" } as CheckoutFields,
    errors: {} as ValidationResult["errors"],
    orderId: null as string | null,
  };
  // One idempotency key per checkout session: retries/double-taps reuse it,
  // so the backend unique constraint (tenant, key) makes duplicates impossible.
  const idempotencyKey = ports.newIdempotencyKey();
  let inFlight: Promise<{ orderId: string }> | null = null;

  return {
    state,
    setField(key: keyof CheckoutFields, value: string): void {
      state.fields[key] = value;
    },
    submit(): Promise<{ orderId: string }> {
      if (inFlight) return inFlight;
      const v = validateCheckout(state.fields);
      state.errors = v.errors;
      if (!v.ok) return Promise.reject(new Error("validation"));
      state.status = "submitting";
      inFlight = ports
        .submitOrder({ ...v.normalized, idempotencyKey })
        .then((r) => { state.status = "placed"; state.orderId = r.orderId; return r; })
        .catch((e) => { state.status = "failed"; inFlight = null; throw e; });
      return inFlight;
    },
  };
}
