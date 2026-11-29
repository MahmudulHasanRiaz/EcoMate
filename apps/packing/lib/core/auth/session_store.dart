import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// The currently active tenant (organization) for this device.
class ActiveOrg {
  const ActiveOrg({required this.id, required this.name, this.host = '', this.role});

  final String id;
  final String name;

  /// Tenant host (no scheme), e.g. `canary.staging.faah.net`.
  /// Empty until [TenantApi] resolves it after org pick.
  final String host;

  /// The user's role in this org, when known (e.g. `packing_assistant`).
  final String? role;
}

/// The signed-in user, as last seen from `/get-session`.
class StoredUser {
  const StoredUser({required this.email, this.name});

  final String email;
  final String? name;
}

/// Secure persistence: session cookie, active org, user identity.
///
/// The session is the raw `better-auth.session_token` value (manual
/// cookies — ARCHITECTURE.md §4.2). The [ApiClient] sends it as a
/// literal `Cookie` header on every call.
class SessionStore {
  SessionStore({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  static const _sessionCookieKey = 'better_auth_session_token';
  static const _orgIdKey = 'active_org_id';
  static const _orgNameKey = 'active_org_name';
  static const _orgHostKey = 'active_org_host';
  static const _orgRoleKey = 'active_org_role';
  static const _userEmailKey = 'user_email';
  static const _userNameKey = 'user_name';

  // -- Session cookie ------------------------------------------------------
  Future<void> saveSessionCookie(String value) {
    return _storage.write(key: _sessionCookieKey, value: value);
  }

  Future<String?> getSessionCookie() {
    return _storage.read(key: _sessionCookieKey);
  }

  Future<void> clearSessionCookie() {
    return _storage.delete(key: _sessionCookieKey);
  }

  // -- Active organization ---------------------------------------------------
  Future<void> saveActiveOrg({
    required String id,
    required String name,
    String host = '',
    String? role,
  }) async {
    await _storage.write(key: _orgIdKey, value: id);
    await _storage.write(key: _orgNameKey, value: name);
    await _storage.write(key: _orgHostKey, value: host);
    if (role == null) {
      await _storage.delete(key: _orgRoleKey);
    } else {
      await _storage.write(key: _orgRoleKey, value: role);
    }
  }

  Future<ActiveOrg?> getActiveOrg() async {
    final id = await _storage.read(key: _orgIdKey);
    if (id == null || id.isEmpty) return null;
    final name = await _storage.read(key: _orgNameKey) ?? '';
    final host = await _storage.read(key: _orgHostKey) ?? '';
    final role = await _storage.read(key: _orgRoleKey);
    return ActiveOrg(id: id, name: name, host: host, role: role);
  }

  Future<void> clearActiveOrg() async {
    await _storage.delete(key: _orgIdKey);
    await _storage.delete(key: _orgNameKey);
    await _storage.delete(key: _orgHostKey);
    await _storage.delete(key: _orgRoleKey);
  }

  // -- User ------------------------------------------------------------------
  Future<void> saveUser({required String email, String? name}) async {
    await _storage.write(key: _userEmailKey, value: email);
    if (name == null) {
      await _storage.delete(key: _userNameKey);
    } else {
      await _storage.write(key: _userNameKey, value: name);
    }
  }

  Future<StoredUser?> getUser() async {
    final email = await _storage.read(key: _userEmailKey);
    if (email == null || email.isEmpty) return null;
    final name = await _storage.read(key: _userNameKey);
    return StoredUser(email: email, name: name);
  }

  Future<void> clearUser() async {
    await _storage.delete(key: _userEmailKey);
    await _storage.delete(key: _userNameKey);
  }

  /// Clears everything — used on sign-out and on any 401.
  Future<void> clearAll() async {
    await _storage.deleteAll();
  }
}
