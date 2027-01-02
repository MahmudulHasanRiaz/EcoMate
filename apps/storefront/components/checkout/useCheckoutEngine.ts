"use client";
/**
 * The ONE checkout engine (Boss 2027-01-01/02): Classic checkout
 * page and theme Place Order popup are two presentations of this
 * hook — fields, validation, district/thana config, delivery,
 * coupon/auto-discount totals, payment options, order payload,
 * idempotency, lead capture, tracking and thank-you flow are
 * identical by construction. A theme may restyle/rearrange; it
 * can never fork behaviour. Extracted verbatim from the checkout
 * page; the page JSX is unchanged.
 */
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useCart } from '@/context/CartContext';
import { useAuth } from '@/context/AuthContext';
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { createOrder } from '@/lib/api/orders';
import { checkoutIdempotencyKey, clearCheckoutIdempotencyKey } from '@/lib/idempotency-key';
import { useAutoDiscounts } from '@/hooks/useAutoDiscounts';
import { resolveDeliveryCharge } from '@/lib/shipping-charge';
import { getDistricts, getThanas, getGateways } from '@/lib/api/delivery-areas';
import { normalizePhone } from '@/lib/phone-utils';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { trackEvent, getCookie, isSyntheticEmail } from '@/lib/tracking';
import { computeCartSignature } from '@/lib/cart-signature';
import { cartLineTotal } from '@/lib/customization';
import { getOrCreateCtxId } from '@/lib/tracking-client';
import { getLandingAttribution, clearLandingAttribution } from '@/lib/attribution';
import { collectDeviceContext } from '@/lib/device-context';
import { checkoutStyleFromDocument } from '@/lib/design-templates/checkout-style';
import { checkPhoneBlocked } from '@/lib/api/blocked-entries';

function simpleFingerprint(phone: string, items: any[]) {
  const itemStr = items.map(i => `${i.id}:${i.quantity}`).sort().join(',');
  return `${phone}:${itemStr}`.replace(/\s/g, '');
}

