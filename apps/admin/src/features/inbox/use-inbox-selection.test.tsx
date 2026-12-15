import { describe, expect, it } from 'vitest'
import { renderHook } from 'vitest-browser-react'
import { useInboxSelection } from './use-inbox-selection'

describe('useInboxSelection', () => {
  it('browser Back returns to the list, Forward re-opens', async () => {
    const { result, act } = await renderHook(() => useInboxSelection())
    expect(result.current.selectedId).toBeNull()

    await act(() => result.current.select('conv-1'))
    expect(result.current.selectedId).toBe('conv-1')
    expect(window.history.state).toMatchObject({
      inboxConversation: 'conv-1',
    })

    await act(async () => {
      window.history.back()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(result.current.selectedId).toBeNull()

    await act(async () => {
      window.history.forward()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(result.current.selectedId).toBe('conv-1')

    await act(async () => {
      result.current.back()
      await new Promise((r) => setTimeout(r, 50))
    })
    expect(result.current.selectedId).toBeNull()
  })
})
