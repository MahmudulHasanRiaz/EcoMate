import { useCallback, useEffect, useState } from 'react'

type InboxHistoryState = { inboxConversation?: string | null }

/**
 * Conversation selection synced with browser history.
 *
 * Opening a conversation pushes a history entry, so the phone/browser
 * Back button returns to the conversation list instead of leaving the
 * inbox for whatever route came before it (the dashboard). Forward
 * re-opens the conversation. The in-app back arrow uses the same
 * history entry when it is ours, so both paths stay consistent.
 */
export function useInboxSelection() {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const state = event.state as InboxHistoryState | null
      setSelectedId(state?.inboxConversation ?? null)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const select = useCallback(
    (id: string | null) => {
      if (id && id !== selectedId) {
        window.history.pushState(
          { inboxConversation: id } satisfies InboxHistoryState,
          '',
        )
      }
      setSelectedId(id)
    },
    [selectedId],
  )

  const back = useCallback(() => {
    const state = window.history.state as InboxHistoryState | null
    if (state?.inboxConversation && state.inboxConversation === selectedId) {
      window.history.back()
    } else {
      setSelectedId(null)
    }
  }, [selectedId])

  return { selectedId, select, back }
}
