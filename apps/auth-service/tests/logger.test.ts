// Secret redaction in structured logs (2026-12-08: x-platform-service-token
// was seen in plaintext in tenant-api logs; auth receives the same header on
// /internal/*, so its logger must censor secret-shaped keys at any depth).
import test from 'node:test';
import assert from 'node:assert/strict';

import { logger, redactLogValue } from '../src/logger.js';

test('logger: secret header values never appear in log output', () => {
  const secret = 'super-secret-service-token-value';
  const lines: string[] = [];
  const orig = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    logger.info('http.request', {
      requestId: 'req-1',
      headers: {
        'x-platform-service-token': secret,
        authorization: secret,
        cookie: secret,
        host: 'auth.example',
      },
      config: { headers: { 'x-internal-secret': secret } },
      'x-api-key': secret,
      password: secret,
    });
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(secret), 'secret must not be logged');
  assert.ok(lines[0].includes('[REDACTED]'));
  assert.ok(lines[0].includes('auth.example'));
  assert.ok(lines[0].includes('req-1'));
});

test('redactLogValue: nested arrays/objects, case-insensitive keys', () => {
  const out = redactLogValue({
    list: [{ Authorization: 'leak' }, { ok: 'keep' }],
    deep: { deeper: { token: 'leak', name: 'keep' } },
  }) as Record<string, unknown>;
  const json = JSON.stringify(out);
  assert.ok(!json.includes('leak'));
  assert.ok(json.includes('keep'));
});
