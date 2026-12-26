import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { userEvent } from 'vitest/browser'
import { LanguageProvider } from '@/lib/language'
import { HELP_TOPICS } from './help-content'
import { HelpCenterPage, TopicVideo } from './index'

// Layout chrome is irrelevant to these assertions and pulls in the shell
// (theme provider, router location, auth store).
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/profile-dropdown', () => ({
  ProfileDropdown: () => null,
}))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string
    children?: React.ReactNode
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  localStorage.removeItem('ecomate-admin-language')
  window.history.replaceState(null, '', window.location.pathname)
})

function renderPage() {
  return render(
    <LanguageProvider>
      <HelpCenterPage />
    </LanguageProvider>
  )
}

describe('HelpCenterPage browse + search', () => {
  it('shows categories with counts and all topics', async () => {
    const ui = await renderPage()
    await expect
      .element(ui.getByText('Help & Tutorial', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Orders & Dispatch', { exact: true }).first())
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Billing & Plan', { exact: true }).first())
      .toBeInTheDocument()
    await expect
      .element(
        ui.getByText(`${HELP_TOPICS.length} topics`, { exact: true }).first()
      )
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Create coupons and discounts', { exact: true }))
      .toBeInTheDocument()
  })

  it('searches in English and in Bangla from the English panel', async () => {
    const ui = await renderPage()
    const search = ui.getByPlaceholder(/Search help/)
    await userEvent.fill(search, 'coupon')
    await expect
      .element(ui.getByText('Create coupons and discounts', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Run payroll', { exact: true }))
      .not.toBeInTheDocument()

    await userEvent.fill(search, 'কুরিয়ার')
    await expect
      .element(ui.getByText('Match courier settlement', { exact: true }))
      .toBeInTheDocument()

    await userEvent.fill(search, 'zzzzqqqq')
    await expect
      .element(
        ui.getByText('Nothing found. Try another word.', { exact: true })
      )
      .toBeInTheDocument()
  })

  it('filters by category', async () => {
    const ui = await renderPage()
    await userEvent.click(
      ui.getByRole('button', { name: /HR & People/ }).first()
    )
    await expect
      .element(ui.getByText('Run payroll', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Create coupons and discounts', { exact: true }))
      .not.toBeInTheDocument()
  })
})

describe('HelpCenterPage topic detail', () => {
  it('opens a topic with steps, Open-screen deep link, related topics and ?topic= sync', async () => {
    const ui = await renderPage()
    await userEvent.click(
      ui.getByRole('button', { name: /Create coupons and discounts/ })
    )
    await expect
      .element(ui.getByText(/Create a coupon: code, percent or fixed amount/))
      .toBeInTheDocument()
    const open = ui.getByRole('link', { name: /Open screen/ })
    await expect.element(open).toBeInTheDocument()
    expect(open.element().getAttribute('href')).toBe('/op/coupons')
    await expect
      .element(ui.getByText('Related topics', { exact: true }))
      .toBeInTheDocument()
    expect(window.location.search).toContain('topic=coupons')

    // No videoUrl on any topic yet → no player anywhere (absent = hidden).
    expect(ui.container.querySelector('iframe')).toBeNull()
    expect(ui.container.querySelector('video')).toBeNull()

    await userEvent.click(ui.getByRole('button', { name: /All help/ }))
    await expect
      .element(ui.getByText('Create coupons and discounts', { exact: true }))
      .toBeInTheDocument()
    expect(window.location.search).not.toContain('topic=')
  })

  it('keeps the full Shopify tutorial inside its topic (English)', async () => {
    const ui = await renderPage()
    await userEvent.fill(ui.getByPlaceholder(/Search help/), 'shopify')
    await userEvent.click(
      ui.getByRole('button', { name: /How to connect your Shopify store/ })
    )
    for (const heading of [
      'Before you start',
      'Start the connection from EcoMate',
      'Approve on Shopify',
      'WooCommerce store',
      'Manual connect (fallback)',
      'Run Test Connection',
      'After connecting',
      'If something goes wrong',
    ]) {
      await expect
        .element(ui.getByText(heading, { exact: true }))
        .toBeInTheDocument()
    }
    await expect
      .element(
        ui.getByText(
          /do NOT paste the\s+Admin API access token\s+in place of the\s+Client Secret/
        )
      )
      .toBeInTheDocument()
    const open = ui.getByRole('link', { name: /Open screen/ })
    expect(open.element().getAttribute('href')).toBe('/op/channels/stores')
  })
})

describe('HelpCenterPage Bangla mode', () => {
  it('renders fully in Bangla, including topic steps', async () => {
    localStorage.setItem('ecomate-admin-language', 'bn')
    const ui = await renderPage()
    await expect
      .element(ui.getByText('হেল্প ও টিউটোরিয়াল', { exact: true }))
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('অর্ডার ও ডিসপ্যাচ', { exact: true }).first())
      .toBeInTheDocument()
    await expect
      .element(ui.getByText('Create coupons and discounts', { exact: true }))
      .not.toBeInTheDocument()

    await userEvent.click(
      ui.getByRole('button', { name: /কুপন আর ডিসকাউন্ট তৈরি করুন/ })
    )
    await expect
      .element(ui.getByText(/কুপন তৈরি করুন: কোড, শতাংশ বা নির্দিষ্ট টাকা/))
      .toBeInTheDocument()
    await expect
      .element(ui.getByRole('link', { name: /স্ক্রিন খুলুন/ }))
      .toBeInTheDocument()
    // English-only Shopify long-form must not leak into Bangla mode.
    expect(ui.container.textContent).not.toContain('Before you start')
  })
})

describe('TopicVideo slot', () => {
  const base = HELP_TOPICS[0]

  it('renders nothing without a videoUrl', async () => {
    const ui = await render(
      <TopicVideo topic={{ ...base, videoUrl: undefined }} lang='en' />
    )
    expect(ui.container.querySelector('iframe')).toBeNull()
    expect(ui.container.querySelector('video')).toBeNull()
  })

  it('embeds YouTube and plays direct files', async () => {
    const yt = await render(
      <TopicVideo
        topic={{
          ...base,
          videoUrl: 'https://www.youtube.com/watch?v=abc123XYZ_-',
        }}
        lang='en'
      />
    )
    expect(yt.container.querySelector('iframe')?.getAttribute('src')).toBe(
      'https://www.youtube-nocookie.com/embed/abc123XYZ_-'
    )

    const file = await render(
      <TopicVideo
        topic={{ ...base, videoUrl: 'https://example.com/a.mp4' }}
        lang='bn'
      />
    )
    expect(file.container.querySelector('video')?.getAttribute('src')).toBe(
      'https://example.com/a.mp4'
    )
  })
})
