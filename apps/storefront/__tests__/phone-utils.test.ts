import { describe, it, expect } from 'vitest';
import { normalizePhone } from '@/lib/phone-utils';
import { buildLeadPayload } from '@/lib/landing-checkout';
import { validateCheckoutPayload, validateLeadPayload } from '@/lib/landing-sandbox';

// Bangla digits ০১২৩৪৫৬৭৮৯ are how many BD customers type their mobile.
// Every form below is the same number: 01712345678.
describe('normalizePhone — Bangla digits', () => {
  it.each([
    '০১৭১২৩৪৫৬৭৮',
    '+৮৮০১৭১২৩৪৫৬৭৮',
    '৮৮০১৭১২৩৪৫৬৭৮',
    '১৭১২৩৪৫৬৭৮',
    '০17১২3৪৫6৭৮', // mixed Bangla/ASCII
    '+880 ১৭১২-৩৪৫৬৭৮', // space + dash
    '+880-1712-345678', // country code + dashes (>11 chars)
    '880-1712-345678',
    '+8801712 345 678',
    '01712-345-678',
    '(+880) 1712-345678',
    '০১৭১২ ৩৪৫-৬৭৮',
  ])('normalizes %s to +8801712345678', (raw) => {
    expect(normalizePhone(raw)).toBe('+8801712345678');
  });

  it.each(['০১৭১২', '০২১২৩৪৫৬৭৮', '০১৭১২৩৪৫৬৭', 'abc', ''])(
    'still rejects invalid %s',
    (raw) => {
      expect(normalizePhone(raw)).toBeNull();
    },
  );
});

describe('landing checkout — Bangla digits', () => {
  const signals = { device: { deviceType: 'mobile' }, ctxId: 'ctx-1' };

  it('lead payload carries the folded ASCII phone', () => {
    const payload = buildLeadPayload(
      { name: 'Rahim', phone: '০১৭১২৩৪৫৬৭৮', items: [{ id: 'p1', quantity: 1 }] },
      signals,
      'fp-1',
    );
    expect(payload).toMatchObject({ phone: '+8801712345678' });
  });

  it('sandbox checkout accepts a Bangla-digit phone and folds it', () => {
    const r = validateCheckoutPayload(
      {
        name: 'Buyer',
        phone: '০১৭১২৩৪৫৬৭৮',
        address: 'Dhaka',
        items: [{ productId: 'p1', quantity: 1 }],
      },
      new Set(['p1']),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload).toMatchObject({ guestPhone: '+8801712345678' });
  });

  it('sandbox lead accepts a Bangla-digit phone and folds it', () => {
    const r = validateLeadPayload(
      { name: 'Buyer', phone: '+৮৮০১৭১২৩৪৫৬৭৮' },
      new Set(['p1']),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload).toMatchObject({ phone: '+8801712345678' });
  });

  it('sandbox checkout accepts the +880 ASCII form too', () => {
    const r = validateCheckoutPayload(
      {
        name: 'Buyer',
        phone: '+8801712345678',
        address: 'Dhaka',
        items: [{ productId: 'p1', quantity: 1 }],
      },
      new Set(['p1']),
    );
    expect(r.ok).toBe(true);
  });

  it('sandbox checkout still rejects a short Bangla number', () => {
    const r = validateCheckoutPayload(
      {
        name: 'Buyer',
        phone: '০১৭১২',
        address: 'Dhaka',
        items: [{ productId: 'p1', quantity: 1 }],
      },
      new Set(['p1']),
    );
    expect(r.ok).toBe(false);
  });
});

describe('landing/custom — one Classic phone behavior', () => {
  const signals = { device: { deviceType: 'mobile' }, ctxId: 'ctx-1' };
  it.each(['+880-1712-345678', '880 1712 345678', '01712-345678'])(
    'lead + sandbox checkout + sandbox lead normalize %s',
    (raw) => {
      expect(buildLeadPayload({ name: 'Rahim', phone: raw }, signals, 'fp-1'))
        .toMatchObject({ phone: '+8801712345678' });
      const co = validateCheckoutPayload(
        { name: 'Buyer', phone: raw, address: 'Dhaka', items: [{ productId: 'p1', quantity: 1 }] },
        new Set(['p1']),
      );
      expect(co.ok && co.payload).toMatchObject({ guestPhone: '+8801712345678' });
      const lead = validateLeadPayload({ name: 'Buyer', phone: raw }, new Set(['p1']));
      expect(lead.ok && lead.payload).toMatchObject({ phone: '+8801712345678' });
    },
  );
});
