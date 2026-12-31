import 'dart:async';

import '../api/api_client.dart';
import '../api/api_exceptions.dart';
import '../api/auth_api.dart';
import '../api/tenant_api.dart';
import '../utils/logger.dart';
import 'session_store.dart';

/// Auth state for the app shell / router guards.
enum AuthState {
  /// No usable session — show the login screen.
  unauthenticated,

  /// Signed in AND an active org is stored — the app is usable.
  authenticated,

  /// Signed in but no active org yet — show the org picker.
  needsOrg,
}

/// The signed-in user, from Better Auth `/get-session`.
class SessionUser {
  const SessionUser({required this.id, required this.email, this.name, this.image});

  factory SessionUser.fromJson(Map<String, dynamic> json) {
    return SessionUser(
      id: json['id'] as String? ?? '',
      email: json['email'] as String? ?? '',
      name: json['name'] as String?,
      // Better Auth user.image = manual/office-set photo (web
      // PersonAvatar first source); avatarUrl tolerated.
      image: (json['image'] ?? json['avatarUrl']) as String?,
    );
  }

  final String id;
  final String email;
  final String? name;
  final String? image;
}

/// One tenant the user belongs to, from `/organization/list`.
class OrgItem {
  const OrgItem({
    required this.id,
    required this.name,
    required this.slug,
    this.role,
  });

  factory OrgItem.fromJson(Map<String, dynamic> json) {
    return OrgItem(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? '',
      slug: json['slug'] as String? ?? '',
      role: json['role'] as String?,
    );
  }

  /// Tenant UUID — identical to the Better Auth organization id.
  final String id;
  final String name;
  final String slug;

  /// The user's role in this org, when the server reports it.
  final String? role;
}

/// Orchestrates [AuthApi] + [SessionStore].
///
/// Rules: a 401 anywhere clears the stored session and emits
/// [AuthState.unauthenticated]. There is no silent re-login — BA
/// sessions last 7 days and the user signs in again instead.
class AuthRepository {
  AuthRepository({
    required this.authApi,
    required this.sessionStore,
    this.tenantApi,
  });

  final AuthApi authApi;
  final SessionStore sessionStore;

  /// Optional: re-resolves the active org's tenant host on session
  /// restore (Build 12) so a stale/wrong stored host self-heals
  /// when platform-api now returns the correct primary host.
  final TenantApi? tenantApi;

  final _stateController = StreamController<AuthState>.broadcast();
  AuthState _state = AuthState.unauthenticated;

  AuthState get currentState => _state;

  /// Emits every state change. New listeners do not get a replay —
  /// read [currentState] for the current value.
  Stream<AuthState> get authState => _stateController.stream;

  SessionUser? _currentUser;
  SessionUser? get currentUser => _currentUser;

  /// Org roles seen on the last `/organization/list` (in-memory only).
  /// Display/diagnostic only — module access is permission + package
  /// based (see ModuleAccessApi), never role based.
  List<String> get currentRoles => List.unmodifiable(_roles);
  final List<String> _roles = [];

  void _emit(AuthState state) {
    _state = state;
    if (!_stateController.isClosed) {
      _stateController.add(state);
    }
  }

  /// Restores the session on app start: stored cookie → `/get-session`.
  Future<void> restoreSession() async {
    final cookie = await sessionStore.getSessionCookie();
    if (cookie == null || cookie.value.isEmpty) {
      _emit(AuthState.unauthenticated);
      return;
    }
    try {
      final user = await fetchSession();
      if (user == null) {
        await _clearSession();
        return;
      }
      final org = await sessionStore.getActiveOrg();
      if (org != null) {
        await _reResolveHost(org);
      }
      _emit(org == null ? AuthState.needsOrg : AuthState.authenticated);
    } on UnauthorizedException {
      await _clearSession();
    }
  }

  /// Email/password sign-in. Returns the session user on success.
  Future<SessionUser?> signInWithPassword(String email, String password) async {
    try {
      final response = await authApi.signInEmail(email, password);
      _throwIfTwoFactorChallenge(response);
      await _saveSessionFromResponse(response);
      final user = await fetchSession();
      await _emitPostSignInState();
      return user;
    } on UnauthorizedException catch (e) {
      // Wrong password is a credential judgement, not a dead session:
      // keep any stored session/state untouched and surface the
      // server's "Invalid email or password." as-is.
      if (e.code != 'INVALID_EMAIL_OR_PASSWORD') {
        await _clearSession();
      }
      rethrow;
    }
  }

