import { describe, expect, it } from 'vitest'
import { BACKUP_STALE_AFTER_MS, isStaleBackup } from './api'

describe('isStaleBackup', () => {
  const now = Date.parse('2026-12-27T00:00:00Z')

  it('flags a backup stuck running since 19 Dec', () => {
    expect(
      isStaleBackup({ status: 'running', createdAt: '2026-12-19T00:00:00Z' }, now),
    ).toBe(true)
  })

  it('does not flag fresh active or finished backups', () => {
    expect(
      isStaleBackup(
        { status: 'running', createdAt: new Date(now - BACKUP_STALE_AFTER_MS + 1000).toISOString() },
        now,
      ),
    ).toBe(false)
    expect(
      isStaleBackup({ status: 'completed', createdAt: '2026-12-19T00:00:00Z' }, now),
    ).toBe(false)
    expect(
      isStaleBackup({ status: 'failed', createdAt: '2026-12-19T00:00:00Z' }, now),
    ).toBe(false)
  })
})
