// Bangladesh mobile validation/normalisation — mirrors the Woo companion
// phone rules (class-phone.php) and EcoMate backend normalizePhone intent:
// canonical form is +8801XXXXXXXXX. Pure logic, unit-tested.

const BD_MOBILE_RE = /^01[3-9]\d{8}$/;

/** Bangla (০-৯) and Arabic-Indic digits -> ASCII. BD shoppers commonly
 *  type the number with a Bangla keyboard; both forms must validate. */
export function asciiDigits(raw) {
  return String(raw ?? '')
    .replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09e6))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

/** Strip spaces/dashes/parens; keep a leading +. */
export function cleanPhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const s = asciiDigits(raw).replace(/[\s\-()]/g, '');
  return s.startsWith('+') ? '+' + s.slice(1).replace(/\D/g, '') : s.replace(/\D/g, '');
}

/**
 * Normalise to +8801XXXXXXXXX or return null when not a valid BD mobile.
 * Accepts 01…, 8801…, +8801…, 008801… forms.
 */
export function normalizeBdPhone(raw) {
  let s = cleanPhone(raw);
  if (s.startsWith('+')) s = s.slice(1);
  if (s.startsWith('00880')) s = '0' + s.slice(5);
  else if (s.startsWith('880')) s = '0' + s.slice(3);
  if (!BD_MOBILE_RE.test(s)) return null;
  return '+88' + s;
}

export function isValidBdPhone(raw) {
  return normalizeBdPhone(raw) !== null;
}

/** Variants EcoMate may hold for the same number (for site_only matching). */
export function phoneVariants(raw) {
  const n = normalizeBdPhone(raw);
  if (!n) return [];
  const local = '0' + n.slice(4); // 01XXXXXXXXX
  return [...new Set([n, n.slice(1), local, local.slice(1)])];
}