  /// Signs in with a one-time social app code (from
  /// [SocialAuthService]): exchanges it for a session and loads the
  /// user, like any other sign-in. The exchange response carries the
  /// session cookie (Set-Cookie first, signed body token fallback —
  /// see [_saveSessionFromResponse]); there is no TOTP step here, the
  /// browser flow already passed the central 2FA page when required.
  Future<SessionUser?> signInWithSocialCode(String code) async {
    try {
      final response = await authApi.exchangeSocialAppCode(code);
      await _saveSessionFromResponse(response);
      final user = await fetchSession();
      await _emitPostSignInState();
      return user;
    } on UnauthorizedException {
      await _clearSession();
      rethrow;
    }
  }

  /// Sends a 6-digit sign-in code to [email].
  Future<void> sendEmailOtp(String email) async {
    await authApi.sendEmailOtp(email);
  }

  /// Signs in with a 6-digit email code. Returns the session user.
  Future<SessionUser?> signInWithEmailOtp(String email, String otp) async {
    try {
      final response = await authApi.signInEmailOtp(email, otp);
      _throwIfTwoFactorChallenge(response);
      await _saveSessionFromResponse(response);
      final user = await fetchSession();
      await _emitPostSignInState();
      return user;
    } on UnauthorizedException {
      await _clearSession();
      rethrow;
    }
  }

  /// Starts the OTP password-reset flow (sends the code).
  Future<void> requestPasswordReset(String email) async {
    await authApi.requestPasswordReset(email);
  }

  /// Completes the OTP password-reset flow.
  Future<void> resetPassword(
    String email,
    String otp,
    String newPassword,
  ) async {
    await authApi.resetPassword(email, otp, newPassword);
  }

  /// Loads the session user from `/get-session` and persists the
  /// identity. Returns `null` when there is no live session.
  /// Throws [UnauthorizedException] (after clearing) on a dead session.
  Future<SessionUser?> fetchSession() async {
    try {
      final response = await authApi.getSession();
      final userJson = response.bodyAsMap['user'];
      if (userJson is! Map<String, dynamic>) return null;
      final user = SessionUser.fromJson(userJson);
      _currentUser = user;
      await sessionStore.saveUser(
        email: user.email,
        name: user.name,
        image: user.image,
      );
      return user;
    } on UnauthorizedException {
      await _clearSession();
      rethrow;
    }
  }

  /// Signs out server-side and clears all local session state.
  /// Local sign-out proceeds even if the server call fails.
  Future<void> signOut() async {
    try {
      await authApi.signOut();
    } on ApiException catch (e) {
      Logger.error('AuthRepository', 'sign-out failed, clearing locally', e);
    }
    await _clearSession();
  }

  /// Tenants this user belongs to.
  Future<List<OrgItem>> listOrganizations() async {
    try {
      final response = await authApi.listOrganizations();
      final body = response.body;
      final List<dynamic> raw;
      if (body is List) {
        raw = body;
      } else if (body is Map<String, dynamic>) {
        raw = (body['organizations'] as List<dynamic>?) ?? const <dynamic>[];
      } else {
        raw = const <dynamic>[];
      }
      final orgs = raw
          .whereType<Map<String, dynamic>>()
          .map(OrgItem.fromJson)
          .toList(growable: false);
      _roles
        ..clear()
        ..addAll(orgs.map((o) => o.role).whereType<String>());
      return orgs;
    } on UnauthorizedException {
      await _clearSession();
      rethrow;
    }
  }

  /// Sets the active org server-side and persists it locally.
  /// [host] is the tenant host resolved via [TenantApi] — pass it when
  /// known so packing calls can reach the tenant host immediately.
  Future<void> setActiveOrganization(OrgItem org, {String? host}) async {
    try {
      await authApi.setActiveOrganization(org.id);
      await sessionStore.saveActiveOrg(
        id: org.id,
        name: org.name,
        slug: org.slug,
        host: host ?? '',
        role: org.role,
      );
      _emit(AuthState.authenticated);
    } on UnauthorizedException {
      await _clearSession();
      rethrow;
    }
  }

