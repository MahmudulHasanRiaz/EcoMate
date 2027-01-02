import { describe, expect, it } from 'vitest'
import {
  CHOOSE_WEBSITE_THEME_LABEL, canApplyTheme, filterThemeLibrary,
  sortThemeLibrary, themeLibraryNiches, updatePolicy,
  websiteThemesOnly, type LibraryTheme,
} from './theme-library-logic'

const tpl = (patch: Partial<LibraryTheme>): LibraryTheme => ({
  templateId: 'classic', version: '1.0.0',
  name: { en: 'Classic', bn: 'ক্লাসিক' }, niche: 'fashion',
  palette: { primary: '#1446CB', accent: '#E77250', text: '#0a0a0a', bg: '#FFFFFF' },
  radiusPx: 4, density: 'comfortable', fontFamily: 'Anek Bangla',
  previewRequired: true, checkoutVariant: null,
  relation: 'switch', updatePolicy: 'manual-major', needsConfirm: true,
  ...patch,
})

describe('updatePolicy (patch auto / minor notice / major never auto)', () => {
  it('classifies version jumps', () => {
    expect(updatePolicy('1.0.0', '1.0.0')).toBe('none')
    expect(updatePolicy('1.0.0', '1.0.1')).toBe('auto-patch')
    expect(updatePolicy('1.0.0', '1.1.0')).toBe('notice-minor')
    expect(updatePolicy('1.0.0', '2.0.0')).toBe('manual-major')
    expect(updatePolicy('2.0.0', '1.0.0')).toBe('none')
    expect(updatePolicy('x', '1.0.0')).toBe('manual-major')
  })
})

describe('theme library ordering + filter', () => {
  const current = tpl({ relation: 'current', updatePolicy: 'none', needsConfirm: false })
  const essential = tpl({
    templateId: 'essential', name: { en: 'Essential', bn: 'এসেনশিয়াল' },
    niche: 'general',
  })
  it('current first, search matches BN/EN/niche', () => {
    expect(sortThemeLibrary([essential, current])[0]).toBe(current)
    expect(filterThemeLibrary([current, essential], 'এসেন', '')).toEqual([essential])
    expect(filterThemeLibrary([current, essential], '', 'fashion')).toEqual([current])
    expect(themeLibraryNiches([current, essential])).toEqual(['fashion', 'general'])
  })
})

describe('library separation (website only)', () => {
  it('landing templates never show in the website theme library', () => {
    const gur = tpl({
      templateId: 'gur', kind: 'landing', niche: 'food',
      name: { en: 'Gur Lover', bn: 'গুড় লাভার' },
    })
    const staleGur = tpl({ templateId: 'gur', niche: 'food' })
    const food = tpl({ templateId: 'food', kind: 'website', niche: 'food' })
    expect(websiteThemesOnly([gur, staleGur, food])).toEqual([food])
    expect(filterThemeLibrary([gur, food], 'gur', '')).toEqual([])
    expect(filterThemeLibrary([gur, food], '', 'food')).toEqual([food])
    expect(themeLibraryNiches([gur])).toEqual([])
  })
})

describe('preview mandatory before apply', () => {
  const essential = tpl({ templateId: 'essential' })
  it('no preview, no apply; wrong preview, no apply', () => {
    expect(canApplyTheme({
      theme: essential, previewedKey: null, confirmed: true, busy: false,
    })).toBe(false)
    expect(canApplyTheme({
      theme: essential, previewedKey: 'classic@1.0.0', confirmed: true, busy: false,
    })).toBe(false)
  })
  it('switch/major needs confirm after preview', () => {
    expect(canApplyTheme({
      theme: essential, previewedKey: 'essential@1.0.0', confirmed: false, busy: false,
    })).toBe(false)
    expect(canApplyTheme({
      theme: essential, previewedKey: 'essential@1.0.0', confirmed: true, busy: false,
    })).toBe(true)
  })
  it('patch applies straight from preview; current never applies', () => {
    const patch = tpl({
      relation: 'update', updatePolicy: 'auto-patch', needsConfirm: false, version: '1.0.1',
    })
    expect(canApplyTheme({
      theme: patch, previewedKey: 'classic@1.0.1', confirmed: false, busy: false,
    })).toBe(true)
    const current = tpl({ relation: 'current', updatePolicy: 'none', needsConfirm: false })
    expect(canApplyTheme({
      theme: current, previewedKey: 'classic@1.0.0', confirmed: true, busy: false,
    })).toBe(false)
  })
})

describe('naming contract (website = theme, landing = template)', () => {
  it('website library says Choose theme, never template', () => {
    expect(CHOOSE_WEBSITE_THEME_LABEL.en).toBe('Choose theme')
    expect(CHOOSE_WEBSITE_THEME_LABEL.en.toLowerCase())
      .not.toContain('template')
  })
})
