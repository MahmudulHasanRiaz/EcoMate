import { describe, expect, it } from 'vitest'
import { cleanMediaName, mediaDisplayName } from './api'

describe('media display name (no raw UUID filenames)', () => {
  it('strips UUID-only filenames to the generic label', () => {
    expect(mediaDisplayName({ filename: '3f2a1b4c-1234-4abc-9def-0123456789ab.jpg' })).toBe('Image')
    expect(mediaDisplayName({ filename: 'uploads/3f2a1b4c-1234-4abc-9def-0123456789ab.png' })).toBe('Image')
    expect(mediaDisplayName({ filename: '3f2a1b4c-1234-4abc-9def-0123456789ab', alt: '3f2a1b4c-1234-4abc-9def-0123456789ab' })).toBe('Image')
  })

  it('keeps the human part of prefixed names and real alt text', () => {
    expect(mediaDisplayName({ filename: '3f2a1b4c-1234-4abc-9def-0123456789ab-photo.jpg' })).toBe('photo.jpg')
    expect(mediaDisplayName({ filename: 'banner.png' })).toBe('banner.png')
    expect(cleanMediaName('https://cdn.example.com/a/b%20c.jpg?v=2')).toBe('b c.jpg')
    expect(cleanMediaName('0123456789abcdef0123456789abcdef.jpg')).toBe('')
  })
})
