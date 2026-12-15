import { describe, expect, it } from 'vitest'
import { translateText } from './language'

describe('admin Bangla layer', () => {
  it('uses everyday transliteration, not bookish translation', () => {
    expect(translateText('Dashboard')).toBe('ড্যাশবোর্ড')
    expect(translateText('Orders')).toBe('অর্ডার')
    expect(translateText('Courier Settlement')).toBe('কুরিয়ার সেটেলমেন্ট')
    expect(translateText('Help Center')).toBe('হেল্প সেন্টার')
    expect(translateText('Sign out')).toBe('সাইন আউট')
  })

  it('translates compound labels word by word', () => {
    expect(translateText('Total Orders')).toBe('মোট অর্ডার')
    expect(translateText('Search products')).toBe('খুঁজুন প্রোডাক্ট')
  })

  it('loading phrases are fully Bangla, never mixed', () => {
    expect(translateText('Loading conversations…')).toBe('কনভারসেশন লোড হচ্ছে…')
    expect(translateText('No conversations yet')).toBe('এখনো কোনো কনভারসেশন নেই')
  })

  it('never touches user data', () => {
    expect(translateText('sales@ecomate.bd')).toBe('sales@ecomate.bd')
    expect(translateText('https://example.com/orders')).toBe(
      'https://example.com/orders',
    )
    expect(translateText('+880 1712-345678')).toBe('+880 1712-345678')
    expect(translateText('Panjabi Club Premium')).toBe('Panjabi Club Premium')
  })
})
