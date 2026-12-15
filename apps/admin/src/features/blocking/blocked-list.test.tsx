import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'

vi.mock('./hooks', () => ({
  useBlockedEntries: () => ({ data: [], isLoading: false }),
  useBlockEntryMutations: () => ({
    create: { mutate: vi.fn(), isPending: false },
    unblock: { mutate: vi.fn(), isPending: false },
    whitelist: { mutate: vi.fn(), isPending: false },
  }),
}))
vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/layout/main', () => ({
  Main: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <main className={className}>{children}</main>
  ),
}))

import { BlockedListPage } from './blocked-list'
import { LanguageProvider } from '@/lib/language'

describe('BlockedListPage Bangla + responsive (Boss screenshot 2026-12-15)', () => {
  beforeEach(() => {
    localStorage.setItem('ecomate-admin-language', 'bn')
  })

  it('renders the whole page in Bangla, no English title/tabs/headers', async () => {
    const screen = await render(
      <LanguageProvider>
        <BlockedListPage />
      </LanguageProvider>,
    )
    await expect.element(screen.getByRole('heading', { name: 'ব্লক করা আইটেম' })).toBeVisible()
    await expect.element(screen.getByRole('button', { name: 'হোয়াইটলিস্ট করা' })).toBeVisible()
    await expect.element(screen.getByPlaceholder('আইপি বা ফোন খুঁজুন…')).toBeVisible()
    await expect.element(screen.getByText('ব্লকের টাইপ')).toBeVisible()
    await expect.element(screen.getByText('ব্লক করার সময়')).toBeVisible()
    await expect.element(screen.getByText('কোনো ব্লক করা আইটেম পাওয়া যায়নি')).toBeVisible()
    expect(document.body.textContent).not.toContain('Blocked Items')
    expect(document.body.textContent).not.toContain('Whitelisted')
  })

  it('keeps search shrinkable and tabs scrollable so nothing cuts off on phones', async () => {
    const screen = await render(
      <LanguageProvider>
        <BlockedListPage />
      </LanguageProvider>,
    )
    const search = screen.getByPlaceholder('আইপি বা ফোন খুঁজুন…').element()
    expect(search.className).toContain('w-full')
    expect(search.className).not.toContain('w-64')
    const tab = screen.getByRole('button', { name: 'হোয়াইটলিস্ট করা' }).element()
    expect(tab.className).toContain('shrink-0')
    expect(tab.parentElement?.className).toContain('overflow-x-auto')
  })
})
