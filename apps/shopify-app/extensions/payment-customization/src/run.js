// Payment customization function — COD ceiling: hide cash-on-delivery
// payment methods when the cart total exceeds the tenant ceiling from
// EcoMate config (ecomate.guards shop metafield, written by app server).
// No network in Functions; config freshness = app-server sync cadence.

export function isCodGateway(name) {
  return /cash on delivery|\bcod\b/i.test(String(name || ''));
}

export function run(input) {
  let guards = {};
  try { guards = JSON.parse(input?.shop?.metafield?.value || '{}'); } catch { guards = {}; }
  const cod = guards.codCeiling || {};
  const total = Number(input?.cart?.cost?.totalAmount?.amount);
  if (!cod.enabled || !(Number(cod.maxAmount) > 0) || !Number.isFinite(total) || total <= Number(cod.maxAmount)) {
    return { operations: [] };
  }
  const operations = [];
  for (const method of input?.paymentMethods || []) {
    if (isCodGateway(method?.name)) {
      operations.push({ hide: { paymentMethodId: method.id } });
    }
  }
  return { operations };
}
