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

  it('covers sidebar sections, dashboard, analytics, inbox and settings', () => {
    expect(translateText('Sell')).toBe('বিক্রি')
    expect(translateText('Stock & Purchasing')).toBe('স্টক ও পারচেজ')
    expect(translateText('Access & Security')).toBe('অ্যাক্সেস ও সিকিউরিটি')
    expect(translateText('Operational KPIs')).toBe('অপারেশনাল KPI')
    expect(translateText('Payment Verifying')).toBe('পেমেন্ট ভেরিফাই হচ্ছে')
    expect(translateText('Returning Customers')).toBe('ফিরে আসা কাস্টমার')
    expect(translateText('Unread only')).toBe('শুধু না-পড়া')
    expect(translateText('Assign to me')).toBe('আমাকে অ্যাসাইন করুন')
    expect(translateText('Push to store')).toBe('স্টোরে পুশ করুন')
    expect(translateText('Terms & Conditions')).toBe('টার্মস ও কন্ডিশন')
    expect(translateText('Cash on Delivery (COD)')).toBe('ক্যাশ অন ডেলিভারি (COD)')
    expect(translateText('This Month')).toBe('এই মাস')
  })

  it('trusted postpaid card is fully Bangla, never mixed', () => {
    expect(translateText('Trusted postpaid')).toBe('ট্রাস্টেড পোস্টপেইড')
    expect(translateText('Deposit held')).toBe('জমা থাকা ডিপোজিট')
    expect(translateText('Highest monthly bill')).toBe('সবচেয়ে বেশি মাসিক বিল')
    expect(translateText('Required deposit')).toBe('দরকারি ডিপোজিট')
    expect(translateText('Deposit due')).toBe('বাকি ডিপোজিট')
    expect(
      translateText(
        'You pay each month-end for what you used. Your held deposit always equals your highest monthly bill — if a month goes higher, only the difference is added.',
      ),
    ).toBe(
      'প্রতি মাসের শেষে যতটুকু ব্যবহার করেছেন, শুধু ততটুকুর টাকাই দেন। আপনার জমা ডিপোজিট সবসময় সবচেয়ে বেশি মাসিক বিলের সমান থাকে — কোনো মাসে বিল বেশি হলে শুধু বাড়তি অংশটাই যোগ হয়।',
    )
  })

  it('BN numerals for UI numbers, money and dates', () => {
    expect(translateText('৳1,00,000')).toBe('৳১,০০,০০০')
    expect(translateText('42')).toBe('৪২')
    expect(translateText('26 Dec 2026')).toBe('২৬ ডিসে ২০২৬')
    expect(translateText('26 Dec 2026, 11:50 PM')).toBe('২৬ ডিসে ২০২৬, ১১:৫০ PM')
    expect(translateText('Previous page')).toBe('আগের পেজ')
    expect(translateText('Clear selection')).toBe('সিলেকশন মুছুন')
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
