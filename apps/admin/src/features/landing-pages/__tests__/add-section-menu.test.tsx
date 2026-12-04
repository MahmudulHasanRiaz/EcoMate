/**
 * Add Section menu: must portal out of the editor dialog's scroll
 * container (the old absolutely positioned menu was clipped by it) and
 * use Lucide icons, never emoji.
 */
import { describe, it, expect, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SidebarProvider } from '@/components/ui/sidebar'
import { LandingPages } from '../index'

vi.mock('../api', () => ({
  landingPagesApi: {
    list: vi.fn().mockResolvedValue({ data: { data: [], meta: { totalPages: 1 } } }),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    publish: vi.fn(),
    unpublish: vi.fn(),
  },
}))

vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/media-picker', () => ({ MediaPicker: () => null }))

describe('Add Section menu', () => {
  it('portals out of the dialog, lists every section with an svg icon and no emoji', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = await render(
      <QueryClientProvider client={client}>
        <SidebarProvider>
          <LandingPages />
        </SidebarProvider>
      </QueryClientProvider>,
    )
    await userEvent.click(ui.getByRole('button', { name: 'Add Landing Page' }))
    await userEvent.click(ui.getByRole('tab', { name: 'Content' }))
    await userEvent.click(ui.getByRole('button', { name: 'Add Section' }))

    const menu = document.querySelector("[role='menu']")
    expect(menu).not.toBeNull()
    // Portalled to <body>: not a descendant of the dialog (whose
    // overflow-hidden + inner overflow-y-auto clipped the old menu).
    expect(menu!.closest("[data-slot='dialog-content']")).toBeNull()
    const items = menu!.querySelectorAll("[role='menuitem']")
    expect(items.length).toBe(12)
    items.forEach((item) => expect(item.querySelector('svg')).not.toBeNull())
    expect(menu!.textContent).not.toMatch(/\p{Extended_Pictographic}/u)

    await userEvent.click(ui.getByRole('menuitem', { name: 'Hero Banner' }))
    await expect.element(ui.getByText('Template Sections (1)')).toBeInTheDocument()
  })
})
