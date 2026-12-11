/**
 * Bridge extensions §1/§3 — normalizeOrder payment/coupon/discount.
 * Pure functions: no DB, no network.
 */
import {
  normalizeOrder,
  extractExternalPayment,
  mapBridgePaymentStatus,
} from '../normalize-order';

const BRIDGE_ORDER = {
  id: 'ord-1001',
  status: 'pending',
  total: '540.00',
  currency: 'BDT',
  items: [{ sku: 'SKU-1', quantity: 2, price: '250.00' }],
  customer: { name: 'Sara K', phone: '+8801700000001' },
  coupon_code: 'EID10',
  discount: '50.00',
  payment: {
    method: 'manual',
    status: 'pending_verification',
    gateway: 'bKash',
    transaction_id: 'TXN123',
    sender_number: '01700000001',
    // Unknown/secret-shaped extras must never flow through.
    api_key: 'should-not-survive',
  },
  attribution: { fbp: 'fb.1.123', utm_source: 'facebook' },
};

describe('bridge extensions — normalizeOrder payment/coupon/discount', () => {
  it('maps payment object, coupon_code and discount (allowlisted)', () => {
    const out = normalizeOrder(BRIDGE_ORDER as any);
    expect(out.externalPayment).toEqual({
      method: 'manual',
      status: 'pending_verification',
      gateway: 'bKash',
      transactionId: 'TXN123',
      senderNumber: '01700000001',
    });
    expect(out.couponCode).toBe('EID10');
    expect(out.discountTotal).toBe(50);
    // Attribution already handled — verified, not redone.
    expect(out.attribution).toMatchObject({ fbp: 'fb.1.123', utmSource: 'facebook' });
  });

  it('pending_verification → PAYMENT_PENDING when no financial signal', () => {
    expect(normalizeOrder(BRIDGE_ORDER as any).externalPaymentStatus).toBe('PAYMENT_PENDING');
  });

  it('payment.status paid → PAID; rejected → PAYMENT_PENDING (never guessed PAID)', () => {
    const paid = normalizeOrder({
      ...BRIDGE_ORDER,
      payment: { ...BRIDGE_ORDER.payment, status: 'paid' },
    } as any);
    expect(paid.externalPaymentStatus).toBe('PAID');
    const rejected = normalizeOrder({
      ...BRIDGE_ORDER,
      payment: { ...BRIDGE_ORDER.payment, status: 'rejected' },
    } as any);
    expect(rejected.externalPaymentStatus).toBe('PAYMENT_PENDING');
  });

  it('financial_status/payment_status signal wins over payment.status', () => {
    const out = normalizeOrder({
      ...BRIDGE_ORDER,
      payment_status: 'paid',
      payment: { ...BRIDGE_ORDER.payment, status: 'pending_verification' },
    } as any);
    expect(out.externalPaymentStatus).toBe('PAID');
  });

  it('absent payment/coupon/discount → nulls (Woo/Shopify shapes unchanged)', () => {
    const out = normalizeOrder({
      id: 4821,
      status: 'processing',
      total: '750.00',
      line_items: [{ sku: 'SKU-1', quantity: 1, price: '750' }],
    } as any);
    expect(out.externalPayment).toBeNull();
    expect(out.couponCode).toBeNull();
    expect(out.discountTotal).toBeNull();
    expect(out.externalPaymentStatus).toBeNull();
  });

  it('malformed values degrade to null, never throw', () => {
    const out = normalizeOrder({
      id: 'x',
      coupon_code: '   ',
      discount: 'not-a-number',
      payment: 'manual',
    } as any);
    expect(out.couponCode).toBeNull();
    expect(out.discountTotal).toBeNull();
    expect(out.externalPayment).toBeNull();
    expect(normalizeOrder({ id: 'x', discount: '-5' } as any).discountTotal).toBeNull();
    expect(normalizeOrder({ id: 'x', discount: '0.00' } as any).discountTotal).toBe(0);
  });

  it('extractExternalPayment / mapBridgePaymentStatus units', () => {
    expect(extractExternalPayment({})).toBeNull();
    expect(extractExternalPayment({ payment: {} })).toBeNull();
    expect(mapBridgePaymentStatus('paid')).toBe('PAID');
    expect(mapBridgePaymentStatus('pending_verification')).toBe('PAYMENT_PENDING');
    expect(mapBridgePaymentStatus('rejected')).toBe('PAYMENT_PENDING');
    expect(mapBridgePaymentStatus('whatever')).toBeNull();
    expect(mapBridgePaymentStatus(undefined)).toBeNull();
  });
});
