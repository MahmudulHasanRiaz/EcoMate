import '../auth/session_store.dart';
import 'api_client.dart';
import 'api_exceptions.dart';

/// Server-truth access for the active store: the user's effective
/// permission keys plus the tenant package's active feature keys.
///
/// Both already exist on the tenant backend:
/// - `GET /auth/me` → `{ ..., permissions: [...] }` (effective
///   permissions: role defaults, HR preset, module toggles).
/// - `GET /entitlements/public` → `{ features: [...] }` (package
///   features for this tenant).
class ModuleAccess {
  const ModuleAccess({required this.permissions, required this.features});

  factory ModuleAccess.fromJson({
    required Map<String, dynamic> me,
    required Map<String, dynamic> entitlements,
  }) {
    Set<String> keys(Object? value) {
      if (value is! List) return const <String>{};
      return value.whereType<String>().toSet();
    }

    return ModuleAccess(
      permissions: keys(me['permissions']),
      features: keys(entitlements['features']),
    );
  }

  final Set<String> permissions;
  final Set<String> features;

  bool hasAnyPermission(Iterable<String> keys) =>
      keys.any(permissions.contains);

  bool hasFeature(String key) => features.contains(key);
}

abstract class ModuleAccessApi {
  Future<ModuleAccess> loadAccess();
}

class HttpModuleAccessApi implements ModuleAccessApi {
  HttpModuleAccessApi({required this.apiClient, required this.sessionStore});

  final ApiClient apiClient;
  final SessionStore sessionStore;

  @override
  Future<ModuleAccess> loadAccess() async {
    final org = await sessionStore.getActiveOrg();
    final host = org?.host ?? '';
    if (host.isEmpty) {
      throw const ApiException('No active store selected. Pick a store first.');
    }
    final origin = host.startsWith('http') ? host : 'https://$host';
    final results = await Future.wait<Map<String, dynamic>>([
      apiClient.request(
        method: 'GET',
        uri: Uri.parse('$origin/api/auth/me'),
        origin: origin,
      ),
      apiClient.request(
        method: 'GET',
        uri: Uri.parse('$origin/api/entitlements/public'),
        origin: origin,
      ),
    ]);
    return ModuleAccess.fromJson(me: results[0], entitlements: results[1]);
  }
}
