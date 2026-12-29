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
    expect(payload).toMatchObject({ phone: '01712345678' });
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
    expect(r.payload).toMatchObject({ guestPhone: '01712345678' });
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
