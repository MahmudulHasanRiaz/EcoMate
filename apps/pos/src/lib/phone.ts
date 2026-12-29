// BD phone normalization — same rules as admin/storefront: every lookup and
// stored number uses the canonical +880 form so one customer never becomes
// two rows ("017…" vs "+88017…" vs "017-…").
/**
 * Bangla digits (০১২৩৪৫৬৭৮৯) → ASCII. BD customers routinely type their
 * mobile in Bangla digits; JS \d / [0-9] are ASCII-only, so every phone
 * path folds first, then validates/normalizes exactly as before.
 */
export function foldBanglaDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6));
}

export function normalizePhone(input: string): string | null {
  if (!input) return null;
  let digits = foldBanglaDigits(input).replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) {
    const num = digits.slice(1);
    if (num.startsWith('880') && num.length === 13) return digits;
    if (num.length === 11 && num.startsWith('1')) return '+880' + num.slice(1);
    if (num.length === 12 && num.startsWith('880')) return '+' + num;
    return null; // e.g. "+123" is not a BD number — never tick it valid
  }
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
    if (digits.startsWith('880') && digits.length === 13) return '+' + digits;
  }
  if (digits.startsWith('880') && digits.length === 13) return '+' + digits;
  if (digits.startsWith('01') && digits.length === 11) return '+880' + digits.slice(1);
  if (digits.startsWith('1') && digits.length === 10) return '+880' + digits;
  return null;
}

/** Canonical +8801[3-9]XXXXXXXX mobile check for inline validation. */
export function isValidBdPhone(input: string): boolean {
  const n = normalizePhone(input);
  return n !== null && /^\+8801[3-9]\d{8}$/.test(n);
}
