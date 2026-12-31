"use client";

/* eslint-disable @typescript-eslint/no-explicit-any */

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldCheck, ChevronRight, Package, Home, Truck, ShoppingBag, AlertTriangle, Clock, XCircle, Ban, Loader2, CheckCircle, ExternalLink, CreditCard, ArrowLeft, Phone, Mail, MessageCircle } from 'lucide-react';
import { useCart } from '@/context/CartContext';
import { useStorefrontConfig } from '@/context/StorefrontConfigContext';
import { trackEvent } from '@/lib/tracking';
import { syncContext } from '@/lib/tracking-client';
import { buildPurchaseSharedData, buildPurchaseUserData } from '@/lib/purchase-payload';
import { ResumePaymentButton } from '@/components/ThankYou/ResumePaymentButton';
import { PaymentProofUpload } from '@/components/ThankYou/PaymentProofUpload';
import { submitPayment } from '@/lib/api/payments';
import { getDiscountLines } from '@/lib/order-discount-lines';
import { getGateways } from '@/lib/api/delivery-areas';
import { PaymentLogo } from '@/components/PaymentLogo';
import { BankAccountInstructions } from '@/components/BankAccountInstructions';
import { motion } from 'motion/react';

export type PaymentStatus = 'paid' | 'pending' | 'partial' | 'failed' | 'cancelled';

export interface ThankYouContentProps {
  order: any;
  orderId: string | null;
  token: string | null;
  paymentStatus: PaymentStatus;
  errorMessage?: string;
  /** True when the completed order came from a Buy Now single-item checkout. */
  wasBuyNow?: boolean;
}

const nn = (v: number | string | undefined | null) => {
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  return isNaN(n) ? 0 : n;
};

const fmt = (v: number | string | undefined | null) => nn(v).toFixed(2);

