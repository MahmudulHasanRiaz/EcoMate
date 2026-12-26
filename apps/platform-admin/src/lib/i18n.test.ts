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
  it('translates plural/count patterns', () => {
    expect(translateString('5 item(s)', BN_DICT)).toBe('5টি আইটেম');
    expect(translateString('1 item', BN_DICT)).toBe('1টি আইটেম');
    expect(translateString('3 tenants', BN_DICT)).toBe('3টি টেন্যান্ট');
    expect(translateString('Showing 1–10 of 25', BN_DICT)).toContain('25');
  });
  it('normalises BDT to ৳ and translates composite interval/limit words', () => {
    expect(translateString('BDT0', BN_DICT)).toBe('৳ 0');
    expect(translateString('Fee (BDT, empty = unchanged)', BN_DICT)).toContain('(৳,');
    expect(translateString('v2 · Monthly', BN_DICT)).toBe('v2 · মাসিক');
    expect(translateString('Products 10 · Staff 5', BN_DICT)).toBe('প্রোডাক্ট 10 · স্টাফ 5');
  });
  it('translates TLS/health composites and the search placeholder', () => {
    expect(translateString('Healthy 0/1', BN_DICT)).toBe('ঠিক আছে 0/1');
    expect(translateString('TLS not issued — HTTPS may fail', BN_DICT)).toContain('TLS ইস্যু করা হয়নি');
    expect(translateString('Search tenants, users, invoices…', BN_DICT)).not.toContain('Search');
  });
  it('translates Lane A error/empty strings and load-error pattern', () => {
    expect(translateString('This page could not be displayed', BN_DICT)).not.toContain('page');
    expect(translateString('Unnamed tenant', BN_DICT)).toBe('নামহীন টেন্যান্ট');
    expect(translateString('Unknown action', BN_DICT)).toBe('অজানা অ্যাকশন');
    const msg = translateString(
      'Users could not be loaded. The server returned an internal error (500). Retry in a moment; if it persists, the backend endpoint needs attention.',
      BN_DICT,
    );
    expect(msg).toContain('লোড করা যায়নি');
    expect(msg).toContain('500');
    expect(msg).not.toContain('could not be loaded');
  });
  it('leaves unknown user data untouched', () => {
    expect(translateString('Panjabi Club', BN_DICT)).toBe('Panjabi Club');
  });
});
