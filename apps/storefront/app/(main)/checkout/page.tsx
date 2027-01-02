"use client";

import React from 'react';
import { getItemKey, VariantAttribute } from '@/context/CartContext';
import { useCheckoutEngine } from '@/components/checkout/useCheckoutEngine';
import { ChevronDown, ShieldCheck, X, Minus, Plus, Package2, Loader2, CreditCard, Banknote, ArrowLeft, AlertTriangle } from 'lucide-react';
import dynamic from 'next/dynamic';
import { GatewayChips } from './GatewayChips';

// P5 (JS diet): closed-by-default overlays are loaded on demand, out of the
// checkout route's initial bundle. Both are prop-driven (open / popup state
// lives in this page), so a state change that lands before the chunk arrives
// is honoured as soon as it mounts. The payment popup's fallback mirrors its
// own internal loading card; the blocked-phone dialog renders nothing until
// loaded (it can only be triggered by a phone-field blur, long after load).
const PaymentPopup = dynamic(() => import('./PaymentPopup').then((m) => m.PaymentPopup), {
  ssr: false,
  loading: () => (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="payment-pop-in bg-white rounded-2xl p-8 max-w-sm w-full text-center">
        <Loader2 className="animate-spin mx-auto mb-4 text-brand-blue" size={32} />
        <p className="text-gray-500">Loading payment options...</p>
      </div>
    </div>
  ),
});
const BlockedPhoneDialog = dynamic(
  () => import('@/components/BlockedPhoneDialog').then((m) => ({ default: m.BlockedPhoneDialog })),
  { ssr: false },
);
import Image from 'next/image';
import Link from 'next/link';
import { motion, AnimatePresence } from 'motion/react';
import { resolveDerivativeUrl } from '@/lib/image-derivative';
import { cartLineTotal } from '@/lib/customization';
import { AutoGrowTextarea } from '@/components/checkout/AutoGrowTextarea';

function formatAttributes(attrs: VariantAttribute[] | undefined, fallback?: string): string | null {
  if (attrs && attrs.length > 0) {
    return attrs.map((a) => `${a.name}: ${a.value}`).join(', ');
  }
  if (fallback && fallback.trim()) return fallback;
  return null;
}

interface SearchableSelectProps {
  id?: string;
  placeholder: string;
  options: Array<{ name: string; nameBn?: string }>;
  value: string;
  onChange: (val: string) => void;
  error?: boolean;
}

function SearchableSelect({
  id,
  placeholder,
  options,
  value,
  onChange,
  error,
}: SearchableSelectProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const [search, setSearch] = React.useState('');
  const containerRef = React.useRef<HTMLDivElement>(null);

  const currentValueLabel = React.useMemo(() => {
    if (!value) return '';
    const found = options.find((opt) => opt.name === value);
    if (!found) return value;
    return found.nameBn ? `${found.name}-${found.nameBn}` : found.name;
  }, [value, options]);

  const filteredOptions = React.useMemo(() => {
    if (!search) return options;
    
    const normalizeBengali = (str: string) => {
      return str
        .replace(/\u09AF\u09BC/g, '\u09DF') // য + ় -> য়
        .replace(/\u09A1\u09BC/g, '\u09DC') // ড + ় -> ড়
        .replace(/\u09A2\u09BC/g, '\u09DD') // ঢ + ় -> ঢ়
        // Now remove all remaining Nuktas so that exact matches aren't strict on dots
        .replace(/\u09BC/g, '')
        // Convert য় to য, ড় to ড, ঢ় to ঢ for fuzzy matching
        .replace(/\u09DF/g, '\u09AF') // য় -> য
        .replace(/\u09DC/g, '\u09A1') // ড় -> ড
        .replace(/\u09DD/g, '\u09A2') // ঢ় -> ঢ
        .replace(/\u0981/g, '') // remove candrabindu
        .toLowerCase();
    };

    const q = normalizeBengali(search);
    return options.filter((opt) => {
      const en = opt.name.toLowerCase();
      const bn = opt.nameBn ? normalizeBengali(opt.nameBn) : '';
      return en.includes(q) || bn.includes(q);
    });
  }, [search, options]);

  React.useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  return (
    <div ref={containerRef} className="relative w-full">
      <div className="relative">
        <input
          id={id}
          type="text"
          placeholder={placeholder}
          value={isOpen ? search : currentValueLabel}
          onFocus={() => {
            setIsOpen(true);
            setSearch('');
          }}
          onChange={(e) => {
            setSearch(e.target.value);
            setIsOpen(true);
          }}
          className={`w-full h-11 border rounded-md pl-3.5 pr-10 text-xs outline-none bg-white font-medium transition-all focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 ${
            error ? 'border-red-400' : 'border-gray-250'
          }`}
          autoComplete="off"
        />
        <ChevronDown
          size={14}
          className={`absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none transition-transform duration-200 ${
            isOpen ? 'rotate-180' : ''
          }`}
        />
      </div>

      {isOpen && (
        <div className="absolute z-[110] left-0 right-0 mt-1 max-h-60 overflow-y-auto bg-white border border-gray-200 rounded-md shadow-lg py-1">
          {filteredOptions.length > 0 ? (
            filteredOptions.map((opt) => {
              const label = opt.nameBn ? `${opt.name}-${opt.nameBn}` : opt.name;
              return (
                <button
                  key={opt.name}
                  type="button"
                  onClick={() => {
                    onChange(opt.name);
                    setIsOpen(false);
                    setSearch('');
                  }}
                  className={`w-full text-left px-4 py-2 text-xs font-medium hover:bg-brand-blue/5 hover:text-brand-blue transition-colors ${
                    value === opt.name ? 'bg-brand-blue/10 text-brand-blue font-bold' : 'text-gray-700'
                  }`}
                >
                  {label}
                </button>
              );
            })
          ) : (
            <div className="px-4 py-2.5 text-xs text-muted-foreground italic">No results found</div>
          )}
        </div>
      )}
    </div>
  );
}

