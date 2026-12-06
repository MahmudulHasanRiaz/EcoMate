import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarProvider,
} from './sidebar'

describe('Sidebar small-height structure', () => {
  it('uses dynamic viewport height with one scrolling nav region', async () => {
    const screen = await render(
      <SidebarProvider>
        {/* collapsible='none' renders the always-visible sidebar structure
            deterministically at any test viewport; the default offcanvas
            sidebar becomes a closed mobile Sheet below 768px, so the
            container/content nodes do not exist to assert on. */}
        <Sidebar collapsible='none'>
          <SidebarHeader>Workspace</SidebarHeader>
          <SidebarContent>
            {Array.from({ length: 40 }, (_, i) => (
              <div key={i}>Menu item {i + 1}</div>
            ))}
          </SidebarContent>
          <SidebarFooter>Footer action</SidebarFooter>
        </Sidebar>
      </SidebarProvider>
    )

    const wrapper = screen.container.querySelector(
      "[data-slot='sidebar-wrapper']"
    )
    expect(wrapper?.className).toContain('min-h-dvh')

    const container = screen.container.querySelector("[data-slot='sidebar']")
    expect(container).not.toBeNull()
    expect(container?.className).toContain('h-dvh')
    expect(container?.className).toContain('max-h-dvh')

    const content = screen.container.querySelector(
      "[data-slot='sidebar-content']"
    )
    expect(content?.className).toContain('min-h-0')
    expect(content?.className).toContain('flex-1')
    expect(content?.className).toContain('overflow-y-auto')
    expect(content?.className).toContain('touch-pan-y')
    expect(content?.className).toContain('safe-area-inset-bottom')

    const header = screen.container.querySelector(
      "[data-slot='sidebar-header']"
    )
    const footer = screen.container.querySelector(
      "[data-slot='sidebar-footer']"
    )
    expect(header?.className).toContain('shrink-0')
    expect(footer?.className).toContain('shrink-0')
    expect(footer?.className).toContain('safe-area-inset-bottom')
  })
})
