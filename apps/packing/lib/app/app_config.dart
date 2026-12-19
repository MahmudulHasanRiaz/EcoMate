/// Build-time environment configuration.
///
/// Environment is chosen with `--dart-define APP_ENV=staging|prod`,
/// never hard-coded per tenant.
///
/// Hosts verified against the repo mirror (2026-11-29):
/// - Auth hosts: `apps/auth-service/src/config.ts` trusted hosts
///   (`auth.staging.em.commercians.com`, `auth.em.commercians.com`).
/// - Platform-api hosts: staging `api.staging.em.commercians.com`;
///   production `api.em.commercians.com` (docs/production-setup.md
///   domain map, Boss 2026-12-12; the earlier `api.ecomate.bd` value
///   was superseded when the SaaS moved to em.commercians.com).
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
        ? 'https://api.em.commercians.com'
        : 'https://api.staging.em.commercians.com';
  }

  /// Platform tenant subdomain base for this environment:
  /// staging tenants live at `{slug}.staging.faah.net`, production
  /// at `{slug}.faah.net` (domain architecture, Boss 2026-11-22).
  static String get tenantBaseDomain =>
      isProduction ? 'faah.net' : 'staging.faah.net';

  /// Picks the host the app calls the tenant API on.
  ///
  /// The platform lookup returns the tenant's PRIMARY domain, and a
  /// verified custom domain auto-promotes to primary — so the lookup
  /// can hand back `www.tenant.com`. That host is storefront-facing:
  /// the staging edge serves only `*.staging.faah.net` tenant hosts,
  /// so a staging custom domain falls into the production catch-all
  /// and TLS is denied (empty reply — Build 12 device proof,
  /// 2026-12-14: www.panjabiclub.com / www.zammam.com). The tenant
  /// API therefore always goes to the platform subdomain derived
  /// from the tenant slug, which the edge serves in both
  /// environments and which cannot be crossed with another tenant.
  /// The returned host is used only when no valid slug is known.
  static String selectTenantApiHost({
    required String slug,
    required String returnedHost,
  }) {
    final cleanSlug = slug.trim().toLowerCase();
    if (RegExp(r'^[a-z0-9][a-z0-9-]*$').hasMatch(cleanSlug)) {
      return '$cleanSlug.$tenantBaseDomain';
    }
    return returnedHost.trim();
  }

  /// Console (platform-admin) host — the public source of the enabled
  /// social providers (`GET /api/public/oauth-providers`, same source
  /// the console login uses). Production `console.em.commercians.com`.
  static String get consoleHost => isProduction
      ? 'https://console.em.commercians.com'
      : 'https://saas.staging.em.commercians.com';
}
