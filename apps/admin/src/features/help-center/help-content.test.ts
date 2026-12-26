import { describe, expect, it } from 'vitest'
// `?raw` (Vite) instead of node:fs — these tests run in the browser runner.
import routeTreeSource from '../../routeTree.gen.ts?raw'
import {
  HELP_CATEGORIES,
  HELP_TOPICS,
  getVideoEmbedUrl,
  searchHelpTopics,
} from './help-content'
import { HELP_ICONS } from './help-icons'

const BN_SCRIPT = /[\u0980-\u09FF]/

describe('help content integrity', () => {
  it('has 45–60 topics across the menu-mirroring categories', () => {
    expect(HELP_TOPICS.length).toBeGreaterThanOrEqual(45)
    expect(HELP_TOPICS.length).toBeLessThanOrEqual(60)
    for (const category of HELP_CATEGORIES) {
      expect(
        HELP_TOPICS.some((t) => t.categoryId === category.id),
        `category ${category.id} has no topics`
      ).toBe(true)
    }
  })

  it('topic and category ids are unique', () => {
    expect(new Set(HELP_TOPICS.map((t) => t.id)).size).toBe(HELP_TOPICS.length)
    expect(new Set(HELP_CATEGORIES.map((c) => c.id)).size).toBe(
      HELP_CATEGORIES.length
    )
  })

  it('every topic is complete in English AND Bangla', () => {
    for (const topic of HELP_TOPICS) {
      for (const lang of ['en', 'bn'] as const) {
        expect(topic.title[lang].trim(), `${topic.id} title.${lang}`).not.toBe(
          ''
        )
        expect(
          topic.summary[lang].trim(),
          `${topic.id} summary.${lang}`
        ).not.toBe('')
        expect(
          topic.keywords[lang].length,
          `${topic.id} keywords.${lang}`
        ).toBeGreaterThan(0)
        expect(
          topic.steps[lang].length,
          `${topic.id} steps.${lang}`
        ).toBeGreaterThanOrEqual(3)
        expect(
          topic.steps[lang].length,
          `${topic.id} steps.${lang}`
        ).toBeLessThanOrEqual(6)
        for (const step of topic.steps[lang]) {
          expect(step.trim(), `${topic.id} empty step`).not.toBe('')
        }
      }
      // Bangla is real Bangla script, not copied English.
      expect(
        BN_SCRIPT.test(topic.title.bn),
        `${topic.id} bn title script`
      ).toBe(true)
      expect(
        BN_SCRIPT.test(topic.steps.bn[0]),
        `${topic.id} bn step script`
      ).toBe(true)
      expect(topic.title.bn).not.toBe(topic.title.en)
      // EN and BN step counts match, so neither language is a stub.
      expect(topic.steps.bn.length, `${topic.id} step parity`).toBe(
        topic.steps.en.length
      )
    }
    for (const category of HELP_CATEGORIES) {
      expect(category.title.en.trim()).not.toBe('')
      expect(BN_SCRIPT.test(category.title.bn)).toBe(true)
      expect(category.summary.en.trim()).not.toBe('')
      expect(BN_SCRIPT.test(category.summary.bn)).toBe(true)
    }
  })

  it('every topic points at a real category, icon and admin route', () => {
    const categoryIds = new Set(HELP_CATEGORIES.map((c) => c.id))
    for (const topic of HELP_TOPICS) {
      expect(categoryIds.has(topic.categoryId), `${topic.id} category`).toBe(
        true
      )
      expect(
        HELP_ICONS[topic.icon],
        `${topic.id} icon ${topic.icon}`
      ).toBeTruthy()
      expect(topic.route.startsWith('/'), `${topic.id} route`).toBe(true)
      // Route must exist in the generated route tree (exact or index form).
      const inTree =
        routeTreeSource.includes(`'${topic.route}'`) ||
        routeTreeSource.includes(`'${topic.route}/'`)
      expect(inTree, `${topic.id} route ${topic.route} not in routeTree`).toBe(
        true
      )
    }
    for (const category of HELP_CATEGORIES) {
      expect(
        HELP_ICONS[category.icon],
        `category icon ${category.icon}`
      ).toBeTruthy()
    }
  })

  it('videoUrl is absent or an https URL (absent = hidden player)', () => {
    for (const topic of HELP_TOPICS) {
      if (topic.videoUrl !== undefined) {
        expect(topic.videoUrl, topic.id).toMatch(/^https:\/\//)
      }
    }
  })

  it('keeps the Shopify tutorial as a topic', () => {
    const shopify = HELP_TOPICS.find((t) => t.id === 'shopify-connect')
    expect(shopify).toBeTruthy()
    expect(shopify!.route).toBe('/op/channels/stores')
  })
})

describe('help search (BN + EN)', () => {
  it('finds topics by English words', () => {
    expect(searchHelpTopics('coupon').map((t) => t.id)).toContain('coupons')
    expect(searchHelpTopics('dispatch courier').map((t) => t.id)).toContain(
      'dispatch'
    )
    expect(searchHelpTopics('shopify').map((t) => t.id)).toContain(
      'shopify-connect'
    )
  })

  it('finds topics by Bangla words', () => {
    expect(searchHelpTopics('কুপন').map((t) => t.id)).toContain('coupons')
    expect(searchHelpTopics('কুরিয়ার').map((t) => t.id)).toContain(
      'courier-settlement'
    )
    expect(searchHelpTopics('বেতন').map((t) => t.id)).toContain('payroll')
  })

  it('empty query returns everything; nonsense returns nothing', () => {
    expect(searchHelpTopics('')).toHaveLength(HELP_TOPICS.length)
    expect(searchHelpTopics('   ')).toHaveLength(HELP_TOPICS.length)
    expect(searchHelpTopics('zzzzqqqq')).toHaveLength(0)
  })
})

describe('getVideoEmbedUrl', () => {
  it('converts YouTube URLs to privacy-enhanced embeds', () => {
    expect(
      getVideoEmbedUrl('https://www.youtube.com/watch?v=abc123XYZ_-')
    ).toBe('https://www.youtube-nocookie.com/embed/abc123XYZ_-')
    expect(getVideoEmbedUrl('https://youtu.be/abc123XYZ_-')).toBe(
      'https://www.youtube-nocookie.com/embed/abc123XYZ_-'
    )
    expect(getVideoEmbedUrl('https://www.youtube.com/shorts/abc123XYZ_-')).toBe(
      'https://www.youtube-nocookie.com/embed/abc123XYZ_-'
    )
  })

  it('returns null for direct video files', () => {
    expect(
      getVideoEmbedUrl('https://example.com/help/create-order.mp4')
    ).toBeNull()
  })
})
