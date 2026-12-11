// X-Forwarded-For spoof regression (2026-12-11): Caddy appends its
// peer IP; leftmost entries are client-forgeable and must never
// become the sign-in/MFA rate-limit or audit identity.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  forwardedClientIp,
  resolveClientIp,
  trustedProxyRanges,
} from '../src/client-ip.js';

test('resolveClientIp ignores spoofed leftmost XFF behind Caddy', () => {
  assert.equal(resolveClientIp('172.18.0.5', '1.1.1.1, 203.0.113.9'), '203.0.113.9');
  assert.equal(resolveClientIp('172.18.0.5', '203.0.113.9'), '203.0.113.9');
});

test('resolveClientIp ignores XFF from a public direct peer', () => {
  assert.equal(resolveClientIp('203.0.113.9', '1.1.1.1'), '203.0.113.9');
});

test('AUTH_TRUSTED_PROXIES walks past a configured upstream proxy', () => {
  const ranges = trustedProxyRanges(
    { AUTH_TRUSTED_PROXIES: '203.0.113.0/24' },
    'AUTH_TRUSTED_PROXIES',
  );
  assert.equal(
    resolveClientIp('172.18.0.5', '1.1.1.1, 198.51.100.7, 203.0.113.9', ranges),
    '198.51.100.7',
  );
});

test('trustedProxyRanges refuses trust-everything', () => {
  assert.throws(
    () => trustedProxyRanges({ AUTH_TRUSTED_PROXIES: '0.0.0.0/0' }, 'AUTH_TRUSTED_PROXIES'),
    /not a valid/,
  );
});

test('forwardedClientIp audit walk ignores the spoof', () => {
  assert.equal(forwardedClientIp('1.1.1.1, 203.0.113.9'), '203.0.113.9');
  assert.equal(forwardedClientIp(null), null);
});
