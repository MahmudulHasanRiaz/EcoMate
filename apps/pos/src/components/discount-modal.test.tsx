import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { DiscountModal } from './discount-modal'

describe('DiscountModal empty cart', () => {
  it('blocks a discount with a message instead of silently dropping it', () => {
    const onApply = vi.fn()
    const onOpenChange = vi.fn()
    render(
      <DiscountModal
        open
        onOpenChange={onOpenChange}
        currentDiscount={0}
        currentType="flat"
        onApply={onApply}
        maxFlat={0}
      />,
    )
    fireEvent.change(screen.getByPlaceholderText('0'), {
      target: { value: '100' },
    })
    expect(
      screen.getByText('Add an item before applying a discount.'),
    ).toBeInTheDocument()
    const apply = screen.getByRole('button', { name: /Apply Discount/ })
    expect(apply).toBeDisabled()
    fireEvent.click(apply)
    expect(onApply).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
