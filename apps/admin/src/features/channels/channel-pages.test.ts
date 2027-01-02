/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest'
import channelPagesSource from './channel-pages.tsx?raw'
import { cleanChannelText, fmtDate, fmtDateTime } from './channel-pages'

describe('Sales Channels date formats', () => {
  it('renders instants in en-GB Asia/Dhaka', () => {
    expect(fmtDateTime('2026-12-04T00:29:00.000Z')).toBe('04 Dec 2026, 6:29 am GMT+6')
    expect(fmtDateTime(null)).toBe('—')
    expect(fmtDateTime('not-a-date')).toBe('—')
  })

  it('renders calendar days without a fake midnight time', () => {
    expect(fmtDate('2026-12-04')).toBe('04 Dec 2026')
    expect(fmtDate('2026-12-04T00:00:00+06:00')).toBe('04 Dec 2026')
    expect(fmtDate('')).toBe('—')
  })

  it('normalizes dates embedded in backend text to the same formats', () => {
    expect(cleanChannelText('Last heartbeat 04/12/2026, 06:29:58')).toBe(
      'Last heartbeat 04 Dec 2026, 6:29 am GMT+6',
    )
    expect(cleanChannelText('Failed at 2026-12-04T00:29:00.000Z, retry 2026-12-05')).toBe(
      'Failed at 04 Dec 2026, 6:29 am GMT+6, retry 05 Dec 2026',
    )
    expect(cleanChannelText('No dates here')).toBe('No dates here')
  })
})

describe('Sales Channels overview store-list gate', () => {
  it('only fetches GET /stores when admin_stores is held (no 403 toast otherwise)', () => {
    const overview = channelPagesSource.slice(
      channelPagesSource.indexOf('export function ChannelsOverviewPage'),
      channelPagesSource.indexOf('function EntityPage'),
    )
    expect(overview).toContain("hasFeature('admin_stores')")
    expect(overview).toContain('useStores(hasExternal)')
    expect(overview).not.toContain('useStores()')
  })
})