export function useCheckoutEngine() {
  const { items, cartTotal, clearCart, updateQuantity, removeFromCart, buyNowItem, updateBuyNowQuantity, removeBuyNow, clearBuyNow } = useCart();

  // Buy Now single-item mode: when a Buy Now item is pending, the checkout
  // bills ONLY that one item (exactly the quantity the shopper chose with
  // +/- here) — the shared cart is neither read nor modified.
  const isBuyNow = !!buyNowItem;
  const coItems = isBuyNow && buyNowItem ? [buyNowItem] : items;
  const coTotal = isBuyNow && buyNowItem ? cartLineTotal(buyNowItem) : cartTotal;
  // Coupon state lives above the discount hook: the applied code must
  // flow into the evaluation, or a non-combining rule would keep showing
  // after a coupon is applied while order creation suppresses it.
  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState<any>(null);
  const [couponError, setCouponError] = useState('');
  const [couponLoading, setCouponLoading] = useState(false);
  // D19: automatic campaign discounts (display only — the backend
  // recomputes them at order creation, so this can never overcharge).
  // The coupon code the evaluation must reflect, extracted so the
  // settled-pair gate below can compare against it.
  const couponCode = appliedCoupon?.valid ? appliedCoupon.coupon.code : undefined;
  const { autoDiscount, byDiscount, evaluatedCouponCode, isEvaluating } =
    useAutoDiscounts(coItems, couponCode);
  const coUpdateQuantity = (key: string, qty: number) => {
    if (isBuyNow) updateBuyNowQuantity(qty);
    else updateQuantity(key, qty);
  };
  const coRemoveItem = (key: string) => {
    if (isBuyNow) removeBuyNow();
    else removeFromCart(key);
  };
  const coClear = () => {
    if (isBuyNow) clearBuyNow();
    else clearCart();
  };
  const { user } = useAuth();
  const { config } = useStorefrontConfig();
  // A4: template checkout DESIGN variant (layout + popup style).
  // Fields, validation, totals, payment: engine, untouched.
  const checkoutStyle = checkoutStyleFromDocument(config.themeDocument);
  const singleColumn = checkoutStyle.variant === 'single-column';
  const summaryFirst = checkoutStyle.variant === 'summary-first';
  const router = useRouter();

  // Guest PII (name/phone/email/address/notes) lives in sessionStorage
  // only — tab-scoped, gone when the tab closes, never persisted on a
  // shared device. Legacy localStorage copies are purged on mount.
  const PII_KEYS = ['checkout_guestName', 'checkout_guestPhone', 'checkout_guestEmail', 'checkout_address', 'checkout_notes'];
  const readStorage = (key: string, fallback: string) => {
    if (typeof window === 'undefined') return fallback;
    try {
      const store = PII_KEYS.includes(key) ? sessionStorage : localStorage;
      return store.getItem(key) || fallback;
    } catch { return fallback; }
  };

  const [mounted, setMounted] = useState(false);
  const [districts, setDistricts] = useState<any[]>([]);
  const [thanas, setThanas] = useState<any[]>([]);
  const [district, setDistrict] = useState('');
  const [thana, setThana] = useState('');
  const [addressLine, setAddressLine] = useState('');
  const [customerNotes, setCustomerNotes] = useState('');
  const [isNotesExpanded, setIsNotesExpanded] = useState(false);
  const [isCouponExpanded, setIsCouponExpanded] = useState(false);
  // Merchant default (website setting): seed once when config first
  // carries it; shopper collapse/expand clicks win afterwards.
  const expandSeededRef = useRef(false);
  const [isItemsExpanded, setIsItemsExpanded] = useState(false);
  const [isMobileSummaryOpen, setIsMobileSummaryOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [paymentOptionType, setPaymentOptionType] = useState<'FULL_PAYMENT' | 'PARTIAL_PAYMENT' | 'CASH_ON_DELIVERY'>('CASH_ON_DELIVERY');
  const [partialAmount, setPartialAmount] = useState('');
  const [paymentPopup, setPaymentPopup] = useState<{ orderId: string; total: number; viewToken?: string } | null>(null);
  // True from the moment a successful checkout starts clearing the cart
  // until the thank-you navigation lands. While true, the empty-cart guard
  // below must NOT paint: without this, the cleared cart re-renders into
  // the empty-cart page for a beat before the new route arrives (the
  // post-deploy flash customers saw after paying). The page unmounts on
  // navigation, so the flag is never cleared.
  const [isRedirectingToThankYou, setIsRedirectingToThankYou] = useState(false);
  const [blockedPhoneOpen, setBlockedPhoneOpen] = useState(false);
  const phoneCheckTimer = useRef<any>(null);
  const paymentSuccessCallback = useRef<(() => void) | null>(null);
  const [selectedShippingOptionId, setSelectedShippingOptionId] = useState('')
  const wasSubmitted = useRef(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const clearFieldError = useCallback((field: string) => {
    setFieldErrors(prev => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  useEffect(() => {
    try {
      ['checkout_guestName', 'checkout_guestPhone', 'checkout_guestEmail', 'checkout_address', 'checkout_notes']
        .forEach((k) => localStorage.removeItem(k));
    } catch { /* storage unavailable */ }
    const notes = readStorage('checkout_notes', '');
    setDistrict(readStorage('checkout_district', ''));
    setThana(readStorage('checkout_thana', ''));
    setAddressLine(readStorage('checkout_address', ''));
    setCustomerNotes(notes);
    if (notes.trim().length > 0) {
      setIsNotesExpanded(true);
    }
    setGuestName(readStorage('checkout_guestName', ''));
    setGuestPhone(readStorage('checkout_guestPhone', ''));
    setGuestEmail(readStorage('checkout_guestEmail', ''));
    setPaymentOptionType((readStorage('checkout_paymentOptionType', 'CASH_ON_DELIVERY') as 'FULL_PAYMENT' | 'PARTIAL_PAYMENT' | 'CASH_ON_DELIVERY'));
    setMounted(true);
  }, []);

  const checkoutCfg = config.checkout;
  useEffect(() => {
    if (expandSeededRef.current || !checkoutCfg) return;
    expandSeededRef.current = true;
    if (checkoutCfg.couponDefaultExpanded) setIsCouponExpanded(true);
    if (checkoutCfg.notesDefaultExpanded) setIsNotesExpanded(true);
  }, [checkoutCfg]);

  const [gateways, setGateways] = useState<any[]>([]);
  const [loadErrors, setLoadErrors] = useState<Record<string, boolean>>({});
  const [loadRetryNonce, setLoadRetryNonce] = useState(0);
  useEffect(() => {
    getGateways()
      .then(list => { setGateways(list); setLoadErrors(e => ({ ...e, gateways: false })); })
      .catch((err) => {
        console.error('Failed to load payment gateways:', err);
        setLoadErrors(e => ({ ...e, gateways: true }));
      });
  }, [loadRetryNonce]);
  const hasCodGateway = gateways.some(g => g.code === 'cash' && g.enabled) && (checkoutCfg?.paymentOptions?.CASH_ON_DELIVERY !== false);
  const hasFullPayment = (checkoutCfg?.paymentOptions?.FULL_PAYMENT !== false) && gateways.some(g => g.code !== 'cash' && g.enabled);
  const hasPartialPayment = (checkoutCfg?.paymentOptions?.PARTIAL_PAYMENT !== false) && gateways.some(g => g.code !== 'cash' && g.enabled);

  const { charge: deliveryCharge, configured: deliveryConfigured, noDeliveryError } = resolveDeliveryCharge({
    shippingMode: config.shippingMode,
    shippingOptions: config.shippingOptions,
    selectedShippingOptionId,
    district,
    shippingZones: config.shippingZones,
    districtCharges: config.districtCharges,
    defaultCharge: config.delivery.charge,
    freeDeliveryMin: config.delivery.freeDeliveryMin,
    subtotal: coTotal,
  });
  // Combine-OFF safety: an auto result is only valid for the coupon it
  // was evaluated with. Until the re-evaluation for the CURRENT coupon
  // settles, the previous auto value must not be paired with the new
  // coupon — that pairing is the stacking bug (stale auto kept showing
  // + coupon % computed on the stale post-automatic base), and a failed
  // evaluation would otherwise leave it stacked forever. While
  // unsettled, show the total with no discounts: never lower than what
  // order creation charges.
  const discountsSettled = evaluatedCouponCode === (couponCode ?? null);
  const effAutoDiscount = discountsSettled ? autoDiscount : 0;
  // D19: coupon percentages/flats are computed on the post-automatic
  // subtotal, matching the backend stacking order (automatic first, then
  // coupon). With a suppressed (Combine-OFF) rule the automatic part is
  // zero, so the base is the raw subtotal — no separate base change.
  const couponBase = Math.max(0, coTotal - effAutoDiscount);
  const discountAmount = discountsSettled && appliedCoupon?.valid && appliedCoupon.coupon
    ? (appliedCoupon.coupon.type === 'percentage'
      ? (couponBase * Number(appliedCoupon.coupon.value)) / 100
      : Math.min(Number(appliedCoupon.coupon.value), couponBase))
    : 0;
  const totalWithDelivery = coTotal + deliveryCharge - effAutoDiscount - discountAmount;

  useEffect(() => {
    getDistricts()
      .then(d => { setDistricts(d); setLoadErrors(e => ({ ...e, districts: false })); })
      .catch((err) => {
        console.error('Failed to load districts:', err);
        setLoadErrors(e => ({ ...e, districts: true }));
      });
  }, [loadRetryNonce]);

  useEffect(() => {
    if (config.shippingMode === 'options' && config.shippingOptions?.length > 0 && !selectedShippingOptionId) {
      const highest = [...config.shippingOptions].sort((a, b) => Number(b.amount) - Number(a.amount))[0];
      setSelectedShippingOptionId(highest.id);
    }
  }, [config.shippingMode, config.shippingOptions, selectedShippingOptionId]);

  useEffect(() => {
    if (district) {
      getThanas(district)
        .then(t => { setThanas(t); setLoadErrors(e => ({ ...e, thanas: false })); })
        .catch((err) => {
          console.error('Failed to load thanas:', err);
          setThanas([]);
          setLoadErrors(e => ({ ...e, thanas: true }));
        });
    } else {
      setThanas([]);
    }
  }, [district, loadRetryNonce]);

  const validPhone = !user ? normalizePhone(guestPhone) : true;
  const showPhoneError = !user && guestPhone.length > 0 && !validPhone;
  const phoneOk = !user ? (guestPhone.length === 0 || validPhone) : true;
  const canSubmit = coItems.length > 0 && !submitting && (user || (guestName.length > 0 && phoneOk)) && !noDeliveryError && deliveryConfigured && Object.keys(fieldErrors).length === 0;

  useEffect(() => { try { sessionStorage.setItem('checkout_guestName', guestName); } catch {} }, [guestName]);
  useEffect(() => { try { sessionStorage.setItem('checkout_guestPhone', guestPhone); } catch {} }, [guestPhone]);
  useEffect(() => { try { sessionStorage.setItem('checkout_guestEmail', guestEmail); } catch {} }, [guestEmail]);
  useEffect(() => { localStorage.setItem('checkout_district', district); }, [district]);
  useEffect(() => { localStorage.setItem('checkout_thana', thana); }, [thana]);
  useEffect(() => { try { sessionStorage.setItem('checkout_address', addressLine); } catch {} }, [addressLine]);
  useEffect(() => { try { sessionStorage.setItem('checkout_notes', customerNotes); } catch {} }, [customerNotes]);
  useEffect(() => { localStorage.setItem('checkout_paymentOptionType', paymentOptionType); }, [paymentOptionType]);

  useEffect(() => {
    if (!hasCodGateway) {
      setPaymentOptionType((current) => {
        if (current !== 'CASH_ON_DELIVERY') return current;
        if (hasFullPayment) return 'FULL_PAYMENT';
        if (hasPartialPayment) return 'PARTIAL_PAYMENT';
        return current; // no-op: same reference, React bails out
      });
    }
  }, [hasCodGateway, hasFullPayment, hasPartialPayment]);

  /**
   * Material cart signature (spec §8): a stable fingerprint of the logical
   * checkout contents — the content_ids set/order, per-item quantities, and the
   * effective subtotal. React re-renders produce identical signatures and must NOT
   * re-fire InitiateCheckout; a material change (add/remove/qty/value shift)
   * produces a new signature and MUST re-fire with a fresh event_id so the
   * payload never goes stale (D1 fix).
   */
  const cartSignature = React.useMemo(() => computeCartSignature(coItems), [coItems]);

  /**
   * Per-attempt event id (spec §8 / D1 correction). The explicit override path
   * of `trackEvent` is used so a material cart mutation produces a genuinely
   * new event_id even within the same 5-second bucket. The id embeds:
   *  - cartSignature: content_ids + quantities + value (material dimensions)
   *  - ctxId hash: journey scope (unchanged across attempts)
   *  - 5s bucket: temporal dedup for rapid refresh of the SAME signature
   * Rapid refresh of an unchanged cart → identical signature + same bucket →
   * same event_id (dedup preserved). Material change → new signature → new id.
   */
  const cartAttemptId = React.useMemo(() => {
    const ctxId = getOrCreateCtxId();
    const bucket = Math.floor(Date.now() / 5000);
    return `initiate_checkout_${cartSignature}_${ctxId.slice(-8)}_${bucket}`;
  }, [cartSignature]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  const lastSignatureRef = React.useRef<string>('');

  useEffect(() => {
    if (coItems.length > 0 && cartSignature !== lastSignatureRef.current) {
      const value = coItems.reduce((s, i) => s + (i.price || 0) * (i.quantity || 1), 0);
      const rawPhone = user?.phoneNumber || '';
      const normalizedPhone = rawPhone ? (normalizePhone(rawPhone) ?? '') : '';
      trackEvent('InitiateCheckout', {
        value,
        currency: config.currency.code,
        content_type: 'product',
        content_ids: coItems.map(i => i.catalogId || i.id),
        num_items: coItems.reduce((s, i) => s + i.quantity, 0),
        contents: coItems.map(i => ({ id: i.catalogId || i.id, quantity: i.quantity, item_price: i.price })),
        content_name: coItems[0]?.name,
        content_category: coItems[0]?.category,
      }, {
        phone: normalizedPhone || undefined,
        name: [user?.firstName, user?.lastName].filter(Boolean).join(' ') || undefined,
        // District the shopper selected — legitimate city-level signal the
        // form genuinely holds (no division/postcode fields exist to send).
        city: district || undefined,
        country: 'BD',
        email: user?.email || (guestEmail && !isSyntheticEmail(guestEmail) ? guestEmail.trim() : undefined),
      }, cartAttemptId);
      lastSignatureRef.current = cartSignature;
    }
  }, [coItems, cartSignature, cartAttemptId, config.currency.code, user, guestEmail]);

  const getLeadData = useCallback(() => {
    const rawPhone = guestPhone || user?.phoneNumber || '';
    const phone = normalizePhone(rawPhone);
    const name = guestName || [user?.firstName, user?.lastName].filter(Boolean).join(' ') || '';
    if (!phone || !name || wasSubmitted.current) return null;
    const landing = getLandingAttribution();
    return {
      phone, name,
      email: (guestEmail && !isSyntheticEmail(guestEmail)) ? guestEmail.trim() : undefined,
      address: { district, thana, addressLine, fullAddress: addressLine },
      items: coItems.map(i => ({
        id: i.id, name: i.name, price: i.price, quantity: i.quantity,
        image: i.image, isCombo: i.isCombo, comboId: i.comboId,
      })),
      paymentMethod: paymentOptionType,
      fingerprint: simpleFingerprint(phone, coItems),
      fbp: getCookie('_fbp') || undefined,
      fbc: getCookie('_fbc') || undefined,
      // Landing signals ride with the abandoned checkout too: if staff later
      // convert this lead into an order, the order keeps its real source instead
      // of arriving blind. The journey session is a second (server-side) chance.
      attribution: landing
        ? {
            utmSource: landing.utmSource,
            utmMedium: landing.utmMedium,
            utmCampaign: landing.utmCampaign,
            utmContent: landing.utmContent,
            utmTerm: landing.utmTerm,
            referrer: landing.referrer,
            fbclid: landing.fbclid,
            gclid: landing.gclid,
            wbraid: landing.wbraid,
            gbraid: landing.gbraid,
            msclkid: landing.msclkid,
            ttclid: landing.ttclid,
            twclid: landing.twclid,
            igshid: landing.igshid,
            clickId: landing.clickId,
          }
        : undefined,
      device: collectDeviceContext(),
    };
  }, [guestPhone, guestName, guestEmail, coItems, district, thana, addressLine, paymentOptionType, user]);

  const leadDataRef = useRef(getLeadData());
  leadDataRef.current = getLeadData();

  useEffect(() => {
    const beaconUrl = `${process.env.NEXT_PUBLIC_API_URL || '/api'}/checkout-leads`;
    const sendLead = () => {
      const data = leadDataRef.current;
      if (!data || wasSubmitted.current) return;
      navigator.sendBeacon(beaconUrl, new Blob([JSON.stringify(data)], { type: 'application/json' }));
    };
    window.addEventListener('beforeunload', sendLead);
    return () => {
      window.removeEventListener('beforeunload', sendLead);
      sendLead();
    };
  }, []);

  const buildOrderPayload = () => {
    const orderItems = coItems.map((item) => {
      if (item.isCombo) {
        return { comboId: item.comboId, comboSelection: item.comboSelections, quantity: item.quantity, price: item.price };
      }
      return {
        productId: item.id,
        variantId: item.variantId,
        quantity: item.quantity,
        price: item.price,
        // Keys/text only — the backend re-resolves all customization
        // prices against the live product definition.
        ...(item.customization?.selection ? { customization: item.customization.selection } : {}),
      };
    });

    // Website attribution (spec §20-21): the storefront only COLLECTS the raw
    // landing signals (utm / click-id / referrer, captured once at landing and
    // persisted for the session); the backend resolves platform/type through a
    // single canonical resolver. An explicit source never gets overwritten here.
    const landingAttribution = getLandingAttribution();
    const attributionPayload = landingAttribution
      ? {
          utmSource: landingAttribution.utmSource,
          utmMedium: landingAttribution.utmMedium,
          utmCampaign: landingAttribution.utmCampaign,
          utmContent: landingAttribution.utmContent,
          utmTerm: landingAttribution.utmTerm,
          referrer: landingAttribution.referrer,
          // Every platform click id the resolver knows — dropping one drops the
          // platform for that order (Google Ads used to arrive as DIRECT).
          fbclid: landingAttribution.fbclid,
          gclid: landingAttribution.gclid,
          wbraid: landingAttribution.wbraid,
          gbraid: landingAttribution.gbraid,
          msclkid: landingAttribution.msclkid,
          ttclid: landingAttribution.ttclid,
          twclid: landingAttribution.twclid,
          igshid: landingAttribution.igshid,
          clickId: landingAttribution.clickId,
        }
      : undefined;

    const payload: any = {
      customerId: user?.id,
      trackingSessionId: getOrCreateCtxId(),
      items: orderItems,
      shippingCharge: deliveryCharge,
      shippingAddress: { district, thana, addressLine, fullAddress: addressLine },
      guestName: user ? undefined : guestName,
      guestPhone: user ? undefined : (normalizePhone(guestPhone) || undefined),
      guestEmail: user
        ? undefined
        : guestEmail && !isSyntheticEmail(guestEmail)
          ? guestEmail.trim()
          : undefined,
      paymentOptionType,
      // Customer order note (90-char textarea below): must reach the backend
      // `customerNotes` field or the note is silently lost (admin shows empty).
      customerNotes: customerNotes.trim() || undefined,
      gatewayCode: paymentOptionType === 'CASH_ON_DELIVERY' ? 'cash' : undefined,
      district: district || undefined,
      thana: thana || undefined,
      salesChannel: 'WEBSITE',
      ...(attributionPayload ? { attribution: attributionPayload } : {}),
      // First-party device/technical context (analytics) — frozen onto the order
      // alongside the attribution signals so they stay readable from the order.
      device: collectDeviceContext(),
      // NOTE: sourceEntity is deliberately NOT set here. It means "the entity
      // that brought this order" (showroom/team/person) and is consumed as a
      // campaign key by the attribution resolver — sending the store name made
      // every website order resolve its campaign from the store name instead of
      // utm_campaign. Website identity is already in salesChannel. The platform
      // badge is derived from attribution instead.
      selectedShippingOptionId: config.shippingMode === 'options' ? (selectedShippingOptionId || null) : undefined,
    };

    const isOnlinePayment = paymentOptionType === 'FULL_PAYMENT' || paymentOptionType === 'PARTIAL_PAYMENT';
    if (paymentOptionType === 'PARTIAL_PAYMENT' && partialAmount) {
      payload.partialAmount = parseFloat(partialAmount) || 0;
    }

    if (appliedCoupon?.valid) {
      payload.couponCode = appliedCoupon.coupon.code;
    }

    return { orderItems, payload, isOnlinePayment };
  };

  const handleApplyCoupon = async () => {
    const code = couponInput.trim();
    if (!code) return;
    setCouponLoading(true);
    setCouponError('');
    setAppliedCoupon(null);
    try {
      // P5 (JS diet): coupon validation stays a lazy import() — the orders
      // API module is only needed when a shopper actually applies a coupon.
      const { validateCoupon } = await import('@/lib/api/orders');
      const result = await validateCoupon(code);
      if (result?.valid) {
        setAppliedCoupon(result);
        toast.success(`Coupon "${code}" applied!`);
      } else {
        setCouponError(result?.message || 'Invalid coupon');
        toast.error(result?.message || 'Invalid coupon');
      }
    } catch {
      setCouponError('Failed to validate coupon');
      toast.error('Failed to validate coupon');
    } finally {
      setCouponLoading(false);
    }
  };

  const handleRemoveCoupon = () => {
    setIsCouponExpanded(false);
    setAppliedCoupon(null);
    setCouponInput('');
    setCouponError('');
  };

  const validateShipping = (): boolean => {
    const errors: Record<string, string> = {};
    const districtReq = checkoutCfg?.districtRequired === true;
    if (districtReq && !district.trim()) {
      errors.district = 'Please select a district';
    }
    const thanaReq = checkoutCfg?.thanaRequired === true;
    if (thanaReq && district.trim() && !thana.trim()) {
      errors.thana = 'Please select a thana/upazila';
    }
    const emailEnabled = checkoutCfg?.emailEnabled !== false;
    const emailRequired = checkoutCfg?.emailRequired === true;
    if (!user && emailEnabled) {
      const email = (guestEmail || '').trim();
      if (emailRequired && !email) {
        errors.guestEmail = 'Please enter your email address';
      } else if (
        email &&
        (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
          isSyntheticEmail(email))
      ) {
        errors.guestEmail = 'Please enter a valid email address';
      }
    }
    if (!addressLine.trim() || addressLine.trim().length < 5) {
      errors.addressLine = 'Address must be at least 5 characters';
    }
    if (config.shippingMode === 'options' && config.shippingOptions?.length > 0 && !selectedShippingOptionId) {
      errors.shippingOption = 'Please select a delivery option';
    }
    if (paymentOptionType === 'PARTIAL_PAYMENT') {
      const amt = parseFloat(partialAmount);
      if (!Number.isFinite(amt) || amt <= 0 || amt >= totalWithDelivery) {
        errors.partialAmount = 'Enter an advance amount greater than 0 and less than the total';
      }
    }
    if (!deliveryConfigured) {
      // No rate set: never promise Free, never place the order
      // (backend rejects it too — shown charge = cut charge).
      errors.shippingOption = 'Delivery charge is not set for this store yet. Please contact the store.';
    }
    if (!user) {
      if (!guestName.trim()) {
        errors.guestName = 'Please enter your name';
      }
      if (!guestPhone.trim()) {
        errors.guestPhone = 'Please enter your phone number';
      } else if (!normalizePhone(guestPhone)) {
        errors.guestPhone = 'Please enter a valid Bangladeshi phone number';
      }
    }
    setFieldErrors(errors);
    
    const errorKeys = Object.keys(errors);
    if (errorKeys.length > 0) {
      // Find the first error in visual order: Phone -> Name -> District -> Thana -> Address Detail
      const visualOrder = ['guestPhone', 'guestName', 'guestEmail', 'district', 'thana', 'addressLine', 'shippingOption', 'partialAmount'];
      const firstErrorField = visualOrder.find(k => k in errors);
      if (firstErrorField) {
        setTimeout(() => {
          const element = document.getElementById(`checkout-${firstErrorField}`);
          if (element) {
            element.scrollIntoView({ behavior: 'smooth', block: 'center' });
            element.focus();
          }
        }, 80);
      }
    }

    return errorKeys.length === 0;
  };

  const handlePlaceOrder = async () => {
    if (coItems.length === 0) {
      toast.error(isBuyNow ? 'No item to checkout. Please start a Buy Now again.' : 'Your cart is empty. Please add items to your cart.');
      return;
    }
    if (submitting) return;
    if (!validateShipping()) {
      toast.error('Please fill in all required fields');
      return;
    }
    if (!user) {
      if (!guestName) { toast.error('Please enter your name.'); return }
      if (!guestPhone) { toast.error('Please enter your phone number.'); return }
      if (!normalizePhone(guestPhone)) {
        toast.error('Please enter a valid Bangladeshi phone number (e.g. 01XXXXXXXXX or +8801XXXXXXXXX).');
        return;
      }
      if (checkoutCfg?.emailEnabled !== false && checkoutCfg?.emailRequired === true && !(guestEmail || '').trim()) {
        toast.error('Please enter your email address.');
        return;
      }
    }
    setSubmitting(true);

    try {
      const { orderItems, payload, isOnlinePayment } = buildOrderPayload();

      wasSubmitted.current = true;

      if (isOnlinePayment && gateways.length > 0) {
        const selectedGw = gateways.find(g =>
          g.paymentOptionType === paymentOptionType && g.enabled
        );
        if (selectedGw) {
          payload.gatewayCode = selectedGw.code;
        }
      }
      // One idempotency key per checkout attempt (cart
      // fingerprint): double-tap / network retry / refresh
      // reuses it and the backend returns the first order
      // instead of duplicating it.
      payload.idempotencyKey = checkoutIdempotencyKey(
        'storefront-checkout',
        JSON.stringify({
          items: orderItems.map((i: any) => [i.productId, i.variantId, i.comboId, i.quantity]),
          who: user?.id || normalizePhone(guestPhone) || guestPhone,
        }),
      );
      const order = await createOrder(payload);
      clearCheckoutIdempotencyKey('storefront-checkout');
      // A completed checkout consumes the captured landing attribution so a
      // later, separate order in the same session is not mis-attributed.
      clearLandingAttribution();

      if (isOnlinePayment) {
        // Manual-payment submit lands on thank-you from HERE, not from the
        // modal's submitted panel: clearing the cart re-renders the checkout
        // page into its empty-cart state, which unmounts the modal (and its
        // "View Order Status" button) before the user can ever see it — the
        // customer was left staring at an empty cart with a saved order and
        // a saved payment. Navigate in the same tick, mirroring the Pay
        // Later / modal-close path. This callback is invoked only by the
        // manual "I Have Sent the Money" submit (see PaymentPopup
        // onSuccess); PGW initiation redirects externally and never calls it.
        paymentSuccessCallback.current = () => {
          // Flag BEFORE clearing (see the state comment): the cleared cart
          // would otherwise paint the empty-cart guard before navigation.
          setIsRedirectingToThankYou(true);
          coClear();
          try {
            ['checkout_guestName','checkout_guestPhone','checkout_guestEmail','checkout_district','checkout_thana',
             'checkout_address','checkout_notes','checkout_paymentOptionType'].forEach(k => { localStorage.removeItem(k); sessionStorage.removeItem(k); });
          } catch (err) { console.error('Failed to clear checkout storage:', err); }
          router.push(`/checkout/thank-you?orderId=${order.id}&t=${order.viewToken || ''}&pending=true${isBuyNow ? '&mode=buynow' : ''}`);
        };
        // The modal's pay-now amount: for PARTIAL it is the deposit the
        // customer entered, not the full total — the modal header, the Send
        // Money form amount, AND the submitted payment amount all come from
        // this value, so sending the full total here recorded a ৳640 payment
        // for a ৳100 deposit.
        setPaymentPopup({ orderId: order.id, total: (paymentOptionType === 'PARTIAL_PAYMENT' && partialAmount ? parseFloat(partialAmount) : totalWithDelivery), viewToken: order.viewToken });
      } else {
        // Same flag-before-clear as the manual path (covers COD + Buy Now).
        setIsRedirectingToThankYou(true);
        coClear();
        try {
          ['checkout_guestName','checkout_guestPhone','checkout_guestEmail','checkout_district','checkout_thana',
           'checkout_address','checkout_notes','checkout_paymentOptionType'].forEach(k => { localStorage.removeItem(k); sessionStorage.removeItem(k); });
        } catch (err) { console.error('Failed to clear checkout storage:', err); }
        router.push(`/checkout/thank-you?orderId=${order.id}&t=${order.viewToken || ''}${isBuyNow ? '&mode=buynow' : ''}`);
      }
    } catch (err: any) {
      const message = err?.response?.data?.message || 'Failed to place order. Please try again.';
      if (message.includes('phone number has been blocked')) {
        setBlockedPhoneOpen(true);
      } else {
        toast.error(message);
      }
      if (message.includes('no longer exist')) {
        coClear();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handlePayNow = handlePlaceOrder;

  const handlePhoneBlur = () => {
    if (user) return;
    const normalized = normalizePhone(guestPhone);
    if (!normalized) return;
    if (phoneCheckTimer.current) clearTimeout(phoneCheckTimer.current);
    phoneCheckTimer.current = setTimeout(async () => {
      const blocked = await checkPhoneBlocked(normalized);
      if (blocked) setBlockedPhoneOpen(true);
    }, 400);
  };

  const s = config.currency.symbol || '৳';
  return {
    items, cartTotal, clearCart, updateQuantity, removeFromCart, buyNowItem, updateBuyNowQuantity, removeBuyNow, clearBuyNow, isBuyNow, coItems, coTotal, couponInput, setCouponInput, appliedCoupon, setAppliedCoupon, couponError, setCouponError, couponLoading, setCouponLoading, couponCode, autoDiscount, byDiscount, evaluatedCouponCode, isEvaluating, coUpdateQuantity, coRemoveItem, coClear, user, config, checkoutStyle, singleColumn, summaryFirst, router, PII_KEYS, readStorage, mounted, setMounted, districts, setDistricts, thanas, setThanas, district, setDistrict, thana, setThana, addressLine, setAddressLine, customerNotes, setCustomerNotes, isNotesExpanded, setIsNotesExpanded, isCouponExpanded, setIsCouponExpanded, isItemsExpanded, setIsItemsExpanded, isMobileSummaryOpen, setIsMobileSummaryOpen, submitting, setSubmitting, guestName, setGuestName, guestPhone, setGuestPhone, guestEmail, setGuestEmail, paymentOptionType, setPaymentOptionType, partialAmount, setPartialAmount, paymentPopup, setPaymentPopup, isRedirectingToThankYou, setIsRedirectingToThankYou, blockedPhoneOpen, setBlockedPhoneOpen, phoneCheckTimer, paymentSuccessCallback, selectedShippingOptionId, setSelectedShippingOptionId, wasSubmitted, fieldErrors, setFieldErrors, clearFieldError, checkoutCfg, gateways, setGateways, loadErrors, setLoadErrors, loadRetryNonce, setLoadRetryNonce, hasCodGateway, hasFullPayment, hasPartialPayment, deliveryCharge, deliveryConfigured, noDeliveryError, discountsSettled, effAutoDiscount, couponBase, discountAmount, totalWithDelivery, validPhone, showPhoneError, phoneOk, canSubmit, cartSignature, cartAttemptId, lastSignatureRef, getLeadData, leadDataRef, buildOrderPayload, handleApplyCoupon, handleRemoveCoupon, validateShipping, handlePlaceOrder, handlePayNow, handlePhoneBlur, s,
  };
}