export default function ThankYouContent({
  order,
  orderId,
  token,
  paymentStatus,
  errorMessage,
  wasBuyNow,
}: ThankYouContentProps) {
  const router = useRouter();
  const { clearCart, clearBuyNow } = useCart();
  const { config } = useStorefrontConfig();
  const [gateways, setGateways] = useState<any[]>([]);
  const [loadingGateways, setLoadingGateways] = useState(true);
  const [selectedGw, setSelectedGw] = useState<any | null>(null);
  const [senderPhone, setSenderPhone] = useState('');
  const [trxId, setTrxId] = useState('');
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [submittedPayment, setSubmittedPayment] = useState(false);

  useEffect(() => {
    getGateways().then(list => {
      setGateways(list.filter(g => g.enabled && g.code !== 'cash'));
    }).catch((err) => { console.error('Request failed:', err); }).finally(() => setLoadingGateways(false));
  }, []);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    if (!order) return;
    // Buy Now orders never touched the shared cart — clearing it here would
    // wipe items the shopper deliberately kept. Clear only the consumed
    // Buy Now intent; cart checkouts clear the cart as before.
    if (wasBuyNow) clearBuyNow();
    else clearCart();

    if (typeof window === 'undefined') return;
    const sessionKey = `tracked_order_${order.id}`;
    if (sessionStorage.getItem(sessionKey)) return;

    // Failed/cancelled orders never fire Purchase (pending COD does).
    if (paymentStatus === 'failed' || paymentStatus === 'cancelled') return;

    // Mark synchronously so a StrictMode double-effect (or refresh race) can
    // never fire a second browser delivery for this order. Server dedup on the
    // canonical eventId (purchase_{order UUID}) is the second guard.
    sessionStorage.setItem(sessionKey, 'true');

    // Sync the tracking context (ctxId + ids + url + referrer) FIRST and only
    // then mirror the Purchase, so fbp/fbc are committed on the backend BEFORE
    // the Purchase snapshot is captured. The browser never creates a second
    // canonical event: it reuses the canonical eventId purchase_{order.id}.
    void syncContext()
      .catch(() => undefined)
      .then(() => {
        // Always call the shared funnel: per-provider mode gates live
        // inside trackEvent, so GA4 Purchase still fires when both
        // Meta and TikTok are in validated mode.
        const sharedData = buildPurchaseSharedData(order, config.currency.code);
        const sharedUserData = buildPurchaseUserData(order);
        trackEvent('Purchase', sharedData, sharedUserData, `purchase_${order.id}`);
      });
  }, [order, clearCart, clearBuyNow, wasBuyNow, paymentStatus, config.currency.code, config.meta?.purchaseMode, config.tiktok?.purchaseMode]);

  if (!orderId || (!order && !errorMessage)) {
    return (
      <div className="bg-[#f2f4f8] min-h-screen flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="bg-white rounded-2xl shadow-sm p-8 text-center max-w-md w-full"
        >
          <div className="w-16 h-16 bg-amber-100 text-amber-500 rounded-full flex items-center justify-center mx-auto mb-4">
            <Package size={32} />
          </div>
          <h2 className="text-xl font-bold text-gray-800 mb-2">No order found</h2>
          <p className="text-gray-500 mb-6">We could not find an order to confirm.</p>
          <button
            onClick={() => router.push('/')}
            className="w-full bg-brand-blue text-white px-6 py-3 rounded-lg font-bold text-[14px] uppercase tracking-wider hover:bg-brand-blue/90 transition-colors"
          >
            Go Home
          </button>
        </motion.div>
      </div>
    );
  }

  if (!order) {
    return (
      <div className="bg-[#f2f4f8] min-h-screen flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="bg-white rounded-2xl shadow-sm p-8 text-center max-w-md w-full"
        >
          <div className="w-16 h-16 bg-red-100 text-red-500 rounded-full flex items-center justify-center mx-auto mb-4">
            <XCircle size={32} />
          </div>
          <h2 className="text-xl font-bold text-gray-800 mb-2">Order not found</h2>
          <p className="text-gray-500 mb-6">
            {errorMessage || 'The link may be invalid or expired. Please contact support if you need help.'}
          </p>
          <button
            onClick={() => router.push('/')}
            className="w-full bg-brand-blue text-white px-6 py-3 rounded-lg font-bold text-[14px] uppercase tracking-wider hover:bg-brand-blue/90 transition-colors"
          >
            Go Home
          </button>
        </motion.div>
      </div>
    );
  }

  const shippingAddress = order.shippingAddress || {};
  const hasDeliveryArea = shippingAddress?.district || shippingAddress?.thana;
  const statusName = String(order.status?.name || '');
  const paymentOptionType = String(order.paymentOptionType || '');
  const isPendingStatus = statusName.toLowerCase() === 'pending';
  const verifiedPayments = (order.payments || []).filter((p: any) => p.status === 'PAID');
  const totalPaid = verifiedPayments.reduce((s: number, p: any) => s + nn(p.amount), 0);
  const orderTotal = nn(order.total);
  const remaining = Math.max(0, orderTotal - totalPaid);
  // Discount lines from the stored order: order.discount is the coupon
  // PERCENT when discountType is 'percentage', never render it as money
  // (it showed "−৳10.00" for a 10% coupon worth ৳4.50). See lib/order-discount-lines.
  const discountLines = getDiscountLines(order);
  const isCod = paymentOptionType === 'CASH_ON_DELIVERY';
  const hasBkasPgw = (order.payments || []).some((p: any) => p.gatewayCode === 'bkash_pgw');
  const isBkas = hasBkasPgw || (order.payments || []).some((p: any) => p.gatewayCode === 'bkash');
  const isManual = (order.payments || []).some((p: any) =>
    p.gatewayCode && p.gatewayCode !== 'cash' && p.gatewayCode !== 'bkash_pgw'
  );
  const isBank = selectedGw?.code === 'bank';

  const supportCall = config.order?.callNumber || config.store?.phone || '';
  const supportWhatsapp = config.order?.whatsapp || config.social?.whatsapp || '';
  const supportEmail = config.store?.email || '';

  const handleSubmitPayment = async () => {
    if (!trxId.trim()) return;
    setSubmittingPayment(true);
    try {
      await submitPayment(order.id, {
        gatewayCode: selectedGw.code,
        amount: orderTotal,
        transactionId: trxId.trim(),
        notes: senderPhone ? `Sent from: ${senderPhone}` : undefined,
        ...(token ? { token } : {}),
      });
      setSubmittedPayment(true);
    } catch {
      // Error handled silently — button re-enables for retry
    } finally {
      setSubmittingPayment(false);
    }
  };

  const headerBg = paymentStatus === 'cancelled' ? 'bg-red-100' : 'bg-green-100';
  const headerIconColor =
    paymentStatus === 'cancelled' ? 'text-red-500' : 'text-green-500';
  const HeaderIcon = paymentStatus === 'cancelled' ? Ban : ShieldCheck;

  const thanksConfig = config.thankYou || {};
  const headerTitle =
    paymentStatus === 'paid'
      ? (thanksConfig.title || 'Order Placed Successfully!')
      : paymentStatus === 'partial'
        ? 'Partially Paid'
        : paymentStatus === 'failed'
          ? 'Payment Failed'
          : paymentStatus === 'cancelled'
            ? 'Order Cancelled'
            : (thanksConfig.title || 'Order Submitted');

  const headerMessage =
    paymentStatus === 'paid'
      ? (thanksConfig.description || 'Your order has been received. Our team will contact you soon to confirm and process your delivery.')
      : paymentStatus === 'partial'
        ? `You have paid ${config.currency.symbol}${fmt(totalPaid)} so far. Please pay the remaining ${config.currency.symbol}${fmt(remaining)} to confirm your order.`
        : paymentStatus === 'failed'
          ? 'Your last payment attempt did not complete. Please try again to confirm your order.'
          : paymentStatus === 'cancelled'
            ? 'This order has been cancelled. You can place a new order anytime.'
            : (thanksConfig.description || 'Your order has been received. Please wait — our team will contact you shortly to confirm and process your delivery.');

  const headerBadgeText =
    paymentStatus === 'paid'
      ? 'Processing'
      : paymentStatus === 'cancelled'
        ? 'Cancelled'
        : paymentStatus === 'partial'
          ? 'Partial'
          : paymentStatus === 'failed'
            ? 'Failed'
            : 'Payment Pending';

  const headerBadgeColor =
    paymentStatus === 'paid' || paymentStatus === 'partial'
      ? 'text-green-600'
      : paymentStatus === 'cancelled' || paymentStatus === 'failed'
        ? 'text-red-500'
        : 'text-green-600';

  return (
    <div className="bg-[#f2f4f8] min-h-screen pb-32 font-sans">
      <div className="bg-white border-b border-gray-100 py-4 md:py-6">
        <div className="max-w-screen-xl mx-auto px-4">
          <nav className="flex items-center justify-center gap-2 text-[11px] md:text-[13px] text-gray-400 font-medium">
            <button onClick={() => router.push('/')} className="hover:text-brand-blue flex items-center gap-1">
              <Home size={14} /> Home
            </button>
            <ChevronRight size={14} />
            <button onClick={() => router.push('/checkout')} className="hover:text-brand-blue">Checkout</button>
            <ChevronRight size={14} />
            <span className="text-gray-600">
              {paymentStatus === 'paid' ? 'Order Confirmed' : paymentStatus === 'cancelled' ? 'Order Cancelled' : 'Payment Pending'}
            </span>
          </nav>
        </div>
      </div>

      <div className="max-w-5xl mx-auto px-4 mt-6 grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="md:col-span-2 space-y-6">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
            className="bg-white rounded-2xl shadow-sm p-6 md:p-8 text-center"
          >
            <motion.div
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ type: 'spring', stiffness: 260, damping: 20, delay: 0.2 }}
              className={`w-20 h-20 ${headerBg} rounded-full flex items-center justify-center mx-auto mb-6`}
            >
              <HeaderIcon size={40} className={headerIconColor} />
            </motion.div>
            <h1 className="text-2xl md:text-3xl font-bold text-gray-800 mb-2">{headerTitle}</h1>
            {thanksConfig.subtitle && (
              <p className="text-sm font-medium text-brand-blue mb-3 -mt-1">{thanksConfig.subtitle}</p>
            )}
            <p className="text-gray-500 mb-6">{headerMessage}</p>

            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 text-sm text-gray-600 mb-6">
              <div className="bg-gray-50 px-4 py-2 rounded-full border border-gray-100 flex items-center gap-2">
                <span className="font-medium text-gray-400">Order ID:</span>
                <span className="font-bold text-gray-800">{order.displayId || order.id}</span>
              </div>
              <div className="bg-gray-50 px-4 py-2 rounded-full border border-gray-100 flex items-center gap-2">
                <span className="font-medium text-gray-400">Status:</span>
                <span className={`font-bold ${headerBadgeColor}`}>{headerBadgeText}</span>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <button
                onClick={() => router.push(order?.displayId ? `/orders?id=${order.displayId}` : '/orders')}
                className="bg-white border-2 border-brand-blue text-brand-blue px-6 py-2.5 rounded-lg font-bold text-[13px] uppercase tracking-wider hover:bg-brand-blue/5 transition-colors"
              >
                View Order
              </button>
              <button
                onClick={() => router.push('/')}
                className="bg-brand-blue text-white px-6 py-2.5 rounded-lg font-bold text-[13px] uppercase tracking-wider hover:bg-brand-blue/90 transition-colors"
              >
                Continue Shopping
              </button>
            </div>
          </motion.div>

          {(paymentStatus === 'pending' || paymentStatus === 'partial' || paymentStatus === 'failed') && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, delay: 0.15 }}
              className="bg-white rounded-2xl shadow-sm p-6 md:p-8"
            >
              <h2 className="text-lg font-bold text-gray-800 mb-4">
                {paymentStatus === 'failed' ? 'Try Payment Again' : 'Complete Your Payment'}
              </h2>

              {isBkas && (
                <div className="space-y-3">
                  <p className="text-sm text-gray-600">
                    {paymentStatus === 'partial'
                      ? `Pay the remaining ${config.currency.symbol}${fmt(remaining)} with bKash.`
                      : 'Pay the order total with bKash. You will be redirected to the secure bKash page.'}
                  </p>
                  <ResumePaymentButton
                    orderId={order.id}
                    token={token ?? undefined}
                    partialAmount={paymentStatus === 'partial' ? remaining : undefined}
                    label={paymentStatus === 'partial' ? `Pay ${config.currency.symbol}${fmt(remaining)} with bKash` : 'Pay with bKash'}
                  />
                </div>
              )}

              {isManual && (
                <PaymentProofUpload
                  orderId={order.id}
                  token={token ?? undefined}
                  amount={paymentStatus === 'partial' ? remaining : orderTotal}
                />
              )}

              {isCod && (
                <div className="space-y-4">
                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 flex items-start gap-3">
                    <Truck className="h-5 w-5 text-blue-500 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-medium text-blue-900">Cash on Delivery</p>
                      <p className="text-blue-800 text-xs mt-1">
                        Pay {config.currency.symbol}
                        {fmt(orderTotal)} in cash when your order is delivered.
                      </p>
                    </div>
                  </div>

                  {paymentStatus === 'pending' && !submittedPayment && (
                    <div>
                      {!selectedGw ? (
                        <div>
                          <h3 className="text-sm font-bold text-gray-800 mb-3 flex items-center gap-2">
                            <CreditCard size={16} className="text-brand-blue" />
                            Or Pay Online Now
                          </h3>
                          {loadingGateways ? (
                            <div className="text-center py-4">
                              <Loader2 className="animate-spin mx-auto text-brand-blue" size={20} />
                            </div>
                          ) : gateways.length === 0 ? (
                            <p className="text-xs text-gray-400">No online payment options available.</p>
                          ) : (
                            <div className={`grid gap-2.5 ${gateways.length <= 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
                              {gateways.map(gw => (
                                <button
                                  key={gw.id}
                                  onClick={() => setSelectedGw(gw)}
                                  className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white px-2 py-3 transition-all hover:border-brand-blue hover:bg-brand-blue/[0.03] hover:shadow-sm active:scale-[0.97]"
                                >
                                  <span className="flex h-9 items-center justify-center">
                                    {gw.logoUrl ? (
                                      <img src={gw.logoUrl} alt={gw.name || gw.code} className="max-h-9 w-auto max-w-[68px] object-contain" />
                                    ) : (
                                      <PaymentLogo method={gw.code} size="md" />
                                    )}
                                  </span>
                                  <span className="w-full truncate text-center text-[11px] font-semibold leading-tight text-gray-700">{gw.name || gw.code}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div>
                          <div className="flex items-center gap-2 mb-3">
                            <button onClick={() => setSelectedGw(null)} className="text-gray-400 hover:text-gray-600 p-1">
                              <ArrowLeft size={18} />
                            </button>
                            <h3 className="text-sm font-bold text-gray-800 flex items-center gap-2">
                              <CreditCard size={16} className="text-brand-blue" />
                              Pay via {selectedGw.name || selectedGw.code}
                            </h3>
                            <span className="ml-auto flex h-9 w-11 items-center justify-center rounded-lg border border-gray-100 bg-gray-50/60 px-1">
                              {selectedGw.logoUrl ? (
                                <img src={selectedGw.logoUrl} alt={selectedGw.name || selectedGw.code} className="max-h-7 w-auto max-w-full object-contain" />
                              ) : (
                                <PaymentLogo method={selectedGw.code} size="sm" />
                              )}
                            </span>
                          </div>

                          {isBank ? (
                            <div className="space-y-2 mb-4">
                              <p className="text-xs font-bold text-gray-800 flex items-center gap-1">
                                <ExternalLink size={14} className="text-brand-blue" />
                                Transfer to This Bank Account
                              </p>
                              <BankAccountInstructions accounts={selectedGw.bankAccounts || []} />
                              <p className="text-xs text-gray-500 text-center">
                                Amount: <span className="font-bold text-gray-800">{config.currency.symbol}{fmt(orderTotal)}</span>
                              </p>
                            </div>
                          ) : (
                            <div className="bg-blue-50 rounded-xl p-4 space-y-2 mb-4">
                              <p className="text-xs font-bold text-gray-800 flex items-center gap-1">
                                <ExternalLink size={14} className="text-brand-blue" />
                                Send Money to This Number
                              </p>
                              <p className="text-xl font-black text-center text-brand-blue tracking-wide">
                                {selectedGw.phoneNumber || 'Not set'}
                              </p>
                              <p className="text-xs text-gray-500 text-center">
                                Amount: <span className="font-bold text-gray-800">{config.currency.symbol}{fmt(orderTotal)}</span>
                              </p>
                            </div>
                          )}

                          <div className="space-y-3 mb-4">
                            <div className="space-y-1">
                              <label className="text-[11px] font-bold text-gray-600 uppercase tracking-wider">{isBank ? 'Your Bank Account Number (Sent From)' : 'Your Phone Number (Sent From)'}</label>
                              <input type={isBank ? 'text' : 'tel'} value={senderPhone} onChange={e => setSenderPhone(e.target.value)}
                                placeholder={isBank ? 'Your bank account number' : '01XXXXXXXXX'}
                                className="w-full border border-gray-200 rounded-lg px-4 py-2.5 text-[13px] outline-none focus:border-brand-blue bg-[#fcfcfc]" />
                            </div>
                            <div className="space-y-1">
                              <label className="text-[11px] font-bold text-gray-600 uppercase tracking-wider">{isBank ? 'Transaction / Reference ID' : 'Transaction ID (TrxID)'}</label>
                              <input type="text" value={trxId} onChange={e => setTrxId(e.target.value)}
                                placeholder="e.g. TrxID8A7B3C"
                                className="w-full border border-gray-200 rounded-lg px-4 py-2.5 text-[13px] outline-none focus:border-brand-blue bg-[#fcfcfc]" />
                            </div>
                          </div>

                          <button onClick={handleSubmitPayment} disabled={submittingPayment}
                            className={`w-full text-white font-bold py-2.5 rounded-lg text-[14px] transition-all active:scale-[0.98] ${submittingPayment ? 'bg-gray-400 cursor-not-allowed' : 'bg-brand-blue hover:bg-brand-blue/90 shadow-lg shadow-brand-blue/20'}`}>
                            {submittingPayment ? <Loader2 className="animate-spin mx-auto" size={18} /> : isBank ? 'I Have Transferred the Money' : 'I Have Sent the Money'}
                          </button>

                          <p className="text-[11px] text-gray-400 text-center mt-3 leading-relaxed">
                            {isBank ? 'After transferring the money, enter your transaction / reference ID above and click submit. Our team will verify your payment within 24 hours.' : 'After sending the money, enter your TrxID above and click submit. Our team will verify your payment within 24 hours.'}
                          </p>
                        </div>
                      )}
                    </div>
                  )}

                  {submittedPayment && (
                    <div className="border-t border-gray-100 pt-4">
                      <div className="text-center py-2">
                        <CheckCircle size={36} className="mx-auto mb-2 text-green-500" />
                        <h3 className="text-sm font-bold text-gray-800 mb-1">Payment Submitted!</h3>
                        <p className="text-xs text-gray-500 mb-4">Your payment info has been received. We will verify it shortly.</p>
                        <button onClick={() => router.push('/orders')}
                          className="w-full bg-brand-blue text-white font-bold py-2.5 rounded-lg text-[14px] hover:bg-brand-blue/90 transition-colors">
                          View My Orders
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {!isBkas && !isManual && !isCod && (
                <div className="bg-gray-50 border border-gray-200 rounded-xl p-4">
                  <p className="text-sm text-gray-600">
                    Payment method: <span className="font-medium">{paymentOptionType || 'Not specified'}</span>
                  </p>
                  <p className="text-xs text-gray-500 mt-1">
                    Our team will contact you to confirm payment. You can also call us for assistance.
                  </p>
                </div>
              )}
            </motion.div>
          )}

          {!hasDeliveryArea && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, delay: 0.25 }}
              className="bg-amber-50 border border-amber-200 rounded-2xl p-6"
            >
              <div className="flex gap-3">
                <AlertTriangle size={20} className="text-amber-500 shrink-0 mt-0.5" />
                <div>
                  <h3 className="font-bold text-amber-800 text-sm">Delivery Area Not Selected</h3>
                  <p className="text-amber-700 text-[13px] mt-1">
                    You did not select a delivery district/area, so the maximum delivery charge was
                    applied to your bill below. Our call center will confirm your delivery area and
                    reduce the charge if a lower rate applies. Please keep your phone handy.
                  </p>
                </div>
              </div>
            </motion.div>
          )}

          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.3 }}
            className="bg-white rounded-2xl shadow-sm p-6 md:p-8"
          >
            <h2 className="text-lg font-bold text-gray-800 mb-4 flex items-center gap-2">
              <ShoppingBag size={20} className="text-brand-blue" />
              What happens next?
            </h2>
            <div className="space-y-4">
              <div className="flex gap-3">
                <div className="w-8 h-8 bg-blue-50 text-blue-500 rounded-full flex items-center justify-center shrink-0 text-sm font-bold">1</div>
                <div>
                  <h3 className="text-[14px] font-bold text-gray-800">Order Confirmation</h3>
                  <p className="text-[13px] text-gray-500">You will receive an order confirmation email and SMS shortly with your order details.</p>
                </div>
              </div>
              <div className="flex gap-3">
                <div className="w-8 h-8 bg-blue-50 text-blue-500 rounded-full flex items-center justify-center shrink-0 text-sm font-bold">2</div>
                <div>
                  <h3 className="text-[14px] font-bold text-gray-800">Processing & Shipping</h3>
                  <p className="text-[13px] text-gray-500">Our team is preparing your items. Once shipped, you will receive a tracking code.</p>
                </div>
              </div>
              <div className="flex gap-3">
                <div className="w-8 h-8 bg-blue-50 text-blue-500 rounded-full flex items-center justify-center shrink-0 text-sm font-bold">3</div>
                <div>
                  <h3 className="text-[14px] font-bold text-gray-800">Delivery</h3>
                  <p className="text-[13px] text-gray-500">Your parcel will be delivered to your doorstep. Please keep the exact amount ready if Cash on Delivery.</p>
                </div>
              </div>
            </div>
          </motion.div>
        </div>

        <div className="space-y-6">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.4 }}
            className="bg-white rounded-2xl shadow-sm p-6"
          >
            <h2 className="text-base font-bold text-gray-800 mb-4 border-b pb-2">Order Summary</h2>

            {order.items && (
              <div className="space-y-3 mb-4 max-h-48 overflow-y-auto pr-1">
                {(order.items as any[]).map((item: any, idx: number) => (
                  <div key={idx} className="flex gap-3 text-sm">
                    <div className="w-10 h-10 bg-gray-50 rounded border flex items-center justify-center shrink-0">
                      {item.product?.images?.[0] ? (
                        <img
                          src={item.product.images[0]}
                          alt={item.product?.name || item.combo?.name || 'Product'}
                          width={40} height={40}
                          className="w-full h-full object-cover rounded"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src = '/placeholder.svg';
                          }}
                        />
                      ) : (
                        <Package size={16} className="text-gray-300" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-[12px] font-medium text-gray-800 truncate">{item.product?.name || item.combo?.name || 'Product'}</p>
                      <p className="text-[11px] text-gray-400">Qty: {item.quantity}</p>
                    </div>
                    <div className="text-[12px] font-bold text-gray-800">
                      {config.currency.symbol}
                      {fmt(nn(item.price) * item.quantity)}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="border-t pt-3 space-y-2 text-[12px]">
              <div className="flex justify-between text-gray-500">
                <span>Subtotal</span>
                <span>
                  {config.currency.symbol}
                  {fmt(order.subtotal)}
                </span>
              </div>
              <div className="flex justify-between text-gray-500">
                <span>Shipping</span>
                <span>
                  {nn(order.shippingCharge) > 0
                    ? `${config.currency.symbol}${fmt(order.shippingCharge)}`
                    : 'Free'}
                </span>
              </div>
              {discountLines.map((line, i) => (
                <div key={`${line.label}-${i}`} className="flex justify-between text-green-600">
                  <span>{line.label}</span>
                  <span>
                    -{config.currency.symbol}
                    {fmt(line.amount)}
                  </span>
                </div>
              ))}
              <div className="flex justify-between font-bold text-[14px] text-gray-900 pt-2 border-t mt-2">
                <span>Total</span>
                <span className="text-brand-blue">
                  {config.currency.symbol}
                  {fmt(order.total || order.subtotal)}
                </span>
              </div>
              {paymentStatus === 'partial' && (
                <div className="flex justify-between text-amber-600 text-[12px] pt-1">
                  <span>Remaining</span>
                  <span>
                    {config.currency.symbol}
                    {fmt(remaining)}
                  </span>
                </div>
              )}
            </div>

            {order.payments && (order.payments as any[]).length > 0 && (
              <div className="border-t mt-4 pt-4">
                <h3 className="text-xs font-bold text-gray-500 uppercase mb-2">Payment</h3>
                {(order.payments as any[]).map((p: any, i: number) => (
                  <div key={i} className="flex justify-between text-[12px]">
                    <div className="flex items-center gap-1.5">
                      <PaymentLogo method={p.gatewayCode} size="sm" />
                      <span className="text-gray-500 capitalize">{p.gatewayCode}</span>
                    </div>
                    <span
                      className={`font-bold ${
                        p.status === 'PAID' ? 'text-green-600' : p.status === 'PENDING' || p.status === 'PAYMENT_PENDING' || p.status === 'UNPAID' ? 'text-amber-500' : 'text-gray-500'
                      }`}
                    >
                      {p.status === 'PAID' ? 'Paid' : p.status === 'PENDING' || p.status === 'PAYMENT_PENDING' || p.status === 'UNPAID' ? 'Pending' : p.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.5 }}
            className="bg-white rounded-2xl shadow-sm p-6"
          >
            <h2 className="text-base font-bold text-gray-800 mb-3 border-b pb-2">Shipping Details</h2>
            <div className="text-[13px] text-gray-600 space-y-1">
              <p className="font-bold text-gray-800">{order.guestName || shippingAddress.name || 'Customer'}</p>
              {shippingAddress.district && (
                <p>
                  District: {shippingAddress.district}
                  {shippingAddress.thana ? `, ${shippingAddress.thana}` : ''}
                </p>
              )}
              {shippingAddress.addressLine && <p>{shippingAddress.addressLine}</p>}
              <p className="pt-1 flex items-center gap-1.5">
                <Truck size={14} className="text-gray-400" /> {order.guestPhone || shippingAddress.phone}
              </p>
            </div>
          </motion.div>

          {(supportCall || supportWhatsapp || supportEmail) && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, delay: 0.55 }}
              className="bg-white rounded-2xl shadow-sm p-6"
            >
              <h2 className="text-base font-bold text-gray-800 mb-3 border-b pb-2">Need Help?</h2>
              <div className="space-y-2.5 text-[13px] text-gray-600">
                {supportCall && (
                  <a href={`tel:${supportCall.replace(/[^0-9]/g, '')}`} className="flex items-center gap-2 hover:text-brand-blue transition-colors">
                    <Phone size={14} className="text-gray-400 shrink-0" /> Call us: <span className="font-medium">{supportCall}</span>
                  </a>
                )}
                {supportWhatsapp && (
                  <a href={`https://wa.me/${supportWhatsapp.replace(/[^0-9]/g, '')}`} target="_blank" rel="noreferrer" className="flex items-center gap-2 hover:text-brand-blue transition-colors">
                    <MessageCircle size={14} className="text-gray-400 shrink-0" /> WhatsApp us
                  </a>
                )}
                {supportEmail && (
                  <a href={`mailto:${supportEmail}`} className="flex items-center gap-2 hover:text-brand-blue transition-colors break-all">
                    <Mail size={14} className="text-gray-400 shrink-0" /> {supportEmail}
                  </a>
                )}
              </div>
            </motion.div>
          )}
        </div>
      </div>
    </div>
  );
}
