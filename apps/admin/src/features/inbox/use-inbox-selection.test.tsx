import { describe, expect, it, vi } from 'vitest'
import { renderHook } from 'vitest-browser-react'
import { useInboxSelection } from './use-inbox-selection'

describe('useInboxSelection', () => {
  it('browser Back returns to the list, Forward re-opens', async () => {
    // Deterministic baseline: the shared test-browser history may carry
    // entries (incl. a stale inboxConversation) from earlier files/runs,
    // so Back must land on an entry this test owns, not whatever preceded.
    window.history.pushState(null, '')
    const { result, act } = await renderHook(() => useInboxSelection())
    expect(result.current.selectedId).toBeNull()

    await act(() => result.current.select('conv-1'))
    expect(result.current.selectedId).toBe('conv-1')
    expect(window.history.state).toMatchObject({
      inboxConversation: 'conv-1',
    })

    // popstate is async browser navigation — wait for the state, never a
    // fixed sleep (50ms lost under full-suite load: Back had not landed).
    await act(async () => {
      window.history.back()
      await vi.waitFor(() => expect(result.current.selectedId).toBeNull())
    })

    await act(async () => {
      window.history.forward()
      await vi.waitFor(() => expect(result.current.selectedId).toBe('conv-1'))
    })

    await act(async () => {
      result.current.back()
      await vi.waitFor(() => expect(result.current.selectedId).toBeNull())
    })
  })
})
