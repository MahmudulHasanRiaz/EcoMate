import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import {
  CustomerAvatar,
  GeneratedCustomerAvatar,
  customerAvatarTraits,
} from './customer-avatar'

describe('customerAvatarTraits', () => {
  it('matches the shared web/console/Flutter golden vectors', () => {
    expect(customerAvatarTraits('customer-1')).toEqual({
      style: 7,
      background: 3,
      skin: 2,
      hair: 0,
      shirt: 2,
      accessory: 3,
    })
    expect(customerAvatarTraits('customer-2')).toEqual({
      style: 4,
      background: 6,
      skin: 4,
      hair: 3,
      shirt: 1,
      accessory: 0,
    })
    expect(customerAvatarTraits('whatsapp:+8801712345678')).toEqual({
      style: 4,
      background: 0,
      skin: 4,
      hair: 5,
      shirt: 2,
      accessory: 1,
    })
  })

  it('is deterministic per customer and varied across customers', () => {
    expect(customerAvatarTraits('seed-a')).toEqual(
      customerAvatarTraits('seed-a')
    )
    const styles = new Set(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(
        (seed) => customerAvatarTraits(seed).style
      )
    )
    expect(styles.size).toBeGreaterThanOrEqual(6)
  })
})

describe('CustomerAvatar', () => {
  it('renders the generated illustration when there is no real photo', async () => {
    await render(
      <CustomerAvatar name='Rahim' avatarSeed='customer-1' className='size-8' />
    )
    const svg = document.querySelector('svg[data-customer-avatar-style="7"]')
    expect(svg).not.toBeNull()
    expect(document.querySelector('img')).toBeNull()
    expect(document.body.textContent ?? '').not.toContain('R')
  })

  it('renders the real photo first and falls back on load error', async () => {
    await render(
      <CustomerAvatar
        name='Rahim'
        avatarSeed='customer-1'
        profilePictureUrl='https://cdn.example.test/rahim.jpg'
        className='size-8'
      />
    )
    const img = document.querySelector('img')
    expect(img?.getAttribute('src')).toBe('https://cdn.example.test/rahim.jpg')
    img?.dispatchEvent(new Event('error'))
    await expect
      .poll(() => document.querySelector('svg[data-customer-avatar-style]'))
      .not.toBeNull()
  })

  it('generated avatar is decorative for assistive tech', async () => {
    await render(<GeneratedCustomerAvatar seed='seed-a' />)
    const svg = document.querySelector('svg')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
  })
})
