import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import theme from '../../styles/theme.css?raw'
import indexCss from '../../styles/index.css?raw'

// Lane B 2026-12-27: 360px + modern-token systemic guards. These pin the
// shared-layer fixes so a primitive refresh cannot silently regress them.
describe('360px shell primitives', () => {
  it('tabs list scrolls within the viewport instead of overflowing', () => {
    const { container } = render(
      <Tabs defaultValue='a'>
        <TabsList>
          <TabsTrigger value='a'>Orders</TabsTrigger>
          <TabsTrigger value='b'>Returns</TabsTrigger>
        </TabsList>
      </Tabs>
    )
    const list = container.querySelector('[data-slot="tabs-list"]')
    expect(list?.className).toContain('max-w-full')
    expect(list?.className).toContain('overflow-x-auto')
    const trigger = container.querySelector('[data-slot="tabs-trigger"]')
    expect(trigger?.className).toContain('shrink-0')
  })

  it('card padding is compact on mobile, roomy from sm', () => {
    const { container } = render(
      <Card>
        <CardHeader>Title</CardHeader>
        <CardContent>Body</CardContent>
      </Card>
    )
    expect(
      container.querySelector('[data-slot="card-header"]')?.className
    ).toContain('px-4')
    expect(
      container.querySelector('[data-slot="card-content"]')?.className
    ).toContain('px-4')
  })

  it('native controls follow the theme (color-scheme + accent-color)', () => {
    expect(theme).toContain('color-scheme: light')
    expect(theme).toContain('color-scheme: dark')
    expect(indexCss).toContain('accent-color: var(--primary)')
    expect(indexCss).toContain('select:not([multiple]):not([size])')
  })

  it('radius scale stays capped at 4px / 6px dialogs', () => {
    expect(theme).toContain('--radius-lg: 4px')
    expect(theme).toContain('--radius-xl: 6px')
    expect(theme).not.toMatch(/--radius-(lg|xl|2xl): (8|10|12)px/)
  })
})
