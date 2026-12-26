import { describe, expect, it } from 'vitest';
import {
  HELP_CATEGORIES,
  HELP_TOPICS,
  getHelpTopic,
  searchHelpTopics,
  youtubeEmbedUrl,
} from './help-content';

const BENGALI = /[\u0980-\u09FF]/;

describe('help content integrity', () => {
  it('has 35-50 topics across categories mirroring the console nav', () => {
    expect(HELP_TOPICS.length).toBeGreaterThanOrEqual(35);
    expect(HELP_TOPICS.length).toBeLessThanOrEqual(50);
    expect(HELP_CATEGORIES.length).toBeGreaterThanOrEqual(8);
  });

  it('every category has native EN+BN title/summary and at least one topic', () => {
    const ids = new Set<string>();
    for (const category of HELP_CATEGORIES) {
      expect(ids.has(category.id), `duplicate category ${category.id}`).toBe(false);
      ids.add(category.id);
      expect(category.title.en.trim()).not.toBe('');
      expect(category.title.bn).toMatch(BENGALI);
      expect(category.summary.en.trim()).not.toBe('');
      expect(category.summary.bn).toMatch(BENGALI);
      expect(category.route.startsWith('/')).toBe(true);
      expect(category.icon.trim()).not.toBe('');
      expect(
        HELP_TOPICS.some((topic) => topic.categoryId === category.id),
        `category ${category.id} has no topics`,
      ).toBe(true);
    }
  });

  it('every topic is complete in EN+BN with unique id and valid category/route', () => {
    const categoryIds = new Set(HELP_CATEGORIES.map((category) => category.id));
    const ids = new Set<string>();
    for (const topic of HELP_TOPICS) {
      expect(ids.has(topic.id), `duplicate topic ${topic.id}`).toBe(false);
      ids.add(topic.id);
      expect(categoryIds.has(topic.categoryId), `${topic.id} category`).toBe(true);
      expect(topic.route.startsWith('/'), `${topic.id} route`).toBe(true);
      expect(topic.icon.trim(), `${topic.id} icon`).not.toBe('');

      expect(topic.title.en.trim(), `${topic.id} title.en`).not.toBe('');
      expect(topic.title.bn, `${topic.id} title.bn`).toMatch(BENGALI);
      expect(topic.summary.en.trim(), `${topic.id} summary.en`).not.toBe('');
      expect(topic.summary.bn, `${topic.id} summary.bn`).toMatch(BENGALI);

      for (const lang of ['en', 'bn'] as const) {
        expect(topic.keywords[lang].length, `${topic.id} keywords.${lang}`).toBeGreaterThan(0);
        expect(
          topic.keywords[lang].every((keyword) => keyword.trim() !== ''),
          `${topic.id} keywords.${lang} non-empty`,
        ).toBe(true);
        expect(topic.steps[lang].length, `${topic.id} steps.${lang} count`).toBeGreaterThanOrEqual(3);
        expect(topic.steps[lang].length, `${topic.id} steps.${lang} count`).toBeLessThanOrEqual(6);
        expect(
          topic.steps[lang].every((step) => step.trim() !== ''),
          `${topic.id} steps.${lang} non-empty`,
        ).toBe(true);
      }
      // EN and BN step lists stay parallel (same numbered walkthrough).
      expect(topic.steps.en.length, `${topic.id} steps parallel`).toBe(topic.steps.bn.length);
      expect(topic.steps.bn.join(' '), `${topic.id} steps.bn is Bangla`).toMatch(BENGALI);

      if (topic.tip) {
        expect(topic.tip.en.trim()).not.toBe('');
        expect(topic.tip.bn).toMatch(BENGALI);
      }
      if (topic.videoUrl !== undefined) {
        expect(topic.videoUrl.startsWith('https://'), `${topic.id} videoUrl https`).toBe(true);
      }
    }
  });

  it('ships with no fake videos (player hidden until Boss sets videoUrl)', () => {
    expect(HELP_TOPICS.every((topic) => topic.videoUrl === undefined)).toBe(true);
  });
});

describe('searchHelpTopics', () => {
  it('empty query returns every topic', () => {
    expect(searchHelpTopics('')).toHaveLength(HELP_TOPICS.length);
    expect(searchHelpTopics('   ')).toHaveLength(HELP_TOPICS.length);
  });

  it('finds topics by English keyword/title', () => {
    const hits = searchHelpTopics('coupon');
    expect(hits.map((topic) => topic.id)).toContain('billing-coupons');
    expect(searchHelpTopics('rate cards').map((topic) => topic.id)).toContain(
      'pricing-rate-cards',
    );
  });

  it('finds topics by Bangla keyword/title', () => {
    expect(searchHelpTopics('কুপন').map((topic) => topic.id)).toContain('billing-coupons');
    expect(searchHelpTopics('ডোমেইন').length).toBeGreaterThan(0);
    expect(searchHelpTopics('ট্রায়াল').map((topic) => topic.id)).toContain(
      'tenant-subscription',
    );
  });

  it('requires every term to match and returns none for nonsense', () => {
    expect(searchHelpTopics('coupon zzz-no-match')).toHaveLength(0);
    expect(searchHelpTopics('zzz-no-match')).toHaveLength(0);
  });

  it('getHelpTopic resolves ids and rejects unknown ones', () => {
    expect(getHelpTopic('billing-coupons')?.categoryId).toBe('billing');
    expect(getHelpTopic('nope')).toBeUndefined();
    expect(getHelpTopic(null)).toBeUndefined();
  });
});

describe('youtubeEmbedUrl', () => {
  it('embeds watch, youtu.be and shorts URLs', () => {
    expect(youtubeEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    );
    expect(youtubeEmbedUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    );
    expect(youtubeEmbedUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    );
  });

  it('returns null for direct video files and junk (plain <video> path)', () => {
    expect(youtubeEmbedUrl('https://example.com/tutorial.mp4')).toBeNull();
    expect(youtubeEmbedUrl('not a url')).toBeNull();
  });
});
