import { describe, it, expect } from 'vitest'
import { normalizePhone, whatsappLink } from './phone-utils'

// Bangla digits ০১২৩৪৫৬৭৮৯ — same number: 01712345678.
describe('normalizePhone — Bangla digits', () => {
  it.each([
    '০১৭১২৩৪৫৬৭৮',
    '+৮৮০১৭১২৩৪৫৬৭৮',
    '৮৮০১৭১২৩৪৫৬৭৮',
    '০17১২-৩৪৫ ৬৭৮',
  ])('normalizes %s', (raw) => {
    expect(normalizePhone(raw)).toBe('+8801712345678')
  })

  it('still rejects a short Bangla number', () => {
    expect(normalizePhone('০১৭১২')).toBeNull()
  })

  it('builds a wa.me link from Bangla digits', () => {
    expect(whatsappLink('০১৭১২৩৪৫৬৭৮')).toBe('https://wa.me/8801712345678')
  })
})
