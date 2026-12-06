/// Build-time environment configuration.
///
/// Environment is chosen with `--dart-define APP_ENV=staging|prod`,
/// never hard-coded per tenant.
///
/// Hosts verified against the repo mirror (2026-11-29):
/// - Auth hosts: `apps/auth-service/src/config.ts` trusted hosts
///   (`auth.staging.em.commercians.com`, `auth.em.commercians.com`).
/// - Platform-api hosts: `apps/platform-api/src/internal/
///   internal.controller.spec.ts` staging domain config
///   (`platformHosts.platformApi = api.staging.em.commercians.com`,
///   production `api.ecomate.bd`).
/// NOTE: the task brief suggested `api-staging.em.commercians.com`;
/// the repo's own domain config says `api.staging.em.commercians.com`,
/// so the repo value is used. Override with
/// `--dart-define PLATFORM_API_HOST=...` if the deployment differs.
class AppConfig {
  const AppConfig._();

  /// `staging` (default) or `prod`, from `--dart-define APP_ENV=...`.
  static const appEnv = String.fromEnvironment('APP_ENV', defaultValue: 'staging');

  /// Optional override for the platform-api host, from
  /// `--dart-define PLATFORM_API_HOST=https://...`.
  static const platformApiHostOverride = String.fromEnvironment(
    'PLATFORM_API_HOST',
    defaultValue: '',
  );

  static bool get isProduction => appEnv == 'prod';

  static bool get isStaging => !isProduction;

  /// Central Better Auth host.
  static String get authHost => isProduction
      ? 'https://auth.em.commercians.com'
      : 'https://auth.staging.em.commercians.com';

  /// Control-plane API host (tenant-registry lookup only).
  static String get platformApiHost {
    if (platformApiHostOverride.isNotEmpty) {
      return platformApiHostOverride;
    }
    return isProduction
        ? 'https://api.ecomate.bd'
        : 'https://api.staging.em.commercians.com';
  }

  /// Console (platform-admin) host — the public source of the enabled
  /// social providers (`GET /api/public/oauth-providers`, same source
  /// the console login uses). Production `console.em.commercians.com`.
  static String get consoleHost => isProduction
      ? 'https://console.em.commercians.com'
      : 'https://saas.staging.em.commercians.com';
}
