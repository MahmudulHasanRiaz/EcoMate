import { describe, expect, it } from 'vitest';
import {
  normalizeBdPhone,
  slugify,
  validateAccountStep,
  validateSignup,
  validateStoreStep,
} from '../signup-validation';

describe('landing signup validation', () => {
  it('slugifies a store name into a valid slug', () => {
    expect(slugify('Acme & Sons Store!')).toBe('acme-sons-store');
    expect(slugify('  --Hello--World--  ')).toBe('hello-world');
    expect(slugify('a'.repeat(40))).toBe('a'.repeat(30));
  });

  it('accepts a valid store step', () => {
    expect(
      validateStoreStep({ tenantName: 'Acme Store', slug: 'acme-store' }),
    ).toEqual({});
  });

  it('rejects short, malformed and reserved slugs', () => {
    expect(
      validateStoreStep({ tenantName: 'Acme', slug: 'ab' }).slug,
    ).toBeTruthy();
    expect(
      validateStoreStep({ tenantName: 'Acme', slug: '-acme' }).slug,
    ).toBeTruthy();
    expect(
      validateStoreStep({ tenantName: 'Acme', slug: 'admin' }).slug,
    ).toContain('reserved');
  });

  it('validates the owner account', () => {
    expect(
      validateAccountStep({
        ownerEmail: 'owner@example.com',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password',
      }),
    ).toEqual({});
    expect(
      validateAccountStep({
        ownerEmail: 'nope',
        password: 'short',
        confirmPassword: 'different',
      }),
    ).toMatchObject({
      ownerEmail: expect.any(String),
      password: expect.any(String),
      confirmPassword: expect.any(String),
    });
  });

  it('requires a 12-character minimum password', () => {
    expect(
      validateAccountStep({
        ownerEmail: 'owner@example.com',
        password: 'eleven-char',
        confirmPassword: 'eleven-char',
      }).password,
    ).toMatch(/12 characters/);
    expect(
      validateAccountStep({
        ownerEmail: 'owner@example.com',
        password: 'twelve-chars',
        confirmPassword: 'twelve-chars',
      }),
    ).toEqual({});
  });

  it('requires accepting the terms', () => {
    expect(
      validateSignup({
        tenantName: 'Acme Store',
        slug: 'acme-store',
        ownerEmail: 'owner@example.com',
        password: 'long-enough-password',
        confirmPassword: 'long-enough-password',
        acceptTerms: false,
      }).acceptTerms,
    ).toBeTruthy();
  });

  it('localizes every message for the BN surface (never mixed)', () => {
    const store = validateStoreStep({ tenantName: '', slug: 'admin' }, 'bn');
    expect(store.tenantName).toMatch(/[\u0980-\u09FF]/);
    expect(store.slug).toMatch(/[\u0980-\u09FF]/);
    expect(store.slug).not.toContain('reserved');
    const account = validateAccountStep(
      {
        ownerEmail: 'nope',
        password: 'short',
        confirmPassword: 'different',
        ownerPhone: '123',
      },
      'bn',
    );
    for (const message of Object.values(account)) {
      expect(message).toMatch(/[\u0980-\u09FF]/);
      expect(message).not.toMatch(/[A-Za-z]{3,}/);
    }
    expect(
      validateSignup(
        {
          tenantName: 'Acme Store',
          slug: 'acme-store',
          ownerEmail: 'owner@example.com',
          password: 'long-enough-password',
          confirmPassword: 'long-enough-password',
          acceptTerms: false,
        },
        'bn',
      ).acceptTerms,
    ).toMatch(/[\u0980-\u09FF]/);
  });

  it('normalizes BD phone', () => {
    expect(normalizeBdPhone('01974059053')).toBe('+8801974059053');
    expect(normalizeBdPhone('123')).toBeNull();
    expect(normalizeBdPhone('০১৯৭৪০৫৯০৫৩')).toBe('+8801974059053');
    expect(normalizeBdPhone('+৮৮০ ১৯৭৪০-৫৯০৫৩')).toBe('+8801974059053');
    expect(normalizeBdPhone('০১৯৭৪')).toBeNull();
  });
});
