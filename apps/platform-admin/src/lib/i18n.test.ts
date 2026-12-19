import { describe, expect, it } from 'vitest';
import { translateString } from './i18n';
import { BN_DICT } from './bn-dict';

describe('console Bangla dictionary', () => {
  it('covers thousands of page strings', () => {
    expect(Object.keys(BN_DICT).length).toBeGreaterThan(4000);
  });
  it('translates exact UI strings', () => {
    expect(translateString('Save', BN_DICT)).not.toBe('Save');
    expect(translateString('Tenants', BN_DICT)).toBe('টেন্যান্ট');
  });
  it('preserves surrounding whitespace', () => {
    expect(translateString('  Tenants ', BN_DICT)).toBe('  টেন্যান্ট ');
  });
  it('translates date and relative patterns', () => {
    expect(translateString('19 Dec 2026', BN_DICT)).toContain('ডিসে');
    expect(translateString('5 minutes ago', BN_DICT)).toBe('5 মিনিট আগে');
    expect(translateString('3 of 10', BN_DICT)).toBe('10-এর মধ্যে 3');
  });
  it('leaves unknown user data untouched', () => {
    expect(translateString('Panjabi Club', BN_DICT)).toBe('Panjabi Club');
  });
});
