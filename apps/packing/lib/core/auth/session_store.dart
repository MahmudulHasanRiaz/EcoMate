import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// The currently active tenant (organization) for this device.
class ActiveOrg {
  const ActiveOrg({
    required this.id,
    required this.name,
    this.slug = '',
    this.host = '',
    this.role,
  });

  final String id;
  final String name;

  /// Tenant slug — derives the platform subdomain API host
  /// (AppConfig.selectTenantApiHost), so a stored custom-domain
  /// host from an older build can never strand the app.
  final String slug;

  /// Tenant host (no scheme), e.g. `canary.staging.faah.net`.
  /// Empty until [TenantApi] resolves it after org pick.
  final String host;

  /// The user's role in this org, when known (e.g. `packing_assistant`).
  final String? role;
}

/// The signed-in user, as last seen from `/get-session`.
class StoredUser {
  const StoredUser({required this.email, this.name, this.image});

  final String email;
  final String? name;
  final String? image;
}

/// A Better Auth session cookie: the name the server set it under, plus
/// its value. The name matters as much as the value: the auth host sets
/// `__Secure-better-auth.session_token` (`useSecureCookies: true` in
/// auth-service), and Better Auth only reads the cookie under the name
/// it set — sending the value under the plain name makes `/get-session`
/// answer "no session" (the 2026-11-30 OTP-login bug: sign-in
/// succeeded, session load failed). The name is therefore stored
/// alongside the value and sent back verbatim (ARCHITECTURE.md §4.2).
class SessionCookie {
  const SessionCookie({required this.name, required this.value});

  /// Name on an HTTPS host with `useSecureCookies: true` — the auth
  /// host, always.
  static const secureName = '__Secure-better-auth.session_token';

  /// Name on a plain-HTTP host without secure cookies.
  static const plainName = 'better-auth.session_token';

  /// Default when no name was stored (pre-fix builds stored the value
  /// only): the auth host always uses secure cookies, so the secure
  /// name is the right default — and it self-heals sessions stored by
  /// the old build, whose values already came from a `__Secure-`
  /// `Set-Cookie` header.
  static const defaultName = secureName;

  final String name;
  final String value;
}

