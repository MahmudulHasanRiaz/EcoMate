import '../../app/app_config.dart';
import 'api_client.dart';

/// A tenant's public host, as returned by platform-api.
class TenantHost {
  const TenantHost({
    required this.id,
    required this.slug,
    required this.name,
    required this.host,
  });

  factory TenantHost.fromJson(Map<String, dynamic> json) {
    return TenantHost(
      id: json['id'] as String? ?? '',
      slug: json['slug'] as String? ?? '',
      name: json['name'] as String? ?? '',
      host: json['host'] as String? ?? '',
    );
  }

  /// Tenant UUID — identical to the Better Auth organization id.
  final String id;
  final String slug;
  final String name;

  /// Tenant API host (no scheme): the platform subdomain, e.g.
  /// `canary-test-store.staging.faah.net` — never the custom domain.
  final String host;
}

/// platform-api public tenant lookup (ARCHITECTURE.md §3).
///
/// `GET {platformApiHost}/api/public/tenants/:id/host` — public, no auth.
/// This endpoint is being built in parallel by another agent in
/// platform-api; this client codes against the §3 contract.
class TenantApi {
  TenantApi(this._client, {String? platformApiHost})
    : _base = Uri.parse(platformApiHost ?? AppConfig.platformApiHost);

  final ApiClient _client;
  final Uri _base;

  Future<TenantHost> resolveTenantHost(
    String organizationId, {
    Duration timeout = ApiClient.authTimeout,
  }) async {
    final uri = _base.resolve('api/public/tenants/$organizationId/host');
    final json = await _client.request(
      method: 'GET',
      uri: uri,
      timeout: timeout,
    );
    final resolved = TenantHost.fromJson(json);
    // Never call the tenant API on the primary (possibly custom)
    // domain — see AppConfig.selectTenantApiHost.
    return TenantHost(
      id: resolved.id,
      slug: resolved.slug,
      name: resolved.name,
      host: AppConfig.selectTenantApiHost(
        slug: resolved.slug,
        returnedHost: resolved.host,
      ),
    );
  }
}
