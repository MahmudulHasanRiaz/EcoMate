import { describe, expect, it } from 'vitest'
import { failedMessageLabel, localizeProviderError } from './provider-error'

// Boss live 2026-12-17: Bangla admin showed the mixed line
// "ফেইল হয়েছে — (#100) This attachment format is না সাপোর্ট আছে…".
const IG_FORMAT_ERROR =
  '(#100) This attachment format is not supported. Please use a supported format.'

describe('provider error localisation (Boss 2026-12-17)', () => {
  it('attachment-format error is full Bangla in BN mode, code kept', () => {
    const label = failedMessageLabel(IG_FORMAT_ERROR, true)
    expect(label).toContain('ফেইল হয়েছে')
    expect(label).toContain('(#100)')
    expect(label).toContain('সাপোর্ট করা হয় না')
    // No raw English provider sentence leaks into Bangla mode.
    expect(label).not.toMatch(/attachment format|not supported|please/i)
  })

  it('attachment-format error is full English in EN mode, code kept', () => {
    const label = failedMessageLabel(IG_FORMAT_ERROR, false)
    expect(label).toBe(
      'Failed — (#100) This attachment format is not supported — please record and send again',
    )
  })

  it('maps other known errors in both languages', () => {
    expect(
      localizeProviderError(
        'Outside the 24-hour messaging window: the customer last messaged more than 24 hours ago',
        true,
      ),
    ).toContain('সময়সীমা শেষ')
    expect(localizeProviderError('Channel is not connected', true)).toContain(
      'কানেক্ট করা নেই',
    )
    expect(localizeProviderError('Channel is not connected', false)).toContain(
      'not connected',
    )
    expect(
      localizeProviderError('(#190) Error validating access token', true),
    ).toBe('(#190) চ্যানেলের অনুমতি শেষ হয়ে গেছে — আবার কানেক্ট করুন')
    expect(
      localizeProviderError(
        'Instagram does not accept Opus-encoded voice messages in an MP4 container',
        true,
      ),
    ).toContain('সাপোর্ট করা হয় না')
  })

  it('unknown error: BN generic + code, never raw English; EN keeps raw', () => {
    const raw = '(#999) Some brand new provider complaint in English'
    const bn = localizeProviderError(raw, true)
    expect(bn).toBe('(#999) পাঠানো যায়নি — আবার চেষ্টা করুন')
    expect(bn).not.toMatch(/brand new|complaint/i)
    expect(localizeProviderError(raw, false)).toBe(raw)
    expect(localizeProviderError('totally unknown failure', true)).not.toMatch(
      /unknown|failure/i,
    )
  })

  it('empty error renders the plain failed label in one language', () => {
    expect(failedMessageLabel(null, true)).toBe('ফেইল হয়েছে')
    expect(failedMessageLabel('', false)).toBe('Failed')
    expect(localizeProviderError(undefined, true)).toBe('')
  })
})

describe('machine error codes never render raw (cycle-8)', () => {
  it('WHATSAPP_NOT_CONNECTED humanises in both languages', () => {
    expect(localizeProviderError('WHATSAPP_NOT_CONNECTED', false)).toBe(
      'Channel is not connected — connect it first',
    )
    expect(localizeProviderError('WHATSAPP_NOT_CONNECTED', true)).toContain('কানেক্ট করা নেই')
    expect(failedMessageLabel('Error: WHATSAPP_NOT_CONNECTED', false)).not.toContain('WHATSAPP_NOT_CONNECTED')
  })
  it('unknown SCREAMING_SNAKE code humanises', () => {
    expect(localizeProviderError('SOME_NEW_CODE', false)).not.toContain('SOME_NEW_CODE')
  })
})