/// Secure persistence: session cookie, active org, user identity.
///
/// The session is the [SessionCookie] the server set (name + value,
/// manual cookies — ARCHITECTURE.md §4.2). The [ApiClient] sends it as
/// a literal `Cookie` header on every call, under the stored name.
class SessionStore {
  SessionStore({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  // In-memory mirrors of the cookie + active org. Every HTTP call
  // used to re-read secure storage before writing to the socket:
  // endpoint org (5 sequential reads) + session cookie (2) +
  // cookie-host org again (5) = 12 platform-channel reads on the
  // send path. This store is the only writer (single instance in
  // bootstrap), so the mirror is updated on save/clear and the
  // first read populates it; secure storage stays the durable
  // copy across restarts.
  SessionCookie? _cookieCache;
  bool _cookieLoaded = false;
  ActiveOrg? _orgCache;
  bool _orgLoaded = false;

  static const _sessionCookieKey = 'better_auth_session_token';
  static const _sessionCookieNameKey = 'better_auth_session_cookie_name';
  static const _orgIdKey = 'active_org_id';
  static const _orgNameKey = 'active_org_name';
  static const _orgSlugKey = 'active_org_slug';
  static const _orgHostKey = 'active_org_host';
  static const _orgRoleKey = 'active_org_role';
  static const _userEmailKey = 'user_email';
  static const _userNameKey = 'user_name';
  static const _userImageKey = 'user_image';

  // -- Session cookie ------------------------------------------------------
  Future<void> saveSessionCookie(SessionCookie cookie) async {
    _cookieCache = cookie;
    _cookieLoaded = true;
    await _storage.write(key: _sessionCookieKey, value: cookie.value);
    await _storage.write(key: _sessionCookieNameKey, value: cookie.name);
  }

  /// The stored session cookie, or null when signed out. A value
  /// stored by a pre-fix build (no name key) reads back under
  /// [SessionCookie.defaultName] — the secure name.
  Future<SessionCookie?> getSessionCookie() async {
    if (_cookieLoaded) return _cookieCache;
    final reads = await Future.wait<String?>(<Future<String?>>[
      _storage.read(key: _sessionCookieKey),
      _storage.read(key: _sessionCookieNameKey),
    ]);
    final value = reads[0];
    _cookieCache = (value == null || value.isEmpty)
        ? null
        : SessionCookie(
            name: reads[1] ?? SessionCookie.defaultName,
            value: value,
          );
    _cookieLoaded = true;
    return _cookieCache;
  }

  Future<void> clearSessionCookie() async {
    _cookieCache = null;
    _cookieLoaded = true;
    await _storage.delete(key: _sessionCookieKey);
    await _storage.delete(key: _sessionCookieNameKey);
  }

  // -- Active organization ---------------------------------------------------
  Future<void> saveActiveOrg({
    required String id,
    required String name,
    String slug = '',
    String host = '',
    String? role,
  }) async {
    _orgCache = ActiveOrg(
      id: id,
      name: name,
      slug: slug,
      host: host,
      role: role,
    );
    _orgLoaded = true;
    await _storage.write(key: _orgIdKey, value: id);
    await _storage.write(key: _orgNameKey, value: name);
    await _storage.write(key: _orgSlugKey, value: slug);
    await _storage.write(key: _orgHostKey, value: host);
    if (role == null) {
      await _storage.delete(key: _orgRoleKey);
    } else {
      await _storage.write(key: _orgRoleKey, value: role);
    }
  }

  Future<ActiveOrg?> getActiveOrg() async {
    if (_orgLoaded) return _orgCache;
    final reads = await Future.wait<String?>(<Future<String?>>[
      _storage.read(key: _orgIdKey),
      _storage.read(key: _orgNameKey),
      _storage.read(key: _orgSlugKey),
      _storage.read(key: _orgHostKey),
      _storage.read(key: _orgRoleKey),
    ]);
    final id = reads[0];
    _orgCache = (id == null || id.isEmpty)
        ? null
        : ActiveOrg(
            id: id,
            name: reads[1] ?? '',
            slug: reads[2] ?? '',
            host: reads[3] ?? '',
            role: reads[4],
          );
    _orgLoaded = true;
    return _orgCache;
  }

  Future<void> clearActiveOrg() async {
    _orgCache = null;
    _orgLoaded = true;
    await _storage.delete(key: _orgIdKey);
    await _storage.delete(key: _orgNameKey);
    await _storage.delete(key: _orgSlugKey);
    await _storage.delete(key: _orgHostKey);
    await _storage.delete(key: _orgRoleKey);
  }

  // -- User ------------------------------------------------------------------
  Future<void> saveUser({required String email, String? name, String? image}) async {
    await _storage.write(key: _userEmailKey, value: email);
    if (name == null) {
      await _storage.delete(key: _userNameKey);
    } else {
      await _storage.write(key: _userNameKey, value: name);
    }
    if (image == null || image.isEmpty) {
      await _storage.delete(key: _userImageKey);
    } else {
      await _storage.write(key: _userImageKey, value: image);
    }
  }

  Future<StoredUser?> getUser() async {
    final email = await _storage.read(key: _userEmailKey);
    if (email == null || email.isEmpty) return null;
    final name = await _storage.read(key: _userNameKey);
    final image = await _storage.read(key: _userImageKey);
    return StoredUser(email: email, name: name, image: image);
  }

  Future<void> clearUser() async {
    await _storage.delete(key: _userEmailKey);
    await _storage.delete(key: _userNameKey);
    await _storage.delete(key: _userImageKey);
  }

  /// Clears everything — used on sign-out and on any 401.
  Future<void> clearAll() async {
    _cookieCache = null;
    _cookieLoaded = true;
    _orgCache = null;
    _orgLoaded = true;
    await _storage.deleteAll();
  }
}
