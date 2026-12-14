/// Build 13: tenant API host is always the platform subdomain,
/// never the primary custom domain the platform lookup returns
/// (staging edge does not serve custom domains — Boss device proof
/// 2026-12-14: www.panjabiclub.com / www.zammam.com empty reply).
/// Slug persists with the active org so a stored custom host from
/// an older build self-heals; diagnostic line names failure kind.
library;

import 'package:ecomate_packing/app/app_config.dart';
import 'package:ecomate_packing/core/api/access_failure.dart';
import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/module_access_api.dart';
import 'package:ecomate_packing/core/api/tenant_api.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../fakes/fake_secure_storage.dart';

class _FakeApiClient extends ApiClient {
  _FakeApiClient(this.handler);

  final Future<Map<String, dynamic>> Function(Uri uri) handler;

  @override
  Future<Map<String, dynamic>> request({
    required String method,
    required Uri uri,
    Map<String, String>? headers,
    Object? body,
    String? origin,
    Duration? timeout,
  }) => handler(uri);
}

void main() {
  group('selectTenantApiHost', () {
    test('custom primary domain is replaced by platform subdomain', () {
      expect(
        AppConfig.selectTenantApiHost(
          slug: 'features-test-store',
          returnedHost: 'www.panjabiclub.com',
        ),
        'features-test-store.${AppConfig.tenantBaseDomain}',
      );
      expect(
        AppConfig.selectTenantApiHost(
          slug: 'canary-test-store',
          returnedHost: 'www.zammam.com',
        ),
        'canary-test-store.${AppConfig.tenantBaseDomain}',
      );
    });

    test('crossed subdomain from another tenant is overridden', () {
      expect(
        AppConfig.selectTenantApiHost(
          slug: 'canary-test-store',
          returnedHost: 'features-test-store.staging.faah.net',
        ),
        'canary-test-store.${AppConfig.tenantBaseDomain}',
      );
    });

    test('no valid slug falls back to returned host', () {
      expect(
        AppConfig.selectTenantApiHost(
          slug: '',
          returnedHost: 'www.panjabiclub.com',
        ),
        'www.panjabiclub.com',
      );
      expect(
        AppConfig.selectTenantApiHost(
          slug: 'bad slug!',
          returnedHost: 'www.panjabiclub.com',
        ),
        'www.panjabiclub.com',
      );
    });
  });

  test('tenant lookup returns subdomain host, not custom domain', () async {
    final api = TenantApi(
      _FakeApiClient(
        (_) async => {
          'id': 'tenant-1',
          'slug': 'features-test-store',
          'name': 'Features Test Store',
          'host': 'www.panjabiclub.com',
        },
      ),
    );
    final resolved = await api.resolveTenantHost('tenant-1');
    expect(
      resolved.host,
      'features-test-store.${AppConfig.tenantBaseDomain}',
    );
  });

  test('stored custom host self-heals via persisted slug', () async {
    final store = SessionStore(storage: newMapBackedSecureStorage());
    await store.saveActiveOrg(
      id: 'tenant-1',
      name: 'Features Test Store',
      slug: 'features-test-store',
      host: 'www.panjabiclub.com',
    );
    final org = await store.getActiveOrg();
    expect(org?.slug, 'features-test-store');

    final seen = <Uri>[];
    final accessApi = HttpModuleAccessApi(
      apiClient: _FakeApiClient((uri) async {
        seen.add(uri);
        return uri.path.endsWith('/auth/me')
            ? {
                'permissions': ['manage_packing'],
              }
            : {
                'features': ['admin_packing'],
              };
      }),
      sessionStore: store,
    );
    final access = await accessApi.loadAccess();
    expect(
      seen.map((u) => u.host).toSet(),
      {'features-test-store.${AppConfig.tenantBaseDomain}'},
    );
    expect(access.host, 'features-test-store.${AppConfig.tenantBaseDomain}');
  });

  test('sign-out clears slug with the org', () async {
    final store = SessionStore(storage: newMapBackedSecureStorage());
    await store.saveActiveOrg(
      id: 'tenant-1',
      name: 'Features Test Store',
      slug: 'features-test-store',
      host: 'www.panjabiclub.com',
    );
    await store.clearAll();
    expect(await store.getActiveOrg(), isNull);
  });

  group('diagnostic line names the failure kind', () {
    test('network failure shows kind + no-response', () {
      final failure = AccessFailure.fromError(
        const OfflineException(
          'You are offline.',
          'www.panjabiclub.com',
          '/api/auth/me',
        ),
      );
      expect(failure.reason, AccessFailureReason.network);
      expect(
        failure.diagnosticLine,
        'network · www.panjabiclub.com · /api/auth/me · no-response',
      );
    });

    test('unknown failure carries error type', () {
      final failure = AccessFailure.fromError(
        StateError('boom'),
        host: 'www.zammam.com',
        endpoint: '/api/auth/me',
      );
      expect(failure.reason, AccessFailureReason.unknown);
      expect(failure.diagnosticLine, contains('unknown'));
      expect(failure.diagnosticLine, contains('StateError'));
      expect(failure.diagnosticLine, contains('no-response'));
    });
  });
}
