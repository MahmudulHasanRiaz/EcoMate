import { describe, expect, it } from 'vitest'
import { translateText } from './language'

describe('Lane C BN sweep (admin)', () => {
  it('sentence pattern families translate, never mixed', () => {
    expect(translateText('Failed to load departments.')).toBe('ডিপার্টমেন্ট লোড হয়নি।')
    expect(translateText('Could not load attendance history.')).toBe('অ্যাটেনড্যান্স হিস্ট্রি লোড হয়নি।')
    expect(translateText('Name is required.')).toBe('নাম লাগবেই।')
    expect(translateText('No products yet.')).toBe('এখনো কোনো প্রোডাক্ট নেই।')
    expect(translateText('No matching categories found.')).toBe('মিলে এমন কোনো ক্যাটাগরি পাওয়া যায়নি।')
    expect(translateText('Search zones...')).toBe('জোন খুঁজুন...')
    expect(translateText('Add category')).toBe('ক্যাটাগরি যোগ করুন')
    expect(translateText('Select warehouse')).toBe('ওয়্যারহাউস সিলেক্ট করুন')
  })

  it('raw enums humanise to Bangla; unknown enums stay raw', () => {
    expect(translateText('pending_payment')).toBe('পেন্ডিং পেমেন্ট')
    expect(translateText('PARTIALLY_PAID')).toBe('আংশিক পে করা হয়েছে')
    expect(translateText('pending')).toBe('পেন্ডিং')
    expect(translateText('some_custom_value_xyz')).toBe('some_custom_value_xyz')
  })

  it('counts, showing-range and glued resend timer get BN numerals + spaces', () => {
    expect(translateText('34 products')).toBe('৩৪ প্রোডাক্ট')
    expect(translateText('Showing 1–10 of 25')).toBe('২৫-এর মধ্যে ১–১০ দেখানো হচ্ছে')
    expect(translateText('Resend code (30s)')).toBe('কোড আবার পাঠান (৩০ সেকেন্ড)')
  })

  it('auth/validation residuals are Bangla', () => {
    expect(translateText('Please enter the 6-digit code.')).toBe('৬ ডিজিটের কোডটা দিন।')
    expect(translateText('Invalid code. Please try again.')).toBe('কোডটা ভুল। আবার চেষ্টা করুন।')
    expect(translateText('This feature is not available in your current plan.')).not.toMatch(/[A-Za-z]/)
  })

  it('user data untouched', () => {
    expect(translateText('Panjabi Club Premium')).toBe('Panjabi Club Premium')
    expect(translateText('Failed to load Panjabi Club.')).toBe('Failed to load Panjabi Club.')
  })
})
