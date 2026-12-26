import { describe, expect, it } from 'vitest'
import { channelIdentityLabel, formatDuration } from './shared'

describe('channelIdentityLabel', () => {
  it('shows the store domain for Website, never "Website chat"', () => {
    expect(
      channelIdentityLabel({
        channel: 'WEBSITE',
        accountName: 'Website chat',
        storeDomain: 'www.panjabiclub.com',
      }),
    ).toBe('www.panjabiclub.com')
  })

  it('shows the Facebook Page name for Messenger', () => {
    expect(
      channelIdentityLabel({
        channel: 'MESSENGER',
        entityName: 'Panjabi Club',
        accountName: 'Messenger',
      }),
    ).toBe('Panjabi Club')
  })

  it('shows the Instagram handle with @', () => {
    expect(
      channelIdentityLabel({
        channel: 'INSTAGRAM',
        entityName: 'Panjabi Club',
        entityUsername: 'panjabiclub',
      }),
    ).toBe('@panjabiclub')
  })

  it('shows the WhatsApp account name/number', () => {
    expect(
      channelIdentityLabel({
        channel: 'WHATSAPP',
        entityName: 'Shop WA',
        entityPhone: '+8801700000000',
        accountName: 'Shop WA',
      }),
    ).toBe('Shop WA')
    expect(
      channelIdentityLabel({
        channel: 'WHATSAPP',
        entityPhone: '+8801700000000',
      }),
    ).toBe('+8801700000000')
  })

  it('shows the TikTok account', () => {
    expect(
      channelIdentityLabel({
        channel: 'TIKTOK',
        entityName: 'Panjabi Club',
        entityUsername: 'panjabiclub',
      }),
    ).toBe('@panjabiclub')
  })

  it('humanises platform-subdomain chips, keeps custom domains', () => {
    expect(
      channelIdentityLabel({
        channel: 'WEBSITE',
        storeDomain: 'features-test-store.staging.faah.net',
      }),
    ).toBe('Features Test Store')
    expect(
      channelIdentityLabel({ channel: 'WEBSITE', entityName: 'Panjabi Club', storeDomain: 'x.faah.net' }),
    ).toBe('Panjabi Club')
  })

  it('falls back to the plain channel label when no identity exists', () => {
    expect(channelIdentityLabel({ channel: 'WEBSITE', storeDomain: '' })).toBe(
      'Website',
    )
    expect(
      channelIdentityLabel({ channel: 'MESSENGER', accountName: 'Messenger' }),
    ).toBe('Messenger')
  })
})

describe('formatDuration', () => {
  it('renders seconds, minutes, hours and days compactly', () => {
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(240_000)).toBe('4m')
    expect(formatDuration(4_320_000)).toBe('1h 12m')
    expect(formatDuration(183_600_000)).toBe('2d 3h')
    expect(formatDuration(null)).toBe('—')
  })
})
