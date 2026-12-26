import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

describe('CardDescription text-less collapse', () => {
  it('collapses a plain explanatory sentence to an inline info button', () => {
    const { container } = render(
      <Card>
        <CardHeader>
          <CardTitle>Orders</CardTitle>
          <CardDescription>
            Every order placed through your storefront and manual channels.
          </CardDescription>
        </CardHeader>
      </Card>
    )
    const desc = container.querySelector('[data-slot="card-description"]')
    // data-collapsed drives the CSS that pins the button into the title
    // row instead of an orphan line under the title.
    expect(desc?.getAttribute('data-collapsed')).toBe('true')
    expect(screen.getByRole('button', { name: 'About this page' })).toBeTruthy()
    // Text remains available to screen readers.
    expect(desc?.textContent).toContain('manual channels')
  })

  it('keeps short data descriptions visible', () => {
    const { container } = render(
      <Card>
        <CardHeader>
          <CardTitle>Orders</CardTitle>
          <CardDescription>Last 30 days</CardDescription>
        </CardHeader>
      </Card>
    )
    const desc = container.querySelector('[data-slot="card-description"]')
    expect(desc?.getAttribute('data-collapsed')).toBeNull()
    expect(screen.getByText('Last 30 days')).toBeTruthy()
  })
})
