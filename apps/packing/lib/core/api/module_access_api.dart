import 'dart:async';

import '../../app/app_config.dart';
import '../auth/session_store.dart';
import '../utils/logger.dart';
import 'access_failure.dart';
import 'api_client.dart';

/// Server-truth access for the active organization: the user's
/// effective permission keys plus the tenant package's active
/// feature keys.
///
/// Both already exist on the tenant backend:
/// - `GET /auth/me` → `{ ..., permissions: [...] }` (effective
///   permissions: role defaults, HR preset, module toggles).
/// - `GET /entitlements/public` → `{ features: [...] }` (package
///   features for this tenant).
class ModuleAccess {
  const ModuleAccess({
    required this.permissions,
    required this.features,
    this.host = '',
  });

  factory ModuleAccess.fromJson({
    required Map<String, dynamic> me,
    required Map<String, dynamic> entitlements,
    String host = '',
  }) {
    Set<String> keys(Object? value) {
      if (value is! List) return const <String>{};
      return value.whereType<String>().toSet();
    }

    return ModuleAccess(
      permissions: keys(me['permissions']),
      features: keys(entitlements['features']),
      host: host,
    );
  }

  final Set<String> permissions;
  final Set<String> features;

  /// Tenant host access was loaded from — diagnostics on the
  /// no-access screen when a module is denied.
  final String host;

  bool hasAnyPermission(Iterable<String> keys) =>
      keys.any(permissions.contains);

  /// `*` in entitlements means every feature (platform/owner
  /// packages) — honour it instead of exact-matching only.
  bool hasFeature(String key) {
    // Add-on slugs arrive hyphenated (`admin-hr`) while feature
    // keys are underscored (`admin_hr`) — normalize both sides
    // (root cause: attendance widget never showed for entitled
    // tenants, Boss 2026-12-28).
    String norm(String s) => s.replaceAll('-', '_');
    return features.contains('*') ||
        features.map(norm).contains(norm(key));
  }
}

abstract class ModuleAccessApi {
  /// Throws [AccessFailure] with the honest reason + diagnostic
  /// host/endpoint/status on any failure — never a bare error the
  /// UI has to guess at.
  Future<ModuleAccess> loadAccess();
}

class HttpModuleAccessApi implements ModuleAccessApi {
  HttpModuleAccessApi({required this.apiClient, required this.sessionStore});

  final ApiClient apiClient;
  final SessionStore sessionStore;

  @override
  Future<ModuleAccess> loadAccess() async {
    final org = await sessionStore.getActiveOrg();
    // Effective API host: platform subdomain from the slug, even if
    // an older build stored the custom domain (Build 13).
    final host = AppConfig.selectTenantApiHost(
      slug: org?.slug ?? '',
      returnedHost: org?.host ?? '',
    );
    if (host.isEmpty) {
      throw const AccessFailure(
        reason: AccessFailureReason.noOrganization,
        endpoint: 'organization host',
      );
    }
    final origin = host.startsWith('http') ? host : 'https://$host';
    final bareHost = Uri.parse(origin).host;
    Logger.debug('ModuleAccess', 'loading access from $bareHost');

    // Both calls start together, each bounded at 15s whole-request.
    // A /auth/me failure (401 above all) surfaces IMMEDIATELY — it
    // must not wait for a slow entitlements call (the old
    // Future.wait without eagerError delayed the error to the
    // slowest call). An entitlements failure waits for /auth/me so
    // it can never mask the auth result: me-ok + entitlements-down
    // reports the entitlements failure as its own server/network
    // reason, and me-down reports the auth failure.
    final completer = Completer<ModuleAccess>();
    Map<String, dynamic>? me;
    Map<String, dynamic>? entitlements;
    Object? entitlementsError;

    void maybeComplete() {
      if (completer.isCompleted || me == null) return;
      if (entitlements != null) {
        completer.complete(
          ModuleAccess.fromJson(
            me: me!,
            entitlements: entitlements!,
            host: bareHost,
          ),
        );
      } else if (entitlementsError != null) {
        completer.completeError(
          AccessFailure.fromError(
            entitlementsError!,
            host: bareHost,
            endpoint: '/api/entitlements/public',
          ),
        );
      }
    }

    unawaited(
      apiClient
          .request(
            method: 'GET',
            uri: Uri.parse('$origin/api/auth/me'),
            origin: origin,
            timeout: ApiClient.authTimeout,
          )
          .then<void>(
            (value) {
              me = value;
              maybeComplete();
            },
            onError: (Object error) {
              if (!completer.isCompleted) {
                completer.completeError(
                  AccessFailure.fromError(
                    error,
                    host: bareHost,
                    endpoint: '/api/auth/me',
                  ),
                );
              }
            },
          ),
    );
    unawaited(
      apiClient
          .request(
            method: 'GET',
            uri: Uri.parse('$origin/api/entitlements/public'),
            origin: origin,
            timeout: ApiClient.authTimeout,
          )
          .then<void>(
            (value) {
              entitlements = value;
              maybeComplete();
            },
            onError: (Object error) {
              entitlementsError = error;
              maybeComplete();
            },
          ),
    );
    return completer.future;
  }
}
