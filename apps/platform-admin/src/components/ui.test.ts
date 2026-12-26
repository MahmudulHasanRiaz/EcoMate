import { describe, expect, it } from 'vitest';
import { clearCached, getCached, isNavActive, nextTabIndex, setCached, TOAST_MAX, TOAST_TTL_MS, upsertToast, type ToastItem } from './ui';

describe('toast dedupe/timeout (audit 2026-12-27)', () => {
  it('same message+tone bumps count instead of stacking', () => {
    let list: ToastItem[] = [];
    list = upsertToast(list, 'Saved', 'success', 1);
    list = upsertToast(list, 'Saved', 'success', 2);
    list = upsertToast(list, 'Saved', 'error', 3);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: 1, count: 2 });
  });
  it('caps the stack, dropping oldest', () => {
    let list: ToastItem[] = [];
    for (let i = 1; i <= TOAST_MAX + 2; i += 1) list = upsertToast(list, `m${i}`, 'info', i);
    expect(list).toHaveLength(TOAST_MAX);
    expect(list[0].message).toBe('m3');
  });
  it('errors linger longer than success', () => {
    expect(TOAST_TTL_MS.error).toBeGreaterThan(TOAST_TTL_MS.success);
  });
});

describe('cached paint store (chunk D)', () => {
  it('round-trips and clears per key / all', () => {
    clearCached();
    expect(getCached('tenants')).toBeUndefined();
    setCached('tenants', [1, 2]);
    setCached('plans', [3]);
    expect(getCached<number[]>('tenants')).toEqual([1, 2]);
    clearCached('tenants');
    expect(getCached('tenants')).toBeUndefined();
    expect(getCached<number[]>('plans')).toEqual([3]);
    clearCached();
    expect(getCached('plans')).toBeUndefined();
  });
});

describe('nav active matching (Users highlight bug)', () => {
  it('matches segment boundaries only', () => {
    expect(isNavActive('/users', '/users')).toBe(true);
    expect(isNavActive('/users', '/case-studies')).toBe(false);
    expect(isNavActive('/case-studies', '/users')).toBe(false);
    expect(isNavActive('/tenants/abc', '/tenants')).toBe(true);
    expect(isNavActive('/tenants-new', '/tenants')).toBe(false);
    expect(isNavActive('/', '/')).toBe(true);
    expect(isNavActive('/users', '/')).toBe(false);
    expect(isNavActive('/settings/billing', '/settings')).toBe(true);
    expect(isNavActive('/pricing/margin/tenants/x', '/pricing/margin')).toBe(true);
    expect(isNavActive('/pricing/margin', '/pricing/rate-cards')).toBe(false);
  });
});

describe('roving tabindex tabs (chunk 7)', () => {
  it('arrows wrap, Home/End jump, other keys ignored', () => {
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2);
    expect(nextTabIndex('Home', 2, 3)).toBe(0);
    expect(nextTabIndex('End', 0, 3)).toBe(2);
    expect(nextTabIndex('Tab', 0, 3)).toBeNull();
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull();
  });
});
