import { describe, expect, it } from 'vitest'
import {
  showWebsiteFilter, visibleWebsites, websiteFilterParam,
} from './website-filter-logic'
import type { EcoMateWebsite } from './api'

const w = (id: string, status: EcoMateWebsite['status']): EcoMateWebsite => ({
  id, slug: id, name: id, status, isDefault: false,
  templateId: 'classic', templateVersion: null, sortOrder: 0,
  domain: null, domains: [],
})

describe('website filter gating', () => {
  it('hidden for zero/one website, shown for two', () => {
    expect(showWebsiteFilter(undefined)).toBe(false)
    expect(showWebsiteFilter([])).toBe(false)
    expect(showWebsiteFilter([w('a', 'ACTIVE')])).toBe(false)
    expect(showWebsiteFilter([w('a', 'ACTIVE'), w('b', 'ACTIVE')])).toBe(true)
  })
  it('deleted websites do not count', () => {
    expect(visibleWebsites([w('a', 'ACTIVE'), w('b', 'DELETED')])).toHaveLength(1)
    expect(showWebsiteFilter([w('a', 'ACTIVE'), w('b', 'DELETED')])).toBe(false)
  })
  it('all/empty sends no websiteId param', () => {
    expect(websiteFilterParam('')).toBeUndefined()
    expect(websiteFilterParam('all')).toBeUndefined()
    expect(websiteFilterParam('w-1')).toBe('w-1')
  })
})
