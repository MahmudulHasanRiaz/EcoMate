import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { BrandMark } from './brand-mark'

describe('BrandMark logo fallback', () => {
  it('shows EcoMate logo when tenant has no favicon', () => {
    const { container } = render(<BrandMark name="Features Test Store" />)
    expect(container.querySelector('svg#ecomate-logo')).not.toBeNull()
  })
  it('shows tenant favicon when configured', () => {
    const { container } = render(<BrandMark name="Shop" faviconUrl="https://x/logo.png" />)
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://x/logo.png')
  })
})
