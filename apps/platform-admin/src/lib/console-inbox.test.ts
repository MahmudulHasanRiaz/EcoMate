import { describe, expect, it } from 'vitest';
import { conversationPageMeta } from './console-inbox';

describe('conversationPageMeta', () => {
  it('reads cursor and total from the backend page shape', () => {
    expect(
      conversationPageMeta({ data: [], total: 137, nextCursor: 'abc', limit: 50 }),
    ).toEqual({ nextCursor: 'abc', total: 137 });
  });

  it('treats a null/absent cursor as the last page', () => {
    expect(conversationPageMeta({ data: [], total: 3, nextCursor: null })).toEqual({
      nextCursor: null,
      total: 3,
    });
    expect(conversationPageMeta([])).toEqual({ nextCursor: null, total: null });
    expect(conversationPageMeta(null)).toEqual({ nextCursor: null, total: null });
  });
});
