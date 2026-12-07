import { formatPhone, normalizePhone, phoneVariants } from '../phone-utils';

describe('normalizePhone', () => {
  it('normalizes 01…, 880… and +880… to the canonical +880 form', () => {
    expect(normalizePhone('01601701567')).toBe('+8801601701567');
    expect(normalizePhone('8801601701567')).toBe('+8801601701567');
    expect(normalizePhone('+8801601701567')).toBe('+8801601701567');
    expect(normalizePhone('1601701567')).toBe('+8801601701567');
    expect(normalizePhone('01601 701 567')).toBe('+8801601701567');
  });

  it('rejects non-BD-mobile input', () => {
    expect(normalizePhone('')).toBeNull();
    expect(normalizePhone('02123456789')).toBeNull();
    expect(normalizePhone('01712345')).toBeNull();
    expect(normalizePhone('1123456789')).toBeNull();
  });
});

describe('phoneVariants', () => {
  it('returns all three stored forms for one number', () => {
    expect(phoneVariants('01601701567')).toEqual([
      '+8801601701567',
      '8801601701567',
      '01601701567',
    ]);
    expect(phoneVariants('+8801601701567')).toEqual([
      '+8801601701567',
      '8801601701567',
      '01601701567',
    ]);
  });

  it('returns [] for an invalid number', () => {
    expect(phoneVariants('not-a-number')).toEqual([]);
  });
});

describe('formatPhone', () => {
  it('formats national and whatsapp forms from any input form', () => {
    expect(formatPhone('01601701567', 'national')).toBe('01601701567');
    expect(formatPhone('+8801601701567', 'whatsapp')).toBe('8801601701567');
    expect(formatPhone('8801601701567', 'international')).toBe('+8801601701567');
  });
});
