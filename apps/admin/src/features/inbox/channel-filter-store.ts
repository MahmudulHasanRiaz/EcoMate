import { create } from 'zustand'
import type { InboxChannel } from './api'

/**
 * Single source for the Unified Inbox platform filter, shared by the
 * app-sidebar platform list and the conversation list (Filters popover
 * channel select + chip). Default '' = All platforms. Not persisted:
 * every fresh admin load starts on All (Boss 2026-12-16).
 */
interface InboxChannelFilterStore {
  channel: InboxChannel | ''
  setChannel: (channel: InboxChannel | '') => void
  /** Phase 7 source EcoMate Website ('' = all). */
  websiteId: string
  setWebsiteId: (websiteId: string) => void
}

export const useInboxChannelFilter = create<InboxChannelFilterStore>(
  (set) => ({
    channel: '',
    setChannel: (channel) => set({ channel }),
    websiteId: '',
    setWebsiteId: (websiteId) => set({ websiteId }),
  }),
)