  /// Updates the stored host for the already-active org (after the
  /// [TenantApi] lookup resolves it).
  Future<void> updateActiveOrgHost(String host) async {
    final org = await sessionStore.getActiveOrg();
    if (org == null) return;
    await sessionStore.saveActiveOrg(
      id: org.id,
      name: org.name,
      slug: org.slug,
      host: host,
      role: org.role,
    );
  }

  Future<ActiveOrg?> get activeOrg => sessionStore.getActiveOrg();

  Future<void> _emitPostSignInState() async {
    final org = await sessionStore.getActiveOrg();
    _emit(org == null ? AuthState.needsOrg : AuthState.authenticated);
  }

  Future<void> _saveSessionFromResponse(ApiResponse response) async {
    final cookie = AuthApi.extractSessionCookie(response.headers);
    if (cookie != null) {
      await sessionStore.saveSessionCookie(cookie);
      return;
    }
    // No Set-Cookie to learn the name from: the auth host always uses
    // secure cookies, so store the body token under the secure name.
    final token = _sessionTokenFromBody(response.bodyAsMap);
    if (token != null && token.isNotEmpty) {
      await sessionStore.saveSessionCookie(
        SessionCookie(name: SessionCookie.defaultName, value: token),
      );
    }
  }

  static String? _sessionTokenFromBody(Map<String, dynamic> body) {
    // Better Auth 1.7.28 returns the session token at the TOP level of
    // the sign-in body — `{ token, user }` — on BOTH /sign-in/email and
    // /sign-in/email-otp (dist/api/routes/sign-in.mjs,
    // dist/plugins/email-otp/routes.mjs). There is no `session.token`
    // key; an earlier version of this fallback read only that key, so
    // it was dead on the OTP path whenever the Set-Cookie header was
    // not captured, and the next /get-session answered "no session".
    final topLevel = body['token'];
    if (topLevel is String && topLevel.isNotEmpty) return topLevel;
    final session = body['session'];
    if (session is Map<String, dynamic>) {
      final token = session['token'];
      if (token is String && token.isNotEmpty) return token;
    }
    return null;
  }

  /// A 200 `{ twoFactorRedirect: true }` means the server created no
  /// session (it deleted the fresh one and minted a 2FA challenge).
  /// Without this guard the caller falls through to `fetchSession`,
  /// which answers "no session", and the user sees the misleading
  /// "Could not load your session" error. The packing app has no TOTP
  /// step, so fail loudly and clearly instead.
  static void _throwIfTwoFactorChallenge(ApiResponse response) {
    if (response.bodyAsMap['twoFactorRedirect'] == true) {
      throw const ApiException(
        'Two-factor authentication is required for this account.',
      );
    }
  }

  bool _sessionExpiredNotice = false;

  /// True once after [expireSession] — the route guard reads and
  /// clears it so the login redirect carries the session-expired
  /// message instead of landing silently.
  bool consumeSessionExpiredNotice() {
    final notice = _sessionExpiredNotice;
    _sessionExpiredNotice = false;
    return notice;
  }

  /// A 401 at the module-access gate (or anywhere outside the auth
  /// calls): clear the dead session and emit unauthenticated; the
  /// guard redirects to login with the expired-session message.
  /// Build 11 looped on the no-access screen forever here.
  Future<void> expireSession() async {
    _sessionExpiredNotice = true;
    await _clearSession();
  }

  /// Best-effort host refresh on restore: 5s bound, any failure
  /// keeps the stored host (the gate diagnostics will name it).
  Future<void> _reResolveHost(ActiveOrg org) async {
    final api = tenantApi;
    if (api == null) return;
    try {
      final resolved = await api.resolveTenantHost(
        org.id,
        timeout: const Duration(seconds: 5),
      );
      if (resolved.host.isNotEmpty && resolved.host != org.host) {
        Logger.info(
          'AuthRepository',
          'tenant host updated ${org.host} -> ${resolved.host}',
        );
        await updateActiveOrgHost(resolved.host);
      }
    } catch (error) {
      Logger.error(
        'AuthRepository',
        'tenant host re-resolve failed, keeping ${org.host}',
        error,
      );
    }
  }

  Future<void> _clearSession() async {
    _currentUser = null;
    _roles.clear();
    await sessionStore.clearAll();
    _emit(AuthState.unauthenticated);
  }

  void dispose() {
    _stateController.close();
  }
}
