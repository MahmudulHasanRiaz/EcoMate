// Batch2: production env validation in loadConfig — fail closed on
// missing/default secrets and localhost/staging public hosts when
// DEPLOYMENT_ENV=production; staging deployment keeps working.
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from '../src/config.js';

const base = {
  NODE_ENV: 'production',
  BETTER_AUTH_SECRET: 'a-real-better-auth-secret',
  AUTH_DB_URL: 'postgresql://app:s3cret-value@postgres:5432/ecomate_auth',
  OPS_ALERT_EMAIL: 'ops@example.com',
  SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
};

test('prod-env: staging deployment allows staging public host', () => {
  const config = loadConfig({
    ...base,
    DEPLOYMENT_ENV: 'staging',
    AUTH_PUBLIC_URL: 'https://auth.staging.em.commercians.com',
  });
  assert.equal(config.publicUrl, 'https://auth.staging.em.commercians.com');
});

test('prod-env: strict production rejects staging host and missing internal secret', () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        DEPLOYMENT_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'internal-secret-value',
        AUTH_PUBLIC_URL: 'https://auth.staging.em.commercians.com',
      }),
    /localhost\/staging host/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        DEPLOYMENT_ENV: 'production',
        AUTH_PUBLIC_URL: 'https://auth.example.com',
      }),
    /INTERNAL_SERVICE_SECRET is required/,
  );
});

test('prod-env: strict production passes with complete env; default secret rejected', () => {
  const config = loadConfig({
    ...base,
    DEPLOYMENT_ENV: 'production',
    INTERNAL_SERVICE_SECRET: 'internal-secret-value',
    AUTH_PUBLIC_URL: 'https://auth.example.com',
  });
  assert.equal(config.publicUrl, 'https://auth.example.com');
  assert.throws(
    () =>
      loadConfig({
        ...base,
        DEPLOYMENT_ENV: 'staging',
        BETTER_AUTH_SECRET: 'change-me-placeholder',
      }),
    /known default/,
  );
});

test('prod-env: production warns when SMS/mail are in test mode', () => {
  const warnings: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    loadConfig({
      ...base,
      DEPLOYMENT_ENV: 'production',
      INTERNAL_SERVICE_SECRET: 'internal-secret-value',
      AUTH_PUBLIC_URL: 'https://auth.example.com',
      AUTH_MAIL_MODE: 'test',
      // AUTH_SMS_MODE unset -> defaults to test capture.
    });
  } finally {
    console.error = original;
  }
  assert.ok(warnings.some((w) => w.includes('AUTH_SMS_MODE')), warnings.join('\n'));
  assert.ok(warnings.some((w) => w.includes('AUTH_MAIL_MODE')), warnings.join('\n'));
});
