import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { PaymentPendingScreen } from './payment-pending-screen'

const language = vi.hoisted(() => ({ current: 'en' as 'en' | 'bn' }))
const auth = vi.hoisted(() => ({
  permissions: ['manage_billing'] as string[],
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ auth: { user: { permissions: auth.permissions } } }),
}))

vi.mock('@/lib/language', () => ({
  useAdminLanguage: () => ({ language: language.current, setLanguage: () => {} }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    children,
    ...rest
  }: {
    to: string
    search?: Record<string, string>
    children: React.ReactNode
  }) => {
    const qs = search ? `?${new URLSearchParams(search).toString()}` : ''
    return (
      <a href={`${to}${qs}`} {...rest}>
        {children}
      </a>
    )
  },
}))

describe('PaymentPendingScreen', () => {
  afterEach(() => {
    cleanup()
    language.current = 'en'
    auth.permissions = ['manage_billing']
  })

  it('shows the pending status with payment and basic-setup doors (EN)', () => {
    render(<PaymentPendingScreen />)
    expect(screen.getByText('Payment approval pending')).toBeTruthy()
    expect(
      screen.getByRole('link', { name: 'Go to payment' }).getAttribute('href'),
    ).toBe('/mon/subscription?tab=renew')
    expect(
      screen.getByRole('link', { name: 'Basic setup' }).getAttribute('href'),
    ).toBe('/mon/settings/general')
  })

  it('renders fully in Bangla when the admin language is Bangla', () => {
    language.current = 'bn'
    render(<PaymentPendingScreen />)
    expect(screen.getByText('পেমেন্ট অনুমোদনের অপেক্ষায়')).toBeTruthy()
    expect(screen.queryByText('Payment approval pending')).toBeNull()
    expect(screen.getByRole('link', { name: 'পেমেন্টে যান' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'বেসিক সেটআপ' })).toBeTruthy()
  })

  it('hides the payment door without a billing permission', () => {
    auth.permissions = []
    render(<PaymentPendingScreen />)
    expect(screen.queryByRole('link', { name: 'Go to payment' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Basic setup' })).toBeTruthy()
  })

  it('offers a recheck only when a handler is wired', () => {
    const onRecheck = vi.fn()
    const { rerender } = render(<PaymentPendingScreen />)
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    rerender(<PaymentPendingScreen onRecheck={onRecheck} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(onRecheck).toHaveBeenCalledTimes(1)
  })
})
