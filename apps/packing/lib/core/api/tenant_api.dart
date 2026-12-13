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

  /// Primary host, e.g. `canary.staging.faah.net` (no scheme).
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
    return TenantHost.fromJson(json);
  }
}
