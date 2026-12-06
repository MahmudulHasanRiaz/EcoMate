import { validateProdEnv } from './prod-env';

const base = {
  NODE_ENV: 'production',
  PLATFORM_DATABASE_URL:
    'postgresql://app:s3cret-value@postgres:5432/ecomate_platform',
  PLATFORM_JWT_SECRET: 'a-real-platform-jwt-secret',
  PLATFORM_JWT_REFRESH_SECRET: 'a-real-platform-refresh-secret',
  OPS_ALERT_EMAIL: 'ops@example.com',
  SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
} as NodeJS.ProcessEnv;

describe('platform-api prod-env validation', () => {
  it('staging deployment passes with warnings only when alerting is unset', () => {
    const warnings = validateProdEnv({
      ...base,
      DEPLOYMENT_ENV: 'staging',
      OPS_ALERT_EMAIL: '',
      SENTRY_DSN: '',
      PLATFORM_ADMIN_URL: 'https://saas.staging.em.commercians.com',
    });
    expect(warnings.join(' ')).toMatch(/OPS_ALERT_EMAIL/);
    expect(warnings.join(' ')).toMatch(/SENTRY_DSN/);
  });

  it('fails closed on missing platform secrets', () => {
    expect(() =>
      validateProdEnv({ ...base, DEPLOYMENT_ENV: 'staging', PLATFORM_JWT_SECRET: '' }),
    ).toThrow(/PLATFORM_JWT_SECRET is required/);
  });

  it('strict production requires internal secret + encryption key and rejects staging hosts', () => {
    expect(() =>
      validateProdEnv({ ...base, DEPLOYMENT_ENV: 'production' }),
    ).toThrow(/INTERNAL_SERVICE_SECRET is required/);
    expect(() =>
      validateProdEnv({
        ...base,
        DEPLOYMENT_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'internal-secret-value',
        APP_ENCRYPTION_KEY: 'a'.repeat(64),
        PLATFORM_ADMIN_URL: 'http://localhost:3000',
      }),
    ).toThrow(/localhost\/staging host/);
    expect(
      validateProdEnv({
        ...base,
        DEPLOYMENT_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'internal-secret-value',
        APP_ENCRYPTION_KEY: 'a'.repeat(64),
        PLATFORM_ADMIN_URL: 'https://console.example.com',
      }),
    ).toEqual([]);
  });
});
