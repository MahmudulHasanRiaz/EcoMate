import { describe, it, expect } from 'vitest'
import {
  toPaisa,
  fromPaisa,
  parseMoneyInput,
  percentDiscountPaisa,
} from '../money'
import { canUsePos, canGiveFullDiscount } from '../pos-access'
import { translatePosText } from '../language'
import { useCartStore } from '../../stores/cart-store'

describe('integer-paisa money', () => {
  it('converts without float drift', () => {
    expect(toPaisa(0.1) + toPaisa(0.2)).toBe(toPaisa(0.3))
    expect(toPaisa('1000')).toBe(100000)
    expect(toPaisa('10.005')).toBe(1001) // half-up beyond paisa
    expect(fromPaisa(1001)).toBe(10.01)
  })

  it('parses typed amounts, rejects empty/negative/garbage', () => {
    expect(parseMoneyInput('')).toBeNull()
    expect(parseMoneyInput('  ')).toBeNull()
    expect(parseMoneyInput('-5')).toBeNull()
    expect(parseMoneyInput('abc')).toBeNull()
    expect(parseMoneyInput('0')).toBe(0)
    expect(parseMoneyInput('250.50')).toBe(25050)
  })

  it('percentage discount is integer-exact', () => {
    expect(percentDiscountPaisa(9999, 10)).toBe(1000)
    expect(percentDiscountPaisa(10000, 100)).toBe(10000)
    expect(percentDiscountPaisa(3333, 33.33)).toBe(1111)
  })

  it('cart totals run in paisa', () => {
    const cart = useCartStore.getState()
    cart.clearCart()
    cart.addItem({ productId: 'a', name: 'A', price: 0.1, quantity: 3 })
    cart.addItem({ productId: 'b', name: 'B', price: 0.2, quantity: 1 })
    expect(useCartStore.getState().subtotalPaisa()).toBe(50)
    useCartStore.getState().setOrderDiscount(10, 'percentage')
    expect(useCartStore.getState().totalDiscountPaisa()).toBe(5)
    expect(useCartStore.getState().totalPaisa()).toBe(45)
    expect(useCartStore.getState().total()).toBe(0.45)
    useCartStore.getState().clearCart()
  })
})

describe('POS access gate (mirrors backend)', () => {
  it('admits cashier/employee with manage_pos_sessions', () => {
    expect(
      canUsePos({ role: 'cashier', permissions: ['manage_pos_sessions'] }),
    ).toBe(true)
    expect(
      canUsePos({ role: 'employee', permissions: ['manage_pos_sessions'] }),
    ).toBe(true)
  })
  it('refuses employee without the permission and customers', () => {
    expect(canUsePos({ role: 'employee', permissions: [] })).toBe(false)
    expect(
      canUsePos({ role: 'customer', permissions: ['manage_pos_sessions'] }),
    ).toBe(false)
    expect(canUsePos({ role: 'packing_assistant', permissions: ['manage_packing'] })).toBe(false)
  })
  it('admin/superadmin always pass; legacy cashier without permissions array passes', () => {
    expect(canUsePos({ role: 'admin', permissions: [] })).toBe(true)
    expect(canUsePos({ role: 'superadmin' })).toBe(true)
    expect(canUsePos({ role: 'cashier' })).toBe(true)
    expect(canUsePos({ role: 'employee' })).toBe(false)
  })
  it('full discount needs admin or apply_discounts', () => {
    expect(canGiveFullDiscount({ role: 'cashier', permissions: ['manage_pos_sessions'] })).toBe(false)
    expect(canGiveFullDiscount({ role: 'employee', permissions: ['apply_discounts'] })).toBe(true)
    expect(canGiveFullDiscount({ role: 'admin', permissions: [] })).toBe(true)
  })
})

describe('POS Bangla layer', () => {
  it('translates known phrases, leaves user data alone', () => {
    expect(translatePosText('Complete Checkout')).toBe('চেকআউট শেষ করুন')
    expect(translatePosText('Your cart is empty')).toBe('আপনার কার্ট খালি')
    expect(translatePosText('Panjabi Club Premium')).toBe('Panjabi Club Premium')
    expect(translatePosText('cashier@shop.test')).toBe('cashier@shop.test')
    expect(translatePosText('01712345678')).toBe('01712345678')
  })
})
