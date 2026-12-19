/**
 * Production environment validation — fail closed at boot (batch2).
 *
 * Why DEPLOYMENT_ENV exists: the staging stack runs NODE_ENV=production
 * (same image, same compose file) with staging hosts, so "reject
 * staging hosts when NODE_ENV=production" would kill staging. The
 * strict production checks therefore key on DEPLOYMENT_ENV:
 *   - DEPLOYMENT_ENV=production  -> strict (required secrets, no
 *     defaults, no localhost/staging public hosts).
 *   - DEPLOYMENT_ENV unset + NODE_ENV=production -> strict too
 *     (fail closed outside compose; compose sets the marker).
 *   - DEPLOYMENT_ENV=staging (compose default) -> only the
 *     always-required secrets are enforced, plus loud warnings.
 * The production stack MUST set DEPLOYMENT_ENV=production; until it
 * does, every boot warns that strict checks are off.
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
      'OPS_ALERT_EMAIL is not set in production — ops alerts (backup failures, queue watcher) will be dropped.',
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

  // Always required under NODE_ENV=production (staging included — these
  // are already required by existing boot paths / compose).
  requireSecret('DATABASE_URL');
  requireSecret('JWT_SECRET');
  requireSecret('JWT_REFRESH_SECRET');
  requireSecret('BETTER_AUTH_SECRET');

  // OAuth client secrets (auth-settings) and other at-rest credentials are
  // encrypted under APP_ENCRYPTION_KEY. It may legitimately be absent from
  // the environment because EncryptionKeyProvisioner pins a generated key
  // in the app-data volume and sets process.env before any request — so
  // absence is a loud warning, not a boot failure. But a PRESENT key must
  // be well-formed: a malformed/default value would silently strand or
  // weaken every encrypted row. Legacy ENCRYPTION_KEY is still honoured
  // as a decrypt/encrypt alias by auth-settings.
  const appEncryptionKey = env.APP_ENCRYPTION_KEY?.trim();
  if (!appEncryptionKey && !env.ENCRYPTION_KEY?.trim()) {
    warnings.push(
      'APP_ENCRYPTION_KEY is not set in the environment — the provisioned ' +
        'app-data volume key will be used. Back up that volume or set ' +
        'APP_ENCRYPTION_KEY explicitly; losing it makes encrypted ' +
        'credentials unreadable.',
    );
  } else if (
    appEncryptionKey &&
    !/^[0-9a-fA-F]{64}$/.test(appEncryptionKey)
  ) {
    errors.push(
      'APP_ENCRYPTION_KEY must be 64 hex characters (32 bytes); ' +
        'generate one with `openssl rand -hex 32`',
    );
  } else if (
    appEncryptionKey &&
    DEFAULT_SECRET_PATTERN.test(appEncryptionKey)
  ) {
    errors.push('APP_ENCRYPTION_KEY is set to a known default/placeholder value');
  }
  if (
    env.ENCRYPTION_KEY?.trim() &&
    DEFAULT_SECRET_PATTERN.test(env.ENCRYPTION_KEY.trim())
  ) {
    errors.push('ENCRYPTION_KEY is set to a known default/placeholder value');
  }

  if (strict) {
    requireSecret('INTERNAL_SERVICE_SECRET');
    requireSecret('INTERNAL_SHARED_SECRET');
    requireSecret('PUBLIC_API_BASE_URL');

    for (const name of [
      'PUBLIC_API_BASE_URL',
      'AUTH_PUBLIC_URL',
      'APP_URL',
      'STOREFRONT_URL',
      'BETTER_AUTH_URL',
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

    for (const name of ['DATABASE_URL', 'TENANT_DATABASE_URL']) {
      const value = env[name]?.trim();
      if (!value) continue;
      try {
        const password = decodeURIComponent(new URL(value).password);
        if (password === 'postgres' || password === 'password') {
          errors.push(`${name} uses the default database password`);
        }
      } catch {
        errors.push(`${name} is not a valid URL`);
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
