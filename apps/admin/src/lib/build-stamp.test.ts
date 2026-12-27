import { describe, expect, it } from 'vitest'
import { applyBuildStamp, formatBuildStamp } from './build-stamp'

describe('build stamp', () => {
  it('shortens the sha and keeps the build time', () => {
    expect(
      formatBuildStamp({ sha: '2fc545613acf', builtAt: '2026-12-27T16:00:00.000Z' }),
    ).toBe('2fc5456 · 2026-12-27T16:00:00.000Z')
  })
  it('falls back to dev without a sha', () => {
    expect(formatBuildStamp({ sha: '', builtAt: '' })).toBe('dev')
    expect(formatBuildStamp({ sha: 'dev', builtAt: '' })).toBe('dev')
  })
  it('publishes the stamp on the document', () => {
    const stamp = applyBuildStamp()
    expect(document.documentElement.dataset.build).toBe(stamp)
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="build"]')?.content,
    ).toBe(stamp)
  })
})
