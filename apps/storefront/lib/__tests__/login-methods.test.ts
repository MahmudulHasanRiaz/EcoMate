import { describe, it, expect } from 'vitest';
import {
  normalizeLoginMethods,
  DEFAULT_LOGIN_METHODS,
} from '../login-methods';

// Port of the tenant admin login's loginMethods rules (login round 2):
// the storefront must never offer a method the tenant disabled, never
// offer phone OTP without an SMS gateway, and never lock every
// customer out when the setting is malformed.
describe('normalizeLoginMethods', () => {
  it('missing / malformed payload → defaults (password + email OTP, password default)', () => {
    expect(normalizeLoginMethods(undefined)).toEqual(DEFAULT_LOGIN_METHODS);
    expect(normalizeLoginMethods(null)).toEqual(DEFAULT_LOGIN_METHODS);
    expect(normalizeLoginMethods('nope')).toEqual(DEFAULT_LOGIN_METHODS);
    expect(normalizeLoginMethods({})).toEqual(DEFAULT_LOGIN_METHODS);
  });

  it('passes a well-formed setting through unchanged', () => {
    expect(
      normalizeLoginMethods({
        password: true,
        emailOtp: true,
        phoneOtp: false,
        default: 'emailOtp',
      }),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    });
  });

  it('all three off → defaults (never lock every customer out)', () => {
    expect(
      normalizeLoginMethods({ password: false, emailOtp: false, phoneOtp: false }),
    ).toEqual(DEFAULT_LOGIN_METHODS);
  });

  it('default naming a disabled method falls back to the first enabled one', () => {
    expect(
      normalizeLoginMethods({ password: false, emailOtp: true, default: 'password' }),
    ).toEqual({
      password: false,
      emailOtp: true,
      phoneOtp: false,
      default: 'emailOtp',
    });
  });

  it('phone OTP is forced off without an SMS gateway, even when stored on', () => {
    expect(
      normalizeLoginMethods({ password: true, phoneOtp: true, default: 'phoneOtp' }),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    });
  });

  it('phone OTP stays on only with a usable gateway (smsAvailable)', () => {
    expect(
      normalizeLoginMethods(
        { password: true, phoneOtp: true, default: 'phoneOtp' },
        true,
      ),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: true,
      default: 'phoneOtp',
    });
  });

  it('invalid default value → password', () => {
    expect(
      normalizeLoginMethods({ password: true, emailOtp: true, default: 'sms' }),
    ).toEqual({
      password: true,
      emailOtp: true,
      phoneOtp: false,
      default: 'password',
    });
  });
});
