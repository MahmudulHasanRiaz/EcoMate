import { isStrictProduction, validateProdEnv } from './prod-env';

const base = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://app:s3cret-value@postgres:5432/ecomate',
  JWT_SECRET: 'a-real-jwt-secret-value',
  JWT_REFRESH_SECRET: 'a-real-refresh-secret-value',
  BETTER_AUTH_SECRET: 'a-real-better-auth-secret',
  APP_ENCRYPTION_KEY: 'a'.repeat(64),
  OPS_ALERT_EMAIL: 'ops@example.com',
  SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
} as NodeJS.ProcessEnv;

describe('backend prod-env validation', () => {
  it('is a no-op outside production', () => {
    expect(validateProdEnv({ NODE_ENV: 'development' })).toEqual([]);
    expect(isStrictProduction({ NODE_ENV: 'development' })).toBe(false);
  });

  it('staging deployment: required secrets enforced, staging hosts allowed, loud warnings', () => {
    const warnings = validateProdEnv({
      ...base,
      DEPLOYMENT_ENV: 'staging',
      AUTH_PUBLIC_URL: 'https://auth.staging.em.commercians.com',
      OPS_ALERT_EMAIL: '',
      SENTRY_DSN: '',
    });
    expect(warnings.join(' ')).toMatch(/strict production env checks are OFF/);
    expect(warnings.join(' ')).toMatch(/OPS_ALERT_EMAIL/);
    expect(warnings.join(' ')).toMatch(/SENTRY_DSN/);
  });

  it('fails closed on missing/default secrets', () => {
    expect(() =>
      validateProdEnv({ ...base, DEPLOYMENT_ENV: 'staging', JWT_SECRET: '' }),
    ).toThrow(/JWT_SECRET is required/);
    expect(() =>
      validateProdEnv({
        ...base,
        DEPLOYMENT_ENV: 'staging',
        JWT_SECRET: 'eco-mate-jwt-secret-change-in-production-2026',
      }),
    ).toThrow(/known default/);
  });

  it('rejects a malformed APP_ENCRYPTION_KEY, warns when volume-provisioned', () => {
    expect(() =>
      validateProdEnv({ ...base, DEPLOYMENT_ENV: 'staging', APP_ENCRYPTION_KEY: 'short' }),
    ).toThrow(/APP_ENCRYPTION_KEY must be 64 hex/);
    const warnings = validateProdEnv({
      ...base,
      DEPLOYMENT_ENV: 'staging',
      APP_ENCRYPTION_KEY: '',
    });
    expect(warnings.join(' ')).toMatch(/APP_ENCRYPTION_KEY is not set/);
  });

  it('strict production rejects staging/localhost hosts and missing internal secrets', () => {
    expect(() =>
      validateProdEnv({
        ...base,
        DEPLOYMENT_ENV: 'production',
        INTERNAL_SERVICE_SECRET: 'internal-secret-value',
        INTERNAL_SHARED_SECRET: 'shared-secret-value',
        PUBLIC_API_BASE_URL: 'https://api.staging.example.com',
      }),
    ).toThrow(/localhost\/staging host/);
    expect(() =>
      validateProdEnv({
        ...base,
        DEPLOYMENT_ENV: 'production',
        PUBLIC_API_BASE_URL: 'https://api.example.com',
      }),
    ).toThrow(/INTERNAL_SERVICE_SECRET is required/);
  });

  it('strict production passes with a complete env; unset DEPLOYMENT_ENV is strict', () => {
    const env = {
      ...base,
      INTERNAL_SERVICE_SECRET: 'internal-secret-value',
      INTERNAL_SHARED_SECRET: 'shared-secret-value',
      PUBLIC_API_BASE_URL: 'https://api.example.com',
      AUTH_PUBLIC_URL: 'https://auth.example.com',
    };
    expect(validateProdEnv({ ...env, DEPLOYMENT_ENV: 'production' })).toEqual([]);
    expect(isStrictProduction(env)).toBe(true);
    expect(validateProdEnv(env)).toEqual([]);
  });
});
