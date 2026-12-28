import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertTargetAllowed,
  parseTargets,
  percentile,
  summarise,
} from './scalability-load.mjs';

test('percentile + summarise count errors honestly', () => {
  const samples = [
    ...Array.from({ length: 95 }, (_, i) => ({ ok: true, status: 200, ms: i + 1 })),
    ...Array.from({ length: 5 }, () => ({ ok: false, status: 503, ms: 9 })),
  ];
  const s = summarise(samples);
  assert.equal(s.requests, 100);
  assert.equal(s.errors, 5);
  assert.equal(s.errorPct, 5);
  assert.equal(s.p50Ms, 48);
  assert.equal(s.p95Ms, 91);
  assert.equal(s.statuses[503], 5);
  assert.equal(percentile([], 95), null);
});

test('parseTargets requires label=url', () => {
  assert.deepEqual(parseTargets('primary=https://a.staging.example/, secondary=https://b.example/'), [
    { label: 'primary', url: 'https://a.staging.example/' },
    { label: 'secondary', url: 'https://b.example/' },
  ]);
  assert.throws(() => parseTargets('https://a.example/'));
});

test('production hosts refused without explicit approval', () => {
  assert.throws(() => assertTargetAllowed('https://shop.example.com/', false));
  assertTargetAllowed('https://shop.staging.example.com/', false);
  assertTargetAllowed('http://127.0.0.1:3000/', false);
  assertTargetAllowed('https://shop.example.com/', true);
});
