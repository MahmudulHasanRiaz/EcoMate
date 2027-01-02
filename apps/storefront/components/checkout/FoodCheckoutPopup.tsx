"use client";
/**
 * Food theme Place Order popup (Space co-box, Boss screenshot
 * 2027-01-02). Presentation only: every field, validation rule,
 * total and payment flow comes from useCheckoutEngine — the same
 * hook the Classic checkout page renders — so popup and page can
 * never diverge. Merchant picks page vs popup in theme settings
 * (checkout.settings.mode); absent = Food popup, others page.
 */
import React, { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useCheckoutEngine } from "./useCheckoutEngine";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { CHECKOUT_POPUP_EVENT } from "@/lib/design-templates/checkout-style";
import { cartLineTotal } from "@/lib/customization";
import "../design-templates/builder/food-space.css";

const PaymentPopup = dynamic(
  () => import("@/app/(main)/checkout/PaymentPopup").then((m) => m.PaymentPopup),
  { ssr: false },
);
const BlockedPhoneDialog = dynamic(
  () => import("@/components/BlockedPhoneDialog").then((m) => ({ default: m.BlockedPhoneDialog })),
  { ssr: false },
);

const XIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
);

export function FoodCheckoutPopup({ onClose }: { onClose: () => void }) {
  const e = useCheckoutEngine();
  const {
    coItems, coTotal, config, user, checkoutCfg, s,
    guestName, setGuestName, guestPhone, setGuestPhone, guestEmail, setGuestEmail,
    districts, thanas, district, setDistrict, thana, setThana,
    addressLine, setAddressLine, customerNotes, setCustomerNotes,
    isNotesExpanded, setIsNotesExpanded,
    deliveryCharge, deliveryConfigured, noDeliveryError,
    selectedShippingOptionId, setSelectedShippingOptionId,
    hasCodGateway, hasFullPayment, hasPartialPayment,
    paymentOptionType, setPaymentOptionType, partialAmount, setPartialAmount,
    couponInput, setCouponInput, appliedCoupon, couponError, couponLoading,
    isCouponExpanded, setIsCouponExpanded, handleApplyCoupon, handleRemoveCoupon,
    effAutoDiscount, discountAmount, totalWithDelivery,
    fieldErrors, clearFieldError, showPhoneError, handlePhoneBlur,
    submitting, handlePlaceOrder, paymentPopup, setPaymentPopup,
    paymentSuccessCallback, coClear, isBuyNow, router, checkoutStyle,
    blockedPhoneOpen, setBlockedPhoneOpen, loadErrors, setLoadRetryNonce,
    isRedirectingToThankYou,
  } = e;

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  const phone = (config.store?.phone || config.order?.callNumber || "").replace(/[^0-9+]/g, "");
  const wa = (config.social?.whatsapp || config.order?.whatsapp || "").replace(/[^0-9]/g, "");
  const err = (k: string) => fieldErrors[k]
    ? <span className="co-error" role="alert">{fieldErrors[k]}</span> : null;
  const money = (n: number) => `${s}${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

  const payOptions: { type: typeof paymentOptionType; label: string }[] = [
    ...(hasCodGateway ? [{ type: "CASH_ON_DELIVERY" as const, label: "Cash on Delivery - ক্যাশ অন ডেলিভারি" }] : []),
    ...(hasFullPayment ? [{ type: "FULL_PAYMENT" as const, label: "Full Payment - সম্পূর্ণ পেমেন্ট" }] : []),
    ...(hasPartialPayment ? [{ type: "PARTIAL_PAYMENT" as const, label: "Partial Payment - আংশিক পেমেন্ট" }] : []),
  ];

  return (
    <div className="food-space">
      <div className="overlay">
        <div className="scrim" onClick={onClose} />
        <div className="co-wrap">
          <div className="co-box" role="dialog" aria-modal="true" aria-label="Place Order">
            <button type="button" className="co-close" aria-label="Close checkout" onClick={onClose}>
              <XIcon />
            </button>
            <h2>Place Order</h2>
            {(loadErrors.gateways || loadErrors.districts || loadErrors.thanas) && (
              <div className="co-error" role="alert">
                {loadErrors.gateways ? "Payment options couldn't be loaded. " : "Delivery areas couldn't be loaded. "}
                <button type="button" onClick={() => setLoadRetryNonce((n: number) => n + 1)}><b>Try again</b></button>
              </div>
            )}
            {isRedirectingToThankYou ? (
              <div className="co-form" role="status">
                <p><b>Order placed successfully - অর্ডার সফল হয়েছে</b></p>
                <p>Taking you to your order confirmation…</p>
              </div>
            ) : coItems.length === 0 ? (
              <div className="co-form">
                <p>Your cart is empty.</p>
                <button type="button" className="btn-place" onClick={onClose}>Continue Shopping</button>
              </div>
            ) : (
              <form className="co-form" noValidate onSubmit={(ev) => { ev.preventDefault(); handlePlaceOrder(); }}>
                <section className="co-order">
                  <div className="co-order-head">
                    <span className="t">Your Order - আপনার অর্ডার</span>
                    <span className="c">{coItems.reduce((n: number, i: any) => n + i.quantity, 0)} {coItems.length === 1 ? "item" : "items"}</span>
                  </div>
                  <div className="co-items">
                    {coItems.map((item: any, idx: number) => (
                      <div className="co-item" key={`${item.id}-${item.variantId || ""}-${idx}`}>
                        <span className="th">{item.image ? <img src={item.image} alt="" /> : null}</span>
                        <div className="mid">
                          <h3 className="nm">{item.name}</h3>
                          <div className="co-chips">
                            {item.variantLabel ? <span className="chip">{item.variantLabel}</span> : null}
                            <span className="chip">Qty {item.quantity}</span>
                            {item.quantity > 1 ? <span>{money(item.price)} each</span> : null}
                          </div>
                        </div>
                        <span className="lt">{money(cartLineTotal(item))}</span>
                      </div>
                    ))}
                  </div>
                </section>

                {user ? (
                  <div className="co-order">
                    <div className="co-order-head">
                      <span className="t">{[user.firstName, user.lastName].filter(Boolean).join(" ") || "Logged in user"}</span>
                      <span className="c">{user.phoneNumber || user.email}</span>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="co-grid">
                      <label className="field">
                        <span>Name - নাম</span>
                        <input id="checkout-guestName" name="name" autoComplete="name"
                          placeholder="Your name" value={guestName}
                          onChange={(ev) => { setGuestName(ev.target.value); clearFieldError("guestName"); }} />
                        {err("guestName")}
                      </label>
                      <label className="field">
                        <span>Phone - ফোন</span>
                        <input id="checkout-guestPhone" name="phone" type="tel" inputMode="tel"
                          autoComplete="tel" placeholder="01XXXXXXXXX" value={guestPhone}
                          onChange={(ev) => { setGuestPhone(ev.target.value); clearFieldError("guestPhone"); }}
                          onBlur={handlePhoneBlur} />
                        {err("guestPhone")}
                        {showPhoneError && !fieldErrors.guestPhone
                          ? <span className="co-error" role="alert">Please enter a valid Bangladeshi phone number</span> : null}
                      </label>
                    </div>
                    {checkoutCfg?.emailEnabled !== false && (
                      <label className="field">
                        <span>Email - ইমেইল{checkoutCfg?.emailRequired ? " *" : " (ঐচ্ছিক)"}</span>
                        <input id="checkout-guestEmail" name="email" type="email" autoComplete="email"
                          placeholder="Your email" value={guestEmail}
                          onChange={(ev) => { setGuestEmail(ev.target.value); clearFieldError("guestEmail"); }} />
                        {err("guestEmail")}
                      </label>
                    )}
                  </>
                )}

                {(checkoutCfg?.districtEnabled !== false || (checkoutCfg?.thanaEnabled !== false && district)) && (
                  <div className="co-grid co-grid-2">
                    {checkoutCfg?.districtEnabled !== false && (
                      <label className="field">
                        <span>District - জেলা{checkoutCfg?.districtRequired ? " *" : " (ঐচ্ছিক)"}</span>
                        <select id="checkout-district" value={district}
                          onChange={(ev) => { setDistrict(ev.target.value); setThana(""); clearFieldError("district"); }}>
                          <option value="">জেলা সিলেক্ট করুন</option>
                          {districts.map((d: any) => (
                            <option key={d.name} value={d.name}>{d.nameBn ? `${d.name}-${d.nameBn}` : d.name}</option>
                          ))}
                        </select>
                        {err("district")}
                      </label>
                    )}
                    {checkoutCfg?.thanaEnabled !== false && district && (
                      <label className="field">
                        <span>Thana - থানা{checkoutCfg?.thanaRequired ? " *" : " (ঐচ্ছিক)"}</span>
                        <select id="checkout-thana" value={thana}
                          onChange={(ev) => { setThana(ev.target.value); clearFieldError("thana"); }}>
                          <option value="">থানা/উপজেলা সিলেক্ট করুন</option>
                          {thanas.map((t: any) => (
                            <option key={t.name} value={t.name}>{t.nameBn ? `${t.name}-${t.nameBn}` : t.name}</option>
                          ))}
                        </select>
                        {err("thana")}
                      </label>
                    )}
                  </div>
                )}

                <label className="field">
                  <span>Address - ঠিকানা</span>
                  <AutoGrowTextarea id="checkout-addressLine" name="address" rows={2}
                    placeholder="House, road, area, city - বাড়ি, রাস্তা, এলাকা, শহর"
                    value={addressLine}
                    onChange={(ev: any) => { setAddressLine(ev.target.value); clearFieldError("addressLine"); }} />
                  {err("addressLine")}
                </label>

                <div className="co-grid">
                  <div className="field">
                    <span className="co-lab">Delivery Charge - ডেলিভারি চার্জ</span>
                    {config.shippingMode === "options" && config.shippingOptions?.length > 0 ? (
                      config.shippingOptions.map((opt: any) => (
                        <button key={opt.id} type="button" className="opt-box"
                          aria-pressed={selectedShippingOptionId === opt.id}
                          onClick={() => { setSelectedShippingOptionId(opt.id); clearFieldError("shippingOption"); }}>
                          <span className="lab">{opt.name}</span>
                          <span className="amt">{money(Number(opt.amount))}</span>
                        </button>
                      ))
                    ) : !deliveryConfigured ? (
                      <div className="co-error" role="alert" id="checkout-shippingOption" tabIndex={-1}>
                        Delivery charge is not set for this store yet. Please contact the store.
                      </div>
                    ) : deliveryCharge === 0 ? (
                      <div className="free-box">
                        <span className="lab">Free Delivery - ফ্রি ডেলিভারি</span>
                        <span className="amt">{s}0</span>
                        {config.delivery.freeDeliveryMin > 0
                          ? <span className="note">Applied automatically for orders over {money(config.delivery.freeDeliveryMin)}</span> : null}
                      </div>
                    ) : (
                      <button type="button" className="opt-box" aria-pressed="true">
                        <span className="lab">Standard Delivery - সাধারণ ডেলিভারি{district ? ` (${district})` : ""}</span>
                        <span className="amt">{money(deliveryCharge)}</span>
                      </button>
                    )}
                    {noDeliveryError ? <span className="co-error" role="alert">{noDeliveryError}</span> : null}
                    {err("shippingOption")}
                  </div>
                  <div className="field">
                    <span className="co-lab">Payment Method - পেমেন্ট পদ্ধতি</span>
                    {payOptions.map((o) => (
                      <button key={o.type} type="button" className="opt-box pay"
                        aria-pressed={paymentOptionType === o.type}
                        onClick={() => setPaymentOptionType(o.type)}>
                        <span className="lab">{o.label}</span>
                      </button>
                    ))}
                    {paymentOptionType === "PARTIAL_PAYMENT" && (
                      <label className="field">
                        <span>Partial Payment Amount ({s})</span>
                        <input id="checkout-partialAmount" type="number" min={1} value={partialAmount}
                          onChange={(ev) => { setPartialAmount(ev.target.value); clearFieldError("partialAmount"); }}
                          placeholder="Enter amount to pay now" />
                        {err("partialAmount")}
                      </label>
                    )}
                  </div>
                </div>

                {!isCouponExpanded && !appliedCoupon?.valid ? (
                  <button type="button" className="co-lab" style={{ textAlign: "left", textDecoration: "underline" }}
                    onClick={() => setIsCouponExpanded(true)}>
                    + কুপন কোড আছে? Have a coupon code?
                  </button>
                ) : appliedCoupon?.valid ? (
                  <div className="co-summary">
                    <div className="row">
                      <span>Coupon {appliedCoupon.coupon.code}</span>
                      <button type="button" onClick={handleRemoveCoupon}><b>Remove</b></button>
                    </div>
                  </div>
                ) : (
                  <div className="co-grid">
                    <button type="button" className="co-lab" aria-expanded={true}
                      style={{ textAlign: "left", textDecoration: "underline" }}
                      onClick={() => setIsCouponExpanded(false)}>
                      কুপন কোড আছে? Have a coupon code?
                    </button>
                    <label className="field">
                      <span>Coupon - কুপন</span>
                      <input value={couponInput} autoFocus placeholder="Coupon code"
                        onChange={(ev) => setCouponInput(ev.target.value)}
                        onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); handleApplyCoupon(); } }} />
                      {couponError ? <span className="co-error" role="alert">{couponError}</span> : null}
                    </label>
                    <div className="field">
                      <span className="co-lab">&nbsp;</span>
                      <button type="button" className="opt-box pay" disabled={couponLoading} onClick={handleApplyCoupon}>
                        <span className="lab">{couponLoading ? "Applying..." : "Apply - প্রয়োগ করুন"}</span>
                      </button>
                    </div>
                  </div>
                )}

                {!isNotesExpanded ? (
                  <button type="button" className="co-lab" style={{ textAlign: "left", textDecoration: "underline" }}
                    onClick={() => setIsNotesExpanded(true)}>
                    + ডেলিভারি নির্দেশনা বা অর্ডার নোট যোগ করুন (ঐচ্ছিক)
                  </button>
                ) : (
                  <label className="field">
                    <span>Order notes - অর্ডার নোট{" "}
                      <button type="button" aria-expanded={true}
                        style={{ textDecoration: "underline" }}
                        onClick={(ev) => { ev.preventDefault(); setIsNotesExpanded(false); }}>
                        Collapse
                      </button>
                    </span>
                    <AutoGrowTextarea rows={2} maxLength={90} value={customerNotes}
                      placeholder="অর্ডার সম্পর্কে কোনো বিশেষ ডেলিভারি নির্দেশনা বা নোট থাকলে লিখুন (ঐচ্ছিক)..."
                      onChange={(ev: any) => setCustomerNotes(ev.target.value)} />
                    <span className="c">{customerNotes.length} / 90</span>
                  </label>
                )}

                <div className="co-summary">
                  <div className="row"><span>Items - আইটেম</span><b>{money(coTotal)}</b></div>
                  {effAutoDiscount > 0 && (
                    <div className="row"><span>Discount - ছাড়</span><b>-{money(effAutoDiscount)}</b></div>
                  )}
                  {discountAmount > 0 && (
                    <div className="row"><span>Coupon - কুপন</span><b>-{money(discountAmount)}</b></div>
                  )}
                  <div className="row">
                    <span>Delivery - ডেলিভারি</span>
                    <b>{deliveryCharge === 0 ? "Free - ফ্রি" : money(deliveryCharge)}</b>
                  </div>
                  <div className="total">
                    <span className="lab">Total - মোট</span>
                    <span className="amt">{money(totalWithDelivery)}</span>
                  </div>
                </div>

                <button type="submit" className="btn-place" disabled={submitting}>
                  {submitting
                    ? "Placing Order... - অর্ডার হচ্ছে..."
                    : paymentOptionType === "CASH_ON_DELIVERY"
                      ? "Place Order - অর্ডার করুন"
                      : `Pay ${money(paymentOptionType === "PARTIAL_PAYMENT" && partialAmount ? parseFloat(partialAmount) || 0 : totalWithDelivery)}`}
                </button>

                {(phone || wa) && (
                  <div className="co-help">
                    <div>
                      <span className="a">অর্ডার করতে সমস্যা হচ্ছে?</span>
                      <span className="b">আমরা সবসময় আপনাকে সাহায্য করতে প্রস্তুত</span>
                    </div>
                    <div className="co-help-btns">
                      {phone ? <a href={`tel:${phone}`} style={{ background: "#f26b4f" }}>ফোনে অর্ডার</a> : null}
                      {wa ? <a href={`https://wa.me/${wa}`} target="_blank" rel="noopener" style={{ background: "#25d366" }}>হোয়াটসএপ-এ অর্ডার</a> : null}
                    </div>
                  </div>
                )}

                <p className="co-terms">
                  By placing order, you agree to {config.store?.name || "EcoMate"}&apos;s{" "}
                  <Link href="/terms-conditions" onClick={onClose}>Terms &amp; Conditions</Link>,{" "}
                  <Link href="/privacy-policy" onClick={onClose}>Privacy Policy</Link>, and{" "}
                  <Link href="/refund-policy" onClick={onClose}>Return Policy</Link>.
                </p>
              </form>
            )}
          </div>
        </div>
      </div>

      {paymentPopup && (
        <PaymentPopup
          orderId={paymentPopup.orderId}
          total={paymentPopup.total}
          viewToken={paymentPopup.viewToken}
          guestPhone={guestPhone}
          guestName={guestName}
          isBuyNow={isBuyNow}
          popupStyle={checkoutStyle.popup}
          onSuccess={() => paymentSuccessCallback.current?.()}
          onGatewayRedirect={() => {
            coClear();
            try {
              ["checkout_guestName", "checkout_guestPhone", "checkout_guestEmail", "checkout_district", "checkout_thana",
               "checkout_address", "checkout_notes", "checkout_paymentOptionType"].forEach((k) => { localStorage.removeItem(k); sessionStorage.removeItem(k); });
            } catch { /* storage unavailable */ }
          }}
          onClose={() => {
            paymentSuccessCallback.current = null;
            setPaymentPopup(null);
            router.push(`/checkout/thank-you?orderId=${paymentPopup.orderId}&t=${paymentPopup.viewToken}&pending=true${isBuyNow ? "&mode=buynow" : ""}`);
          }}
        />
      )}
      <BlockedPhoneDialog
        open={blockedPhoneOpen}
        onClose={() => setBlockedPhoneOpen(false)}
        message={config.order?.blockedPhoneMessage || "This phone number has been blocked. Please contact support."}
        callNumber={config.order?.callNumber || config.store?.phone}
        whatsapp={config.order?.whatsapp}
      />
    </div>
  );
}

/** Mounted once in the (main) layout for Food stores; entry points
 *  dispatch CHECKOUT_POPUP_EVENT only when theme mode = popup. */
export default function FoodCheckoutPopupHost() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  // Host lives in the (main) layout, so it survives the thank-you
  // navigation: without this the popup stayed open over the
  // confirmation page showing the just-cleared cart as empty.
  useEffect(() => {
    if (pathname?.startsWith("/checkout")) setOpen(false);
  }, [pathname]);
  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(CHECKOUT_POPUP_EVENT, onOpen);
    return () => window.removeEventListener(CHECKOUT_POPUP_EVENT, onOpen);
  }, []);
  if (!open) return null;
  return <FoodCheckoutPopup onClose={() => setOpen(false)} />;
}
