import { describe, expect, it } from 'vitest'
import { translateText } from './language'

describe('cycle-11 BN residuals', () => {
  it('dynamic page/count labels translate with BN numerals and spaces', () => {
    expect(translateText('Page 1 of 4')).toBe('পেজ ১ এর ৪')
    expect(translateText('34 orders found')).toBe('৩৪ অর্ডার পাওয়া গেছে')
    expect(translateText('10 total')).toBe('মোট ১০')
  })

  it('short dates translate month and numerals', () => {
    expect(translateText('20 Dec')).toBe('২০ ডিসে')
    expect(translateText('Dec 20')).toBe('ডিসে ২০')
  })

  it('enums and jargon labels never stay English in BN', () => {
    expect(translateText('Guest')).toBe('গেস্ট')
    expect(translateText('Unassigned')).toBe('অ্যাসাইন করা হয়নি')
    expect(translateText('Simple Product')).toBe('সিম্পল প্রোডাক্ট')
    expect(translateText('Variable Product')).toBe('ভ্যারিয়েবল প্রোডাক্ট')
    expect(translateText('flat')).toBe('ফ্ল্যাট')
    expect(translateText('percentage')).toBe('পারসেন্টেজ')
    expect(translateText('Balance Sheet')).toBe('ব্যালান্স শিট')
    expect(translateText('Migration')).toBe('মাইগ্রেশন')
    expect(translateText('Inactive')).toBe('ইনঅ্যাক্টিভ')
  })

  it('cohort labels translate', () => {
    expect(translateText('Now · Today cohort')).toContain('কোহর্ট')
    expect(translateText('Now · Today cohort')).not.toContain('cohort')
  })

  it('user data stays untouched', () => {
    expect(translateText('Ayesha Rahman')).toBe('Ayesha Rahman')
    expect(translateText('01712345678')).toBe('01712345678')
  })
})
