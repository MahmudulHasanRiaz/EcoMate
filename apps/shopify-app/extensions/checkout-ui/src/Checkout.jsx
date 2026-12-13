// EcoMate checkout UI extension — guards the Woo companion enforces in
// Woo checkout, adapted to what Shopify checkout extensibility allows:
//  - BD phone validation (buyer-journey intercept)
//  - phone/IP block + order restriction verdict from EcoMate (app server)
//  - attribution attach via cart attributes -> order note_attributes
//  - incomplete-checkout capture (contact info -> EcoMate CheckoutLead)
//  - COD ceiling warning (hard hide is the payment-customization function)
// Plan note (correct limits): checkout UI extensions on the
// information / shipping / payment steps are Shopify Plus only, so
// this live verdict guard is the Plus path. Non-Plus native checkout
// is guarded by the synced-blocklist validation Function (public-app
// Functions run on non-Plus plans) and the COD popup form's live
// check. Thank-you-page UI extensions run on all plans except
// Starter (separate target, not this component).
import {
  reactExtension, Banner, useBuyerJourneyIntercept, useShippingAddress,
  useEmail, usePhone, useCartLines, useTotalAmount, useSettings,
  useApplyAttributeChange, useAttributeValues,
} from '@shopify/ui-extensions-react/checkout';
import { useEffect, useRef, useState } from 'react';

export default reactExtension('purchase.checkout.contact.render-after', () => <Extension />);

const BD_MOBILE_RE = /^01[3-9]\d{8}$/;
function normalizeBdPhone(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/[\s\-()]/g, '');
  if (s.startsWith('+')) s = s.slice(1);
  s = s.replace(/\D/g, '');
  if (s.startsWith('00880')) s = '0' + s.slice(5);
  else if (s.startsWith('880')) s = '0' + s.slice(3);
  return BD_MOBILE_RE.test(s) ? `+88${s}` : null;
}

function Extension() {
  const settings = useSettings();
  const appServerUrl = settings?.app_server_url;
  const shop = settings?.shop_domain;
  const address = useShippingAddress();
  const email = useEmail();
  const phoneField = usePhone();
  const lines = useCartLines();
  const total = useTotalAmount();
  const applyAttributeChange = useApplyAttributeChange();
  const [attributionAttr] = useAttributeValues(['_ecomate_attribution']);
  const [config, setConfig] = useState(null);
  const [verdict, setVerdict] = useState(null);
  const capturedFor = useRef('');

  const phone = phoneField || address?.phone || '';

  useEffect(() => {
    if (!appServerUrl || !shop) return;
    fetch(`${appServerUrl}/api/config?shop=${encodeURIComponent(shop)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setConfig)
      .catch(() => {});
  }, [appServerUrl, shop]);

  // Incomplete capture once a valid phone exists (debounced by phone value).
  useEffect(() => {
    const normalized = normalizeBdPhone(phone);
    if (!appServerUrl || !shop || !normalized || capturedFor.current === normalized) return;
    if (config && config.guards?.incompleteCapture?.enabled === false) return;
    capturedFor.current = normalized;
    fetch(`${appServerUrl}/api/incomplete`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        shop, action: 'capture', phone: normalized, email,
        name: [address?.firstName, address?.lastName].filter(Boolean).join(' '),
        address: {
          line1: address?.address1, line2: address?.address2, city: address?.city,
          district: address?.province, postcode: address?.zip, country: address?.countryCode || 'BD',
        },
        items: (lines || []).map((l) => ({
          id: l.merchandise?.id, sku: l.merchandise?.sku,
          name: l.merchandise?.product?.title, quantity: l.quantity,
          price: l.cost?.totalAmount?.amount,
        })),
        fingerprint: `checkout-ui:${normalized}`,
      }),
    }).catch(() => {});
  }, [phone, appServerUrl, shop, config]);

  // Keep attribution attribute present (theme extension writes it on the
  // storefront; this is the checkout-side safety net).
  useEffect(() => {
    if (attributionAttr || !applyAttributeChange) return;
    applyAttributeChange({
      type: 'updateAttribute', key: '_ecomate_source', value: 'shopify-app',
    }).catch(() => {});
  }, [attributionAttr]);

  useBuyerJourneyIntercept(async ({ canBlockProgress }) => {
    if (!canBlockProgress) return { behavior: 'allow' };
    const phoneValidationOn = config?.guards?.phoneValidation?.enabled !== false;
    if (phoneValidationOn && phone && !normalizeBdPhone(phone)) {
      return {
        behavior: 'block', reason: 'invalid_phone',
        errors: [{ message: 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).' }],
      };
    }
    if (!appServerUrl || !shop || !phone) return { behavior: 'allow' };
    try {
      const res = await fetch(`${appServerUrl}/api/checkout-check`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shop, phone: normalizeBdPhone(phone) || phone }),
      });
      const decision = await res.json();
      setVerdict(decision);
      if (decision && decision.allowed === false) {
        return {
          behavior: 'block', reason: decision.reason || 'blocked',
          errors: [{ message: decision.message || 'This order cannot be placed. Please contact the store.' }],
        };
      }
    } catch {
      // Fail-open on network error (Woo companion default); the app server
      // applies the tenant fail-closed setting when it can be reached.
      return { behavior: 'allow' };
    }
    return { behavior: 'allow' };
  });

  const cod = config?.guards?.codCeiling;
  const codOver = cod?.enabled && cod.maxAmount > 0 && Number(total?.amount) > cod.maxAmount;
  if (verdict?.allowed === false) {
    return <Banner status="critical">{verdict.message}</Banner>;
  }
  if (codOver) {
    return (
      <Banner status="warning">
        Cash on delivery is available for orders up to {cod.maxAmount} {config.currency}. Please choose another payment method for this order.
      </Banner>
    );
  }
  return null;
}
