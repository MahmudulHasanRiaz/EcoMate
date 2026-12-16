import { describe, expect, it } from 'vitest'
import { useInboxChannelFilter } from './channel-filter-store'

describe('inbox channel filter store', () => {
  it('defaults to All and shares one value', () => {
    expect(useInboxChannelFilter.getState().channel).toBe('')
    useInboxChannelFilter.getState().setChannel('MESSENGER')
    expect(useInboxChannelFilter.getState().channel).toBe('MESSENGER')
    useInboxChannelFilter.getState().setChannel('')
    expect(useInboxChannelFilter.getState().channel).toBe('')
  })
})
