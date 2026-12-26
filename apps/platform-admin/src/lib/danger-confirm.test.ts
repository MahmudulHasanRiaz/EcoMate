import { describe, expect, it } from 'vitest';
import { typedConfirmMatches } from './danger-confirm';

describe('typedConfirmMatches', () => {
  it('requires the exact tenant slug', () => {
    expect(typedConfirmMatches('features-test-store', 'features-test-store')).toBe(true);
    expect(typedConfirmMatches(' features-test-store ', 'features-test-store')).toBe(true);
    expect(typedConfirmMatches('Features-Test-Store', 'features-test-store')).toBe(false);
    expect(typedConfirmMatches('other-store', 'features-test-store')).toBe(false);
    expect(typedConfirmMatches('', 'features-test-store')).toBe(false);
    expect(typedConfirmMatches('', '')).toBe(false);
  });
});
