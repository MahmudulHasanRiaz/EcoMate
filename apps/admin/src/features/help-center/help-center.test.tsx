import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'

// Layout chrome is irrelevant to these assertions and pulls in the shell
// (theme provider, router location, auth store).
vi.mock('@/components/layout/header', () => ({ Header: () => null }))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))

import { HelpCenterPage } from './index'

describe('HelpCenterPage (Shopify connect tutorial)', () => {
  // Help Center is fully English (one language per page rule) — these
  // assertions lock the translated chrome + tutorial headings.
  it('renders the Shopify tutorial section with its key step headings and labels', async () => {
    const ui = await render(<HelpCenterPage />)
    await expect
      .element(ui.getByText('How to connect your Shopify store', { exact: true }))
      .toBeInTheDocument()
    await expect.element(ui.getByText('Before you start', { exact: true })).toBeInTheDocument()
    await expect
      .element(ui.getByText('Start the connection from EcoMate', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Approve on Shopify', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('WooCommerce store', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Manual connect (fallback)', { exact: true }))
      .toBeInTheDocument()
    await expect.element(ui.getByText('Run Test Connection', { exact: true })).toBeInTheDocument()
    await expect
      .element(ui.getByText('After connecting', { exact: true }))
      .toBeInTheDocument()
    await expect.element(ui.getByText('If something goes wrong', { exact: true })).toBeInTheDocument()
  })

  it('keeps the token-vs-secret warning in the manual fallback', async () => {
    const ui = await render(<HelpCenterPage />)
    await expect
      .element(
        ui.getByText(/do NOT paste the\s+Admin API access token\s+in place of the\s+Client Secret/),
      )
      .toBeInTheDocument()
  })

  it('collapses and re-opens the tutorial section', async () => {
    const ui = await render(<HelpCenterPage />)
    const toggle = ui.getByRole('button', { name: /How to connect your Shopify store/ })
    await expect.element(ui.getByText('Before you start', { exact: true })).toBeInTheDocument()
    await userEvent.click(toggle)
    await expect.element(ui.getByText('Before you start', { exact: true })).not.toBeInTheDocument()
    await userEvent.click(toggle)
    await expect.element(ui.getByText('Before you start', { exact: true })).toBeInTheDocument()
  })
})
