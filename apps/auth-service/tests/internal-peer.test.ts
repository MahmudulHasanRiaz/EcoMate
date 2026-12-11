import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDirectInternalPeer, isPrivateIp } from '../src/internal-peer.js';

// Launch-gap audit 2026-12-10: /internal/* requires a direct private
// peer with no proxy-forwarded headers, so a valid service token
// relayed through Caddy from a public host fails.
test('isPrivateIp: overlay/loopback yes, public no', () => {
  for (const ip of ['10.0.1.7', '172.18.0.3', '192.168.1.10', '127.0.0.1', '::1', 'fd00::8', '::ffff:10.0.0.9']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '203.0.113.7', '', undefined]) {
    assert.equal(isPrivateIp(ip), false, String(ip));
  }
});

test('isDirectInternalPeer: direct overlay caller passes', () => {
  assert.equal(isDirectInternalPeer(new Headers(), '10.0.1.7'), true);
  assert.equal(isDirectInternalPeer(new Headers(), '127.0.0.1'), true);
});

test('isDirectInternalPeer: Caddy-proxied public request fails (private peer + forwarded headers)', () => {
  const proxied = new Headers({
    'x-forwarded-for': '203.0.113.9',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'auth.example.com',
  });
  assert.equal(isDirectInternalPeer(proxied, '172.18.0.2'), false);
  assert.equal(
    isDirectInternalPeer(new Headers({ forwarded: 'for=203.0.113.9' }), '172.18.0.2'),
    false,
  );
});

test('isDirectInternalPeer: public or missing peer fails', () => {
  assert.equal(isDirectInternalPeer(new Headers(), '203.0.113.9'), false);
  assert.equal(isDirectInternalPeer(new Headers(), undefined), false);
});
