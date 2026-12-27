import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render } from 'vitest-browser-react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HomepageSettings } from './homepage-settings'
import { systemSettingsApi } from '../storage-api'

vi.mock('../storage-api', () => ({
  systemSettingsApi: { getAll: vi.fn(), set: vi.fn() },
}))
vi.mock('@/lib/api-client', () => ({
  apiClient: { get: vi.fn().mockResolvedValue({ data: [] }) },
}))
vi.mock('@/components/unsaved-changes-guard', () => ({
  UnsavedChangesGuard: () => null,
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

function wrap() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
}

describe('HomepageSettings dirty state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(systemSettingsApi.getAll).mockResolvedValue({
      data: { homepage_sections: '[]' },
    } as any)
  })

  it('add then delete a draft returns to saved (no Unsaved trap), Discard restores', async () => {
    const Wrapper = wrap()
    const { getByText, getByRole } = await render(
      <Wrapper>
        <HomepageSettings />
      </Wrapper>,
    )
    await expect.element(getByText('All changes are saved.')).toBeInTheDocument()
    await getByText('Add Your First Section').click()
    await expect.element(getByText('You have unsaved changes.')).toBeInTheDocument()
    await expect.element(getByText('Discard')).toBeInTheDocument()
    // Delete the draft (trash icon button in the card header).
    const buttons = document.querySelectorAll('button')
    const trash = [...buttons].find((b) => b.querySelector('.lucide-trash-2'))
    expect(trash).toBeTruthy()
    ;(trash as HTMLButtonElement).click()
    await expect.element(getByText('All changes are saved.')).toBeInTheDocument()

    // Discard path: add again, then Discard restores the saved empty list.
    await getByText('Add Your First Section').click()
    await expect.element(getByText('You have unsaved changes.')).toBeInTheDocument()
    await getByRole('button', { name: 'Discard' }).click()
    await expect.element(getByText('All changes are saved.')).toBeInTheDocument()
    expect(systemSettingsApi.set).not.toHaveBeenCalled()
  })
})
