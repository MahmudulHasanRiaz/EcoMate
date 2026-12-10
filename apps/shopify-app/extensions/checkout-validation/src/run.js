// Cart & checkout validation function — server-side backstop for BD phone
// format. Functions have NO network access, so EcoMate block/restriction
// verdicts cannot run here; those are enforced by the checkout UI
// extension via the app server. This function only checks what is in the
// cart input + the ecomate.guards shop metafield (written by app server).
// Plan note: validation functions have historically been Plus-gated in
// some regions/plans — verify availability on the target store; the UI
// extension guard works without it.

const BD_MOBILE_RE = /^01[3-9]\d{8}$/;

export function normalizeBdPhone(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/[\s\-()]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  s = s.replace(/\D/g, '');
  if (s.startsWith('00880')) s = '0' + s.slice(5);
  else if (s.startsWith('880')) s = '0' + s.slice(3);
  return BD_MOBILE_RE.test(s) ? `+88${s}` : null;
}

export function run(input) {
  const errors = [];
  let guards = {};
  try { guards = JSON.parse(input?.shop?.metafield?.value || '{}'); } catch { guards = {}; }
  if (guards.phoneValidation?.enabled === false) return { errors };

  const groups = input?.cart?.deliveryGroups || [];
  for (const group of groups) {
    const phone = group?.deliveryAddress?.phone;
    // Only validate when a phone was entered; empty is Shopify's own
    // required-field handling, not ours to duplicate.
    if (phone && !normalizeBdPhone(phone)) {
      errors.push({
        localizedMessage: 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).',
        target: '$.cart.deliveryGroups[0].deliveryAddress.phone',
      });
      break;
    }
  }
  return { errors };
}