function CheckoutItemRow({ item, removeFromCart, updateQuantity, currencySymbol }: any) {
  const s = currencySymbol || '৳';
  const key = getItemKey(item);
  const [imgError, setImgError] = React.useState(false);
  const [imgFallbackError, setImgFallbackError] = React.useState(false);
  const resolvedImg = imgError
    ? (!imgFallbackError && item.productImage ? item.productImage : '/placeholder.svg')
    : (item.image || '/placeholder.svg');
  return (
    <div className="flex gap-3 py-3.5 border-b border-gray-100 last:border-0 items-start">
      {/* Thumbnail with Badge */}
      <div className="relative flex-shrink-0">
        <div className="w-14 h-14 border border-gray-200 rounded-md flex items-center justify-center p-1 bg-white">
          {imgError ? (
            <div className="w-full h-full flex items-center justify-center bg-gray-100 rounded">
              <Package2 size={20} className="text-gray-300" />
            </div>
          ) : (
            <Image
              src={resolvedImg}
              alt={item.name}
              width={56}
              height={56}
              className="w-full h-full object-contain rounded"
              onError={() => {
                if (!imgError) setImgError(true);
                else if (item.productImage) setImgFallbackError(true);
              }}
            />
          )}
        </div>
        <span className="absolute -top-1.5 -right-1.5 bg-gray-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] font-bold shadow-sm border border-white">
          {item.quantity}
        </span>
      </div>

      {/* Item Details */}
      <div className="flex-1 min-w-0">
        <h3 className="text-xs font-bold text-gray-800 leading-snug break-words">
          {item.name}
        </h3>
        
        {/* Attributes or Sub items */}
        {item.isCombo ? (
          item.comboItems && (
            <div className="mt-1 space-y-0.5">
              {item.comboItems.map((sub: any, idx: number) => {
                const selAttrs = item.comboSelectionAttributes?.[sub.productId];
                const selLabel = item.comboSelectionLabels?.[sub.productId];
                const subAttrText = formatAttributes(selAttrs, selLabel);
                return (
                  <div key={idx} className="text-[10px] text-gray-400 leading-tight">
                    • {sub.productName} &times; {sub.quantity} {subAttrText && `(${subAttrText})`}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          (() => {
            const attrText = formatAttributes(item.variantAttributes, item.variantLabel);
            if (attrText) {
              return (
                <span className="block text-[10px] text-gray-400 mt-0.5 font-medium leading-tight">
                  {attrText}
                </span>
              );
            }
            return null;
          })()
        )}

        {item.customization && item.customization.lines.length > 0 && (
          <div className="mt-1 space-y-0.5">
            <span className="inline-block text-[9px] font-semibold uppercase tracking-wide text-brand-blue border border-brand-blue/40 rounded-sm px-1 py-px">Customized</span>
            {item.customization.lines.map((l: { label: string; value: string }, idx: number) => (
              <div key={idx} className="text-[10px] text-gray-500 leading-tight">
                {l.label}: {l.value}
              </div>
            ))}
          </div>
        )}

        {/* Quantity Controls & Remove */}
        <div className="flex items-center gap-2 mt-1.5">
          <div className="flex items-center h-5.5 border border-gray-200 rounded bg-[#f9fafb] overflow-hidden">
            <button onClick={() => updateQuantity(key, item.quantity - 1)} className="w-5 h-full flex items-center justify-center text-gray-500 hover:bg-gray-100 cursor-pointer"><Minus size={9} /></button>
            <span className="w-7 h-full flex items-center justify-center bg-white text-[10px] font-bold text-gray-800">{item.quantity}</span>
            <button onClick={() => updateQuantity(key, item.quantity + 1)} className="w-5 h-full flex items-center justify-center text-brand-blue hover:bg-gray-100 cursor-pointer"><Plus size={9} /></button>
          </div>
          <button onClick={() => removeFromCart(key)} className="text-[10px] text-red-500 hover:text-red-650 font-bold ml-1 transition-colors cursor-pointer">Remove</button>
        </div>
      </div>

      {/* Price */}
      <div className="text-xs font-bold text-gray-800 shrink-0 self-start mt-0.5">
        {s}{cartLineTotal(item).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}
      </div>
    </div>
  );
}


export default function CheckoutPage() {
  const { items, cartTotal, clearCart, updateQuantity, removeFromCart, buyNowItem, updateBuyNowQuantity, removeBuyNow, clearBuyNow, isBuyNow, coItems, coTotal, couponInput, setCouponInput, appliedCoupon, setAppliedCoupon, couponError, setCouponError, couponLoading, setCouponLoading, couponCode, autoDiscount, byDiscount, evaluatedCouponCode, isEvaluating, coUpdateQuantity, coRemoveItem, coClear, user, config, checkoutStyle, singleColumn, summaryFirst, router, PII_KEYS, readStorage, mounted, setMounted, districts, setDistricts, thanas, setThanas, district, setDistrict, thana, setThana, addressLine, setAddressLine, customerNotes, setCustomerNotes, isNotesExpanded, setIsNotesExpanded, isCouponExpanded, setIsCouponExpanded, isItemsExpanded, setIsItemsExpanded, isMobileSummaryOpen, setIsMobileSummaryOpen, submitting, setSubmitting, guestName, setGuestName, guestPhone, setGuestPhone, guestEmail, setGuestEmail, paymentOptionType, setPaymentOptionType, partialAmount, setPartialAmount, paymentPopup, setPaymentPopup, isRedirectingToThankYou, setIsRedirectingToThankYou, blockedPhoneOpen, setBlockedPhoneOpen, phoneCheckTimer, paymentSuccessCallback, selectedShippingOptionId, setSelectedShippingOptionId, wasSubmitted, fieldErrors, setFieldErrors, clearFieldError, checkoutCfg, gateways, setGateways, loadErrors, setLoadErrors, loadRetryNonce, setLoadRetryNonce, hasCodGateway, hasFullPayment, hasPartialPayment, deliveryCharge, deliveryConfigured, noDeliveryError, discountsSettled, effAutoDiscount, couponBase, discountAmount, totalWithDelivery, validPhone, showPhoneError, phoneOk, canSubmit, cartSignature, cartAttemptId, lastSignatureRef, getLeadData, leadDataRef, buildOrderPayload, handleApplyCoupon, handleRemoveCoupon, validateShipping, handlePlaceOrder, handlePayNow, handlePhoneBlur, s } = useCheckoutEngine();

  const renderCartItems = () => {
    if (coItems.length === 0) {
      return <p className="text-gray-400 text-xs py-2">Your cart is empty.</p>;
    }

    const maxVisible = 2;
    const hasMore = coItems.length > maxVisible;
    const visibleItems = isItemsExpanded ? coItems : coItems.slice(0, maxVisible);

    return (
      <div className="divide-y divide-gray-100">
        {visibleItems.map(item => (
          <CheckoutItemRow
            key={getItemKey(item)}
            item={item}
            removeFromCart={coRemoveItem}
            updateQuantity={coUpdateQuantity}
            currencySymbol={s}
          />
        ))}
        {hasMore && (
          <button
            onClick={() => setIsItemsExpanded(!isItemsExpanded)}
            className="w-full text-center py-2.5 text-xs text-brand-blue font-bold hover:underline flex items-center justify-center gap-1 mt-1 cursor-pointer"
          >
            {isItemsExpanded ? 'Show less' : `+ Show ${coItems.length - maxVisible} more item${coItems.length - maxVisible > 1 ? 's' : ''}`}
            <ChevronDown size={12} className={`transform transition-transform ${isItemsExpanded ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>
    );
  };

  const renderCouponSection = () => {
    // Coupon stays hidden behind one quiet link until the shopper asks
    // for it — click expands the code field + Apply (all templates
    // share this checkout, so this covers every website checkout).
    if (!appliedCoupon?.valid && !isCouponExpanded) {
      return (
        <button
          type="button"
          onClick={() => setIsCouponExpanded(true)}
          aria-expanded={false}
          className="text-xs font-semibold text-brand-blue hover:text-brand-blue/80 transition-colors flex items-center gap-1 cursor-pointer outline-none"
        >
          <Plus size={14} /> কুপন কোড আছে? Have a coupon code?
        </button>
      );
    }
    return (
      <div className="space-y-2.5">
        {!appliedCoupon?.valid && (
          <button type="button" aria-expanded={true} onClick={() => setIsCouponExpanded(false)}
            className="text-xs font-semibold text-brand-blue hover:text-brand-blue/80 transition-colors cursor-pointer outline-none">
            কুপন কোড আছে? Have a coupon code?
          </button>
        )}
        {appliedCoupon?.valid ? (
          <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-md px-3.5 py-2">
            <div>
              <span className="text-xs font-bold text-green-700">{appliedCoupon.coupon.code}</span>
              <span className="text-[10px] text-green-600 ml-2">
                ({appliedCoupon.coupon.type === 'percentage' ? `${appliedCoupon.coupon.value}% off` : `${s}${appliedCoupon.coupon.value} off`})
              </span>
            </div>
            <button onClick={handleRemoveCoupon} className="text-red-500 hover:text-red-700 text-xs font-bold cursor-pointer">Remove</button>
          </div>
        ) : (
          <div className="flex gap-2">
            <input
              type="text"
              autoFocus
              value={couponInput}
              onChange={e => setCouponInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleApplyCoupon(); } }}
              placeholder="Discount code or gift voucher"
              className="flex-1 border border-gray-250 rounded-md px-3.5 py-2.5 text-xs outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 bg-white transition-all"
            />
            <button
              onClick={handleApplyCoupon}
              disabled={couponLoading}
              className="bg-brand-blue text-white px-5 py-2.5 rounded-md text-xs font-bold uppercase transition-all hover:bg-brand-blue/90 disabled:opacity-50 cursor-pointer active:scale-[0.98] shadow-xs"
            >
              {couponLoading ? '...' : 'Apply'}
            </button>
          </div>
        )}
        {couponError && <p className="text-red-500 text-[11px] font-medium">{couponError}</p>}
      </div>
    );
  };

  const renderPricingBreakdown = () => {
    return (
      <div className="space-y-3.5 text-xs">
        <div className="flex justify-between items-center text-gray-500">
          <span>Subtotal</span>
          <span className="font-bold text-gray-800">{s}{coTotal.toLocaleString('en-US', {minimumFractionDigits: 2})}</span>
        </div>
        <div className="flex justify-between items-center text-gray-500">
          <span>Shipping</span>
          <span className="font-bold text-gray-800">
            {!deliveryConfigured ? (
              <span className="text-gray-400 italic font-normal">Not set yet — contact the store</span>
            ) : config.shippingMode === 'options' ? (
              selectedShippingOptionId ? (
                deliveryCharge === 0 ? 'Free' : `${s}${deliveryCharge.toLocaleString('en-US', {minimumFractionDigits: 2})}`
              ) : (
                <span className="text-gray-400 italic font-normal">Select shipping option</span>
              )
            ) : (
              district ? (
                deliveryCharge === 0 ? 'Free' : `${s}${deliveryCharge.toLocaleString('en-US', {minimumFractionDigits: 2})}`
              ) : (
                <span className="text-gray-400 italic font-normal">Calculated in next step</span>
              )
            )}
          </span>
        </div>
        {discountsSettled && effAutoDiscount > 0 && byDiscount.map((d) => (
          <div key={d.discountId} className="flex justify-between items-center text-green-600">
            <span>Automatic discount ({d.discountTitle})</span>
            <span className="font-bold text-green-700">-{s}{d.amount.toFixed(2)}</span>
          </div>
        ))}
        {discountsSettled && appliedCoupon?.valid && discountAmount > 0 && (
          <div className="flex justify-between items-center text-green-600">
            <span>Discount ({appliedCoupon.coupon.code})</span>
            <span className="font-bold text-green-700">-{s}{discountAmount.toFixed(2)}</span>
          </div>
        )}
        {!discountsSettled && (
          <div className="flex justify-between items-center text-gray-500">
            <span>{isEvaluating ? 'Updating discounts…' : 'Discounts couldn’t be refreshed — total shown without discounts.'}</span>
          </div>
        )}
        {paymentOptionType === 'PARTIAL_PAYMENT' && partialAmount && parseFloat(partialAmount) > 0 && (
          <div className="flex justify-between items-center text-gray-500">
            <span>Paid Online</span>
            <span className="font-bold text-green-600">-{s}{parseFloat(partialAmount).toLocaleString('en-US', {minimumFractionDigits: 2})}</span>
          </div>
        )}
        <div className="flex justify-between items-center pt-3.5 border-t border-gray-200 mt-2">
          <span className="text-sm font-bold text-gray-900">Total</span>
          <span className="text-base font-black text-gray-900 flex items-baseline gap-1">
            <span className="text-[10px] text-gray-500 font-normal">{config.currency.code}</span>
            {s}{totalWithDelivery.toLocaleString('en-US', {minimumFractionDigits: 2})}
          </span>
        </div>
      </div>
    );
  };

  const renderPaymentSection = () => {
    return (
      <div className="space-y-4">
        <h2 className="text-base font-bold text-gray-800">Payment</h2>
        
        <div className="space-y-3">
          {hasCodGateway && (
            <label
              className={`flex items-center justify-between p-4 rounded-lg cursor-pointer transition-all border ${
                paymentOptionType === 'CASH_ON_DELIVERY'
                  ? 'border-brand-blue bg-brand-blue/[0.015] shadow-xs'
                  : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50/50'
              }`}
            >
              <div className="flex items-center gap-3">
                <input
                  type="radio"
                  name="paymentOption"
                  value="CASH_ON_DELIVERY"
                  checked={paymentOptionType === 'CASH_ON_DELIVERY'}
                  onChange={() => setPaymentOptionType('CASH_ON_DELIVERY')}
                  className="accent-brand-blue h-4 w-4"
                />
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-gray-800">Cash on Delivery</span>
                  <span className="text-[10px] text-gray-400 mt-0.5 font-medium">Pay with cash upon delivery</span>
                </div>
              </div>
              <Banknote size={16} className={paymentOptionType === 'CASH_ON_DELIVERY' ? 'text-brand-blue' : 'text-gray-400'} />
            </label>
          )}

          {hasFullPayment && (
            <label
              className={`flex items-center justify-between p-4 rounded-lg cursor-pointer transition-all border ${
                paymentOptionType === 'FULL_PAYMENT'
                  ? 'border-brand-blue bg-brand-blue/[0.015] shadow-xs'
                  : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50/50'
              }`}
            >
              <div className="flex items-center gap-3">
                <input
                  type="radio"
                  name="paymentOption"
                  value="FULL_PAYMENT"
                  checked={paymentOptionType === 'FULL_PAYMENT'}
                  onChange={() => setPaymentOptionType('FULL_PAYMENT')}
                  className="accent-brand-blue h-4 w-4"
                />
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-gray-800">Pay Online (Full)</span>
                  <span className="text-[10px] text-gray-400 mt-0.5 font-medium">Pay the full amount online</span>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <GatewayChips gateways={gateways} />
                <CreditCard size={16} className={paymentOptionType === 'FULL_PAYMENT' ? 'text-brand-blue ml-1' : 'text-gray-400 ml-1'} />
              </div>
            </label>
          )}

          {hasPartialPayment && (
            <label
              className={`flex items-center justify-between p-4 rounded-lg cursor-pointer transition-all border ${
                paymentOptionType === 'PARTIAL_PAYMENT'
                  ? 'border-brand-blue bg-brand-blue/[0.015] shadow-xs'
                  : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50/50'
              }`}
            >
              <div className="flex items-center gap-3">
                <input
                  type="radio"
                  name="paymentOption"
                  value="PARTIAL_PAYMENT"
                  checked={paymentOptionType === 'PARTIAL_PAYMENT'}
                  onChange={() => setPaymentOptionType('PARTIAL_PAYMENT')}
                  className="accent-brand-blue h-4 w-4"
                />
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-gray-800">Pay Partial Online</span>
                  <span className="text-[10px] text-gray-400 mt-0.5 font-medium">Pay a deposit online, rest on delivery</span>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <GatewayChips gateways={gateways} />
                <CreditCard size={16} className={paymentOptionType === 'PARTIAL_PAYMENT' ? 'text-brand-blue ml-1' : 'text-gray-400 ml-1'} />
              </div>
            </label>
          )}
        </div>

        {paymentOptionType === 'PARTIAL_PAYMENT' && (
          <div className="bg-[#fafafa] border border-gray-200 rounded-lg p-4 space-y-2 mt-2">
            <label className="text-xs text-gray-500 font-bold uppercase tracking-wide block">Partial Payment Amount ({s})</label>
            <input
              id="checkout-partialAmount"
              type="number"
              min={1}
              value={partialAmount}
              onChange={e => setPartialAmount(e.target.value)}
              placeholder="Enter amount to pay now"
              max={totalWithDelivery}
              className="w-full border border-gray-200 rounded-md px-3.5 py-2 text-xs outline-none focus:border-brand-blue bg-white font-semibold"
            />
            {fieldErrors.partialAmount && <p className="text-[11px] font-semibold text-red-600">{fieldErrors.partialAmount}</p>}
            <p className="text-[11px] text-gray-500">
              Remaining <span className="font-bold text-gray-900">{s}{Math.max(0, totalWithDelivery - (parseFloat(partialAmount) || 0)).toLocaleString('en-US', {minimumFractionDigits: 2})}</span> will be collected on delivery
            </p>
          </div>
        )}
      </div>
    );
  };

  if (!mounted) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <Loader2 className="w-8 h-8 text-brand-blue animate-spin" />
      </div>
    );
  }

  if (isRedirectingToThankYou) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center space-y-4">
          <Loader2 className="w-8 h-8 text-brand-blue animate-spin mx-auto" />
          <p className="text-xs text-gray-500 font-medium">Payment successful — taking you to your order…</p>
        </div>
      </div>
    );
  }

  if (coItems.length === 0) {
    return (
      <div className="min-h-screen bg-gray-50 flex flex-col items-center justify-center p-4">
        <div className="bg-white p-8 rounded-xl border border-gray-150 max-w-md w-full text-center space-y-6 shadow-2xs">
          <div className="w-16 h-16 bg-brand-blue/10 rounded-full flex items-center justify-center mx-auto text-brand-blue">
            <Package2 size={32} />
          </div>
          <h1 className="text-xl font-bold text-gray-800">Your cart is empty</h1>
          <p className="text-xs text-gray-500 font-medium">
            You don't have any items in your shopping cart. Please add some products to checkout.
          </p>
          <Link
            href="/"
            className="block w-full bg-brand-blue hover:bg-brand-blue/95 text-white font-bold py-3.5 px-6 rounded-md text-xs uppercase tracking-wider transition-all duration-200 active:scale-[0.99] text-center shadow-md shadow-brand-blue/10"
          >
            Go Shopping
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white font-sans text-gray-700 antialiased" data-checkout-variant={checkoutStyle.variant}>
      {(loadErrors.gateways || loadErrors.districts || loadErrors.thanas) && (
        <div role="alert" className="bg-amber-50 border-b border-amber-200 px-4 py-3 text-center text-sm text-amber-800">
          {loadErrors.gateways
            ? 'Payment options couldn\'t be loaded. '
            : 'Delivery areas couldn\'t be loaded. '}
          <button
            type="button"
            onClick={() => setLoadRetryNonce(n => n + 1)}
            className="font-bold underline"
          >
            Try again
          </button>
        </div>
      )}
      {/* Mobile Header (Logo & Back link) */}
      <div className="bg-white border-b border-gray-100 py-3 lg:hidden">
        <div className="max-w-screen-xl mx-auto px-4 flex justify-between items-center">
          <Link href="/" className="hover:text-brand-blue transition-colors flex items-center">
            {config.branding?.storeLogo ? (
              <img src={resolveDerivativeUrl(config._mediaMeta, config.branding.storeLogo, 'small')} alt={config.store?.name || 'EcoMate'} className="h-6 w-auto object-contain" />
            ) : (
              <span className="text-base font-black tracking-tight text-gray-800">
                {config.store?.name || 'EcoMate'}
              </span>
            )}
          </Link>
          <Link href="/cart" className="text-xs font-semibold text-brand-blue hover:underline flex items-center gap-1">
            <ArrowLeft size={12} /> Back
          </Link>
        </div>
      </div>

      {/* Mobile Sticky Summary Header */}
      <div className="bg-white/80 backdrop-blur-md border-b border-gray-200/80 py-3 sticky top-0 z-30 lg:hidden shadow-xs">
        <div className="max-w-screen-xl mx-auto px-4 flex justify-between items-center">
          <button
            onClick={() => setIsMobileSummaryOpen(!isMobileSummaryOpen)}
            className="flex items-center gap-2 text-xs font-bold text-gray-800 outline-none cursor-pointer"
          >
            <Package2 size={16} className="text-gray-600" />
            <span className="text-brand-blue">{isMobileSummaryOpen ? 'Hide order summary' : 'Show order summary'}</span>
            <ChevronDown size={12} className={`text-brand-blue transform transition-transform duration-200 ${isMobileSummaryOpen ? 'rotate-180' : ''}`} />
          </button>
          <div className="text-sm font-black text-gray-800">
            {s}{totalWithDelivery.toLocaleString('en-US', {minimumFractionDigits: 2})}
          </div>
        </div>
      </div>

      {/* Mobile Summary Expandable Panel */}
      <AnimatePresence>
        {isMobileSummaryOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.25 }}
            className="overflow-hidden bg-[#fafafa] border-b border-gray-200 lg:hidden"
          >
            <div className="px-4 py-5 space-y-4">
              {/* Product List */}
              {renderCartItems()}
              
              {/* Coupon Section */}
              <div className="border-t border-gray-200 pt-4">
                {renderCouponSection()}
              </div>

              {/* Pricing Breakdown */}
              <div className="border-t border-gray-200 pt-4">
                {renderPricingBreakdown()}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Container */}
      <div className={singleColumn ? "max-w-3xl mx-auto" : "max-w-screen-xl mx-auto"}>
        <div className={singleColumn ? "grid grid-cols-1 min-h-screen" : "grid grid-cols-1 lg:grid-cols-12 min-h-screen"}>
          
          {/* Left Column - Forms (Contact, Shipping, Payment) */}
          <div className={singleColumn
            ? "min-w-0 px-4 pt-6 pb-28 md:py-10 space-y-8 bg-white"
            : `min-w-0 lg:col-span-7 px-4 pt-6 pb-28 md:py-10 lg:pr-12 xl:pr-16 space-y-8 bg-white${summaryFirst ? ' lg:order-2 lg:pr-4 lg:pl-12 xl:pl-16' : ''}`}>
            
            {/* Header / Shop Title */}
            <div className="hidden lg:flex justify-between items-baseline border-b border-gray-100 pb-4 mb-2">
              <Link href="/" className="hover:text-brand-blue transition-colors flex items-center">
                {config.branding?.storeLogo ? (
                  <img src={resolveDerivativeUrl(config._mediaMeta, config.branding.storeLogo, 'small')} alt={config.store?.name || 'EcoMate'} className="h-8 w-auto object-contain" />
                ) : (
                  <span className="text-xl font-black tracking-tight text-gray-800">
                    {config.store?.name || 'EcoMate'}
                  </span>
                )}
              </Link>
              <Link href="/cart" className="text-xs font-semibold text-brand-blue hover:underline flex items-center gap-1">
                <ArrowLeft size={12} /> Back to Cart
              </Link>
            </div>

            {/* Contact Information */}
            <div className="space-y-4">
              <div className="flex justify-between items-center">
                <h2 className="text-base font-bold text-gray-800">Contact</h2>
                {!user && (
                  <span className="text-xs text-gray-500 font-medium">
                    Already have an account?{" "}
                    <Link href="/account?redirect=/checkout" className="text-brand-blue font-bold hover:underline cursor-pointer">
                      Log in
                    </Link>
                  </span>
                )}
              </div>

              {!user && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Name Input (Second on Mobile, First on Desktop) */}
                  <div className="order-2 md:order-1">
                    <input
                      id="checkout-guestName"
                      type="text"
                      value={guestName}
                      onChange={e => { setGuestName(e.target.value); clearFieldError('guestName'); }}
                      placeholder="আপনার পূর্ণ নাম লিখুন *"
                      className={`w-full h-11 border rounded-md px-3.5 text-xs outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 transition-all bg-white ${fieldErrors.guestName ? 'border-red-400' : 'border-gray-250'}`}
                    />
                    {fieldErrors.guestName && <p className="text-red-500 text-[10px] mt-1 font-semibold">{fieldErrors.guestName}</p>}
                  </div>
                  
                  {/* Phone Input (First on Mobile, Second on Desktop) */}
                  <div className="order-1 md:order-2">
                    <div className={`flex items-stretch h-11 rounded-md bg-white border transition-all focus-within:border-brand-blue focus-within:ring-2 focus-within:ring-brand-blue/10 ${showPhoneError || fieldErrors.guestPhone ? 'border-red-400' : 'border-gray-250'}`}>
                      <div className="px-3.5 bg-[#f8f9fa] text-gray-500 font-semibold text-xs border-r border-gray-200 flex items-center shrink-0 rounded-l-md">+880</div>
                      <input
                        id="checkout-guestPhone"
                        type="tel"
                        value={guestPhone}
                        onChange={e => { setGuestPhone(e.target.value); clearFieldError('guestPhone'); }}
                        onBlur={handlePhoneBlur}
                        placeholder="মোবাইল নম্বর দিন *"
                        className="w-full px-3.5 py-2 text-xs outline-none bg-transparent text-gray-800 font-medium placeholder-gray-400"
                      />
                    </div>
                    {fieldErrors.guestPhone && <p className="text-red-500 text-[10px] mt-1 font-semibold">{fieldErrors.guestPhone}</p>}
                    {showPhoneError && <p className="text-red-500 text-[10px] mt-1 font-semibold">Please enter a valid Bangladeshi phone number</p>}
                  </div>

                  {/* Email Input — shown only for guests when email collection is enabled */}
                  {checkoutCfg?.emailEnabled !== false && (
                    <div className="md:col-span-2 order-3">
                      <input
                        id="checkout-guestEmail"
                        type="email"
                        autoComplete="email"
                        inputMode="email"
                        value={guestEmail}
                        onChange={e => { setGuestEmail(e.target.value); clearFieldError('guestEmail'); }}
                        placeholder={checkoutCfg?.emailRequired ? 'ইমেইল ঠিকানা লিখুন *' : 'ইমেইল ঠিকানা লিখুন (ঐচ্ছিক)'}
                        className={`w-full h-11 border rounded-md px-3.5 text-xs outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 transition-all bg-white ${fieldErrors.guestEmail ? 'border-red-400' : 'border-gray-250'}`}
                      />
                      {fieldErrors.guestEmail && <p className="text-red-500 text-[10px] mt-1 font-semibold">{fieldErrors.guestEmail}</p>}
                    </div>
                  )}
                </div>
              )}

              {user && (
                <div className="bg-[#f9fafb] rounded-lg p-3 border border-gray-100 flex items-center justify-between">
                  <div className="text-xs">
                    <p className="font-bold text-gray-900">{[user.firstName, user.lastName].filter(Boolean).join(' ') || 'Logged in user'}</p>
                    <p className="text-gray-400 font-medium mt-0.5">{user.phoneNumber || user.email}</p>
                  </div>
                  <span className="text-[10px] bg-green-50 text-green-600 font-bold border border-green-200 rounded px-1.5 py-0.5">Verified</span>
                </div>
              )}
            </div>

            {/* Shipping Address */}
            <div className="space-y-4">
              <h2 className="text-base font-bold text-gray-800">Delivery address</h2>
              
              <div className="grid grid-cols-2 gap-3 md:gap-4">
                {checkoutCfg?.districtEnabled !== false && (
                  <div className="min-w-0 space-y-1">
                    <SearchableSelect
                      id="checkout-district"
                      placeholder={checkoutCfg?.districtRequired ? 'জেলা সিলেক্ট করুন *' : 'জেলা সিলেক্ট করুন (ঐচ্ছিক)'}
                      options={districts}
                      value={district}
                      onChange={(val) => { setDistrict(val); setThana(''); clearFieldError('district'); }}
                      error={!!fieldErrors.district}
                    />
                    {fieldErrors.district && <p className="text-red-500 text-[10px] mt-0.5 font-semibold">{fieldErrors.district}</p>}
                  </div>
                )}

                {checkoutCfg?.thanaEnabled !== false && district && (
                  <div className="min-w-0 space-y-1">
                    <SearchableSelect
                      id="checkout-thana"
                      placeholder={checkoutCfg?.thanaRequired ? 'থানা/উপজেলা সিলেক্ট করুন *' : 'থানা/উপজেলা সিলেক্ট করুন (ঐচ্ছিক)'}
                      options={thanas}
                      value={thana}
                      onChange={(val) => { setThana(val); clearFieldError('thana'); }}
                      error={!!fieldErrors.thana}
                    />
                    {fieldErrors.thana && <p className="text-red-500 text-[10px] mt-0.5 font-semibold">{fieldErrors.thana}</p>}
                  </div>
                )}

                <div className="min-w-0 col-span-2">
                  <AutoGrowTextarea
                    id="checkout-addressLine"
                    value={addressLine}
                    onChange={e => { setAddressLine(e.target.value); clearFieldError('addressLine'); }}
                    placeholder="আপনার সম্পূর্ণ ঠিকানা লিখুন (যেমন: গ্রাম, ইউনিয়ন/ওয়ার্ড, সড়ক নং, বাসা/রুম নং) *"
                    rows={2}
                    className={`w-full border rounded-md px-3.5 py-2.5 text-xs outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 resize-y bg-white transition-all ${fieldErrors.addressLine ? 'border-red-400' : 'border-gray-250'}`}
                  />
                  {fieldErrors.addressLine && <p className="text-red-500 text-[10px] mt-0.5 font-semibold">{fieldErrors.addressLine}</p>}
                </div>
              </div>

              {config.shippingMode === 'options' && config.shippingOptions?.length > 0 && (
                <div className="space-y-2 pt-2">
                  <label className="text-xs font-bold text-gray-600 uppercase tracking-wide">Shipping Method</label>
                  <div className="border border-gray-200 rounded-lg overflow-hidden bg-white">
                    {config.shippingOptions.map(opt => (
                      <label key={opt.id} className={`flex items-center justify-between p-3.5 border-b border-gray-200 last:border-0 cursor-pointer transition-colors ${selectedShippingOptionId === opt.id ? 'bg-brand-blue/5' : 'hover:bg-gray-50'}`}>
                        <div className="flex items-center gap-3">
                          <input
                            type="radio"
                            name="shippingOption"
                            value={opt.id}
                            checked={selectedShippingOptionId === opt.id}
                            onChange={() => { setSelectedShippingOptionId(opt.id); clearFieldError('shippingOption'); }}
                            className="accent-brand-blue"
                          />
                          <span className="text-xs font-medium text-gray-800">{opt.name}</span>
                        </div>
                        <span className="text-xs font-bold text-gray-800">{s}{opt.amount}</span>
                      </label>
                    ))}
                  </div>
                  {fieldErrors.shippingOption && <p className="text-red-500 text-[10px] mt-1">{fieldErrors.shippingOption}</p>}
                </div>
              )}

              {config.shippingMode !== 'options' && deliveryCharge > 0 && !noDeliveryError && (
                <p className="text-[10px] text-gray-400">
                  Delivery cost{district ? ` for ${district}` : ''}: <span className="font-bold text-gray-600">{s}{deliveryCharge}</span>
                  {coTotal >= config.delivery.freeDeliveryMin ? (
                    <span className="text-green-600 ml-2 font-bold">(Free)</span>
                  ) : config.delivery.freeDeliveryMin > 0 && (
                    <span className="text-gray-400 ml-1">(Free above {s}{config.delivery.freeDeliveryMin})</span>
                  )}
                </p>
              )}

              {!deliveryConfigured && (
                <div
                  id="checkout-shippingOption"
                  tabIndex={-1}
                  role="alert"
                  className="flex items-center gap-2 text-red-600 bg-red-50 border border-red-200 rounded-md px-3.5 py-2.5 text-xs font-medium outline-none"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Delivery charge is not set for this store yet. Please contact the store.</span>
                </div>
              )}

              {noDeliveryError && (
                <div className="flex items-center gap-2 text-red-600 bg-red-50 border border-red-200 rounded-md px-3.5 py-2.5 text-xs font-medium">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{noDeliveryError}</span>
                </div>
              )}
            </div>

            {/* Payment Options */}
            {renderPaymentSection()}

            {/* Notes */}
            <div className="space-y-2">
              {!isNotesExpanded ? (
                <button
                  type="button"
                  onClick={() => setIsNotesExpanded(true)}
                  className="text-xs font-semibold text-brand-blue hover:text-brand-blue/80 transition-colors flex items-center gap-1 cursor-pointer outline-none"
                >
                  <Plus size={14} /> ডেলিভারি নির্দেশনা বা অর্ডার নোট যোগ করুন (ঐচ্ছিক)
                </button>
              ) : (
                <div className="space-y-3">
                  <div className="flex justify-between items-center">
                    <h2 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Order notes</h2>
                    <button
                      type="button"
                      onClick={() => setIsNotesExpanded(false)}
                      className="text-xs font-medium text-red-500 hover:text-red-600 flex items-center gap-0.5 cursor-pointer outline-none"
                    >
                      Collapse
                    </button>
                  </div>
                  <textarea
                    value={customerNotes}
                    onChange={e => setCustomerNotes(e.target.value)}
                    placeholder="অর্ডার সম্পর্কে কোনো বিশেষ ডেলিভারি নির্দেশনা বা নোট থাকলে লিখুন (ঐচ্ছিক)..."
                    rows={2}
                    className="w-full border border-gray-250 rounded-md px-3.5 py-2.5 text-xs outline-none focus:border-brand-blue focus:ring-2 focus:ring-brand-blue/10 resize-none bg-white transition-all"
                    maxLength={90}
                  />
                  <div className="text-[10px] text-gray-500 text-right">{customerNotes.length} / 90 characters</div>
                </div>
              )}
            </div>

            {/* Checkout Action Button */}
            <div className="space-y-4 pt-2 border-t border-gray-100">
              <div className="flex items-start gap-2.5">
                <div className="w-4 h-4 rounded-full bg-brand-blue/10 flex items-center justify-center shrink-0 mt-0.5">
                  <ShieldCheck size={10} className="text-brand-blue" />
                </div>
                <p className="text-[10px] text-gray-400 leading-normal">
                  By placing order, you agree to {config.store?.name || 'EcoMate'}'s{" "}
                  <Link href="/terms-conditions" className="text-brand-blue hover:underline font-bold">Terms & Conditions</Link>,{" "}
                  <Link href="/privacy-policy" className="text-brand-blue hover:underline font-bold">Privacy Policy</Link>, and{" "}
                  <Link href="/refund-policy" className="text-brand-blue hover:underline font-bold">Return Policy</Link>.
                </p>
              </div>

              {paymentOptionType === 'CASH_ON_DELIVERY' && (
                <button
                  onClick={handlePlaceOrder}
                  disabled={submitting}
                  className="hidden lg:block w-full text-white font-bold h-12 rounded-md text-sm uppercase tracking-wider transition-all duration-250 active:scale-[0.99] cursor-pointer shadow-md outline-none bg-brand-blue hover:bg-brand-blue/95 hover:shadow-lg hover:shadow-brand-blue/15 shadow-brand-blue/10 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submitting ? 'Placing Order...' : 'Complete Order'}
                </button>
              )}
              
              {(paymentOptionType === 'FULL_PAYMENT' || paymentOptionType === 'PARTIAL_PAYMENT') && (
                <button
                  onClick={handlePayNow}
                  disabled={submitting}
                  className="hidden lg:block w-full text-white font-bold h-12 rounded-md text-sm uppercase tracking-wider transition-all duration-250 active:scale-[0.99] cursor-pointer shadow-md outline-none bg-amber-500 hover:bg-amber-600 hover:shadow-lg hover:shadow-amber-500/15 shadow-amber-500/10 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {submitting ? 'Processing...' : `Pay ${s}${(paymentOptionType === 'PARTIAL_PAYMENT' && partialAmount ? parseFloat(partialAmount) : totalWithDelivery).toLocaleString('en-US', {minimumFractionDigits: 2})}`}
                </button>
              )}
            </div>

          </div>

          {/* Right Column - Desktop Order Summary (Items list, Coupon, Totals) */}
          <div role="region" aria-label="Order summary" className={singleColumn
            ? "min-w-0 block bg-[#fafafa] border-t border-gray-200 px-4 pt-8 pb-32 lg:px-8 lg:pb-8"
            : `min-w-0 hidden lg:col-span-5 lg:block bg-[#fafafa] px-8 py-10${summaryFirst ? ' lg:order-1 border-r border-gray-200' : ' border-l border-gray-200'}`}>
            <div className={singleColumn ? "space-y-6" : "sticky top-6 space-y-6 max-w-[450px]"}>
              
              {/* Product List */}
              <div className="border-b border-gray-200/80 pb-6">
                {renderCartItems()}
              </div>

              {/* Coupon Section */}
              <div className="border-b border-gray-200/80 pb-6">
                {renderCouponSection()}
              </div>

              {/* Cost Summary */}
              <div className="pt-2">
                {renderPricingBreakdown()}
              </div>

            </div>
          </div>

        </div>
      </div>

      {/* Mobile Sticky Bottom CTA Bar */}
      <div className="fixed bottom-0 left-0 right-0 z-40 bg-white/90 backdrop-blur-md border-t border-gray-200/80 px-4 py-3 flex items-center justify-between lg:hidden shadow-[0_-4px_12px_rgba(0,0,0,0.05)]">
        <div className="flex flex-col">
          <span className="text-[10px] text-gray-400 font-bold uppercase tracking-wider">Total</span>
          <span className="text-sm font-black text-gray-800">
            {s}{totalWithDelivery.toLocaleString('en-US', {minimumFractionDigits: 2})}
          </span>
        </div>
        
        <div className="w-3/5">
          {paymentOptionType === 'CASH_ON_DELIVERY' && (
            <button
              onClick={handlePlaceOrder}
              disabled={submitting}
              className="w-full text-white font-bold h-10.5 rounded-md text-[11px] uppercase tracking-wider transition-all duration-200 active:scale-[0.99] cursor-pointer shadow-md outline-none bg-brand-blue hover:bg-brand-blue/95 shadow-brand-blue/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? 'Placing...' : 'Complete Order'}
            </button>
          )}
          
          {(paymentOptionType === 'FULL_PAYMENT' || paymentOptionType === 'PARTIAL_PAYMENT') && (
            <button
              onClick={handlePayNow}
              disabled={submitting}
              className="w-full text-white font-bold h-10.5 rounded-md text-[11px] uppercase tracking-wider transition-all duration-200 active:scale-[0.99] cursor-pointer shadow-md outline-none bg-amber-500 hover:bg-amber-600 shadow-amber-500/10 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? 'Processing...' : `Pay ${s}${(paymentOptionType === 'PARTIAL_PAYMENT' && partialAmount ? parseFloat(partialAmount) : totalWithDelivery).toLocaleString('en-US', {minimumFractionDigits: 2})}`}
            </button>
          )}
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
            // PGW: clear cart/storage, do NOT navigate to thank-you —
            // PaymentPopup sets window.location to the gateway next.
            setIsRedirectingToThankYou(true);
            coClear();
            try {
              ['checkout_guestName','checkout_guestPhone','checkout_guestEmail','checkout_district','checkout_thana',
               'checkout_address','checkout_notes','checkout_paymentOptionType'].forEach(k => { localStorage.removeItem(k); sessionStorage.removeItem(k); });
            } catch (err) { console.error('Failed to clear checkout storage:', err); }
          }}
          onClose={() => {
            paymentSuccessCallback.current = null;
            setPaymentPopup(null);
            router.push(`/checkout/thank-you?orderId=${paymentPopup.orderId}&t=${paymentPopup.viewToken}&pending=true${isBuyNow ? '&mode=buynow' : ''}`);
          }}
        />
      )}

      <BlockedPhoneDialog
        open={blockedPhoneOpen}
        onClose={() => setBlockedPhoneOpen(false)}
        message={config.order?.blockedPhoneMessage || 'This phone number has been blocked. Please contact support.'}
        callNumber={config.order?.callNumber || config.store?.phone}
        whatsapp={config.order?.whatsapp}
      />
    </div>
  );
}
