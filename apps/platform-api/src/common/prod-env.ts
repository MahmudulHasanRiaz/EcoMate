/**
 * Production environment validation — fail closed at boot (batch2).
 * Platform-api twin of apps/backend/src/common/prod-env.ts; see that
 * file for why strict checks key on DEPLOYMENT_ENV (staging runs
 * NODE_ENV=production with staging hosts). The production stack MUST
 * set DEPLOYMENT_ENV=production.
 *
 * Returns warning strings for the caller to log loudly; throws one
 * aggregate error listing every problem (names only, never values).
 */

const DEFAULT_SECRET_PATTERN =
  /change-in-production|change-me|changeme|placeholder|dev-only|example-secret|secret123|password123/i;

export function isStrictProduction(env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_ENV !== 'production') return false;
  const deployment = (env.DEPLOYMENT_ENV ?? '').trim().toLowerCase();
  return deployment === '' || deployment === 'production' || deployment === 'prod';
}

function hostOf(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isLocalOrStagingHost(host: string): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return true;
  }
  return host.split('.').includes('staging');
}

export function validateProdEnv(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const warnings: string[] = [];
  if (env.NODE_ENV !== 'production') return warnings;

  const strict = isStrictProduction(env);
  if (!strict) {
    warnings.push(
      `DEPLOYMENT_ENV=${env.DEPLOYMENT_ENV} with NODE_ENV=production — strict production env checks are OFF. ` +
        'Set DEPLOYMENT_ENV=production on the production stack.',
    );
  }
  if (!env.OPS_ALERT_EMAIL?.trim()) {
    warnings.push(
      'OPS_ALERT_EMAIL is not set in production — ops alerts (billing job failures, TLS expiry) will be dropped.',
    );
  }
  const sentry = (env.SENTRY_DSN ?? '').trim();
  if (!sentry || sentry.includes('placeholder')) {
    warnings.push(
      'SENTRY_DSN is not set in production — errors are only in container logs.',
    );
  }

  const errors: string[] = [];
  const requireSecret = (name: string) => {
    const value = env[name]?.trim();
    if (!value) {
      errors.push(`${name} is required in production`);
    } else if (DEFAULT_SECRET_PATTERN.test(value)) {
      errors.push(`${name} is set to a known default/placeholder value`);
    }
  };

  requireSecret('PLATFORM_DATABASE_URL');
  requireSecret('PLATFORM_JWT_SECRET');
  requireSecret('PLATFORM_JWT_REFRESH_SECRET');

  if (strict) {
    requireSecret('INTERNAL_SERVICE_SECRET');
    requireSecret('APP_ENCRYPTION_KEY');
    const encryptionKey = env.APP_ENCRYPTION_KEY?.trim();
    if (encryptionKey && !/^[0-9a-fA-F]{64}$/.test(encryptionKey)) {
      errors.push('APP_ENCRYPTION_KEY must be 64 hex characters (32 bytes)');
    }

    for (const name of [
      'PLATFORM_ADMIN_URL',
      'PLATFORM_LANDING_URL',
      'MEDIA_PUBLIC_BASE_URL',
    ]) {
      const value = env[name]?.trim();
      if (!value) continue;
      const host = hostOf(value);
      if (!host) {
        errors.push(`${name} is not a valid URL`);
      } else if (isLocalOrStagingHost(host)) {
        errors.push(
          `${name} points at a localhost/staging host (${host}) in production`,
        );
      }
    }
    for (const name of ['SAAS_PRIMARY_DOMAIN', 'SAAS_APP_DOMAIN']) {
      const value = env[name]?.trim().toLowerCase();
      if (value && isLocalOrStagingHost(value)) {
        errors.push(`${name} is a localhost/staging domain in production`);
      }
    }

    const dbUrl = env.PLATFORM_DATABASE_URL?.trim();
    if (dbUrl) {
      try {
        const password = decodeURIComponent(new URL(dbUrl).password);
        if (password === 'postgres' || password === 'password') {
          errors.push('PLATFORM_DATABASE_URL uses the default database password');
        }
      } catch {
        errors.push('PLATFORM_DATABASE_URL is not a valid URL');
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Production environment validation failed:\n- ${errors.join('\n- ')}`,
    );
  }
  return warnings;
}

/** Validate + log warnings loudly. Throws on validation failure. */
export function assertProdEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const warning of validateProdEnv(env)) {
    // eslint-disable-next-line no-console
    console.error(`[PROD-ENV WARNING] ${warning}`);
  }
}
