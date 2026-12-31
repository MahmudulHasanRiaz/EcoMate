import '../../app/app_config.dart';
import '../auth/session_store.dart';
import 'api_client.dart';
import 'api_exceptions.dart';

/// Better Auth 1.7.28 calls (ARCHITECTURE.md §4.1).
///
/// Base: `<auth-host>/api/better-auth`. The Flutter app calls the auth
/// host directly (no same-origin proxy exists on mobile).
///
/// Phone OTP is deliberately NOT implemented: the server forces
/// `phoneOtp: false` until the SMS gateway is live.
class AuthApi {
  AuthApi(
    this._client, {
    String? authHost,
    this._requestTimeout = ApiClient.authTimeout,
    this._retryDelay = const Duration(seconds: 1),
  }) : _authBase = Uri.parse(authHost ?? AppConfig.authHost)
           .resolve('api/better-auth/');

  final ApiClient _client;
  final Uri _authBase;
  final Duration _requestTimeout;
  final Duration _retryDelay;

  /// One retry on a connectivity failure (timeout / socket), mirroring
  /// the web login's network-error retries: a single slow first
  /// connection must not fail a correct sign-in with "Request timed
  /// out". A real HTTP answer (401 wrong password, 429 lockout, …)
  /// is a server judgement and is NEVER retried.
  Future<ApiResponse> _withConnectivityRetry(
    Future<ApiResponse> Function() call,
  ) async {
    try {
      return await call();
    } on OfflineException {
      if (_retryDelay > Duration.zero) {
        await Future<void>.delayed(_retryDelay);
      }
      return call();
    }
  }

  /// `POST /sign-in/email {email, password}`.
  /// The response headers carry the session cookie (see
  /// [extractSessionCookie]); the caller must persist it.
  Future<ApiResponse> signInEmail(String email, String password) {
    return _post('sign-in/email', {'email': email, 'password': password});
  }

  /// `POST /email-otp/send-verification-otp {email, type: 'sign-in'}`.
  Future<ApiResponse> sendEmailOtp(String email) {
    return _post('email-otp/send-verification-otp', {
      'email': email,
      'type': 'sign-in',
    });
  }

  /// `POST /sign-in/email-otp {email, otp}`.
  Future<ApiResponse> signInEmailOtp(String email, String otp) {
    return _post('sign-in/email-otp', {'email': email, 'otp': otp});
  }

  /// `POST /email-otp/request-password-reset {email}`.
  Future<ApiResponse> requestPasswordReset(String email) {
    return _post('email-otp/request-password-reset', {'email': email});
  }

  /// `POST /email-otp/reset-password {email, otp, password}`.
  Future<ApiResponse> resetPassword(
    String email,
    String otp,
    String newPassword,
  ) {
    return _post('email-otp/reset-password', {
      'email': email,
      'otp': otp,
      'password': newPassword,
    });
  }

  /// `POST /social/app-exchange {code}` — claims a one-time app handoff
  /// code (minted by the central host after a social sign-in) for a
  /// session. Returns `{token, cookieName, user}` where `token` is the
  /// SIGNED session-cookie value (`token.signature`) — the value the app
  /// sends back as a `Cookie` header. A raw token would be rejected by
  /// Better Auth's `getSignedCookie` on `/get-session`.
  Future<ApiResponse> exchangeSocialAppCode(String code) {
    // No connectivity retry: the app code is one-time, so a retry
    // after a lost response would only report "invalid code" for a
    // sign-in that may already have succeeded server-side.
    return _post('social/app-exchange', {'code': code}, retry: false);
  }

  /// `GET /get-session?disableCookieCache=true`.
  Future<ApiResponse> getSession() {
    return _withConnectivityRetry(
      () => _client.requestRaw(
        method: 'GET',
        uri: _authBase.resolve('get-session?disableCookieCache=true'),
        timeout: _requestTimeout,
      ),
    );
  }

  /// `POST /sign-out`.
  Future<ApiResponse> signOut() {
    return _post('sign-out', <String, dynamic>{});
  }

  /// `GET /organization/list` — the tenants this user belongs to.
  /// The body is a top-level JSON list; use [ApiResponse.body], not
  /// [ApiResponse.bodyAsMap].
  Future<ApiResponse> listOrganizations() {
    return _withConnectivityRetry(
      () => _client.requestRaw(
        method: 'GET',
        uri: _authBase.resolve('organization/list'),
        timeout: _requestTimeout,
      ),
    );
  }

  /// `POST /organization/set-active {organizationId}`.
  Future<ApiResponse> setActiveOrganization(String organizationId) {
    return _post('organization/set-active', {'organizationId': organizationId});
  }

  /// Every auth POST carries `Origin: <auth host>`. Better Auth 1.7.28
  /// enforces its origin/CSRF gate (`disableOriginCheck: false` on the
  /// auth service) and rejects an origin-less POST with 403
  /// "Missing or null Origin" — a native client sends no Origin by
  /// default, so the app must supply it. The auth host itself is in
  /// the service's trusted-hosts allowlist, so this origin passes.
  /// (Live bug 2026-12-01, Build #5: OTP send + social exchange both
  /// failed with exactly that error until this header was added.)
  Future<ApiResponse> _post(
    String path,
    Map<String, dynamic> body, {
    bool retry = true,
  }) {
    Future<ApiResponse> call() => _client.requestRaw(
      method: 'POST',
      uri: _authBase.resolve(path),
      body: body,
      origin: _authBase.origin,
      timeout: _requestTimeout,
    );
    return retry ? _withConnectivityRetry(call) : call();
  }

  /// Reads the Better Auth session cookie out of a `Set-Cookie` header.
  ///
  /// Returns the cookie WITH the name the server set it under — the
  /// `__Secure-` name when present, else the plain name. The name is
  /// part of the session: [ApiClient] sends the cookie back under this
  /// exact name, and Better Auth ignores it under any other name
  /// (ARCHITECTURE.md §4.2). Returns `null` when no session cookie is
  /// present. The regex anchors on the cookie name, so commas inside
  /// `Expires=...` dates cannot confuse it.
  static SessionCookie? extractSessionCookie(Map<String, String> headers) {
    String? raw;
    for (final entry in headers.entries) {
      if (entry.key.toLowerCase() == 'set-cookie') {
        raw = entry.value;
        break;
      }
    }
    if (raw == null || raw.isEmpty) return null;
    final secure = RegExp(
      r'(?:^|,)\s*__Secure-better-auth\.session_token=([^;]+)',
    ).firstMatch(raw);
    if (secure != null) {
      final value = secure.group(1);
      if (value != null && value.isNotEmpty) {
        return SessionCookie(name: SessionCookie.secureName, value: value);
      }
    }
    final plain = RegExp(r'(?:^|,)\s*better-auth\.session_token=([^;]+)')
        .firstMatch(raw);
    final value = plain?.group(1);
    if (value != null && value.isNotEmpty) {
      return SessionCookie(name: SessionCookie.plainName, value: value);
    }
    return null;
  }
}
