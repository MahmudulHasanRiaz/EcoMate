import 'package:flutter/services.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';

import '../../app/app_config.dart';
import '../api/api_exceptions.dart';
import '../api/social_providers_api.dart';
import 'auth_repository.dart';

/// Thrown when the user backs out of the social flow (closes the
/// browser, taps Cancel, or denies the provider). The login page
/// swallows this silently — no error text for an intentional cancel.
class SocialSignInCancelled implements Exception {
  const SocialSignInCancelled();
}

/// Opens the system browser for one social sign-in and completes the
/// exchange. Separated from [SocialAuthService] so tests can fake the
/// browser round-trip without flutter_web_auth_2.
abstract class SocialWebAuthLauncher {
  /// Opens [url] and resolves with the callback URL the browser was
  /// redirected to (e.g. `ecomate://auth/social?code=...`).
  Future<Uri> authenticate({
    required Uri url,
    required String callbackUrlScheme,
  });
}

/// Production launcher: `flutter_web_auth_2` (Custom Tabs on Android,
/// ASWebAuthenticationSession on iOS). The custom scheme `ecomate` is
/// registered in AndroidManifest + the iOS/macOS Info.plists.
class FlutterWebAuthLauncher implements SocialWebAuthLauncher {
  @override
  Future<Uri> authenticate({
    required Uri url,
    required String callbackUrlScheme,
  }) async {
    final result = await FlutterWebAuth2.authenticate(
      url: url.toString(),
      callbackUrlScheme: callbackUrlScheme,
    );
    return Uri.parse(result);
  }
}

/// Social sign-in for the app login.
///
/// Flow (same central flow as the web logins, with an app return):
/// 1. Providers come from the platform public endpoint (configured
///    only — unconfigured providers never render).
/// 2. Tap opens the system browser at
///    `{centralAuthHost}/auth/social/start?provider=X&rt={app-return}`,
///    where the return-to is the https marker
///    `{centralAuthHost}/auth/social/app-return` — the central host's
///    own path, which `validateReturnTo` accepts without a tenant
///    registry lookup.
/// 3. After the provider (and TOTP, when the operator has it) the
///    central host mints a one-time app code and redirects to the
///    custom scheme `ecomate://auth/social?code=...`.
/// 4. The app exchanges the code for a session via
///    `POST /social/app-exchange` ([AuthRepository.signInWithSocialCode])
///    and continues through the normal post-login path (org picker).
///
/// The session lands in the same [SessionStore] as password/OTP
/// sign-ins — the token from the exchange is the SIGNED cookie value,
/// so `/get-session` accepts it (a raw token would be rejected by
/// `getSignedCookie`).
class SocialAuthService {
  SocialAuthService({
    required this.providersApi,
    required this.authRepository,
    SocialWebAuthLauncher? launcher,
    this._retryDelay = const Duration(seconds: 2),
  }) : _launcher = launcher ?? FlutterWebAuthLauncher();

  final SocialProvidersApi providersApi;
  final AuthRepository authRepository;
  final SocialWebAuthLauncher _launcher;
  final Duration _retryDelay;

  /// The custom scheme the central host redirects back to.
  static const callbackScheme = 'ecomate';

  SocialProvidersResult? _cached;

  /// Enabled providers. A successful load is cached for the app
  /// session; a FAILED load is retried (3 attempts) and never cached,
  /// so a slow first connection cannot hide the Google button until
  /// the app is restarted — the next call (e.g. returning to the
  /// email step) tries again. Still never throws: persistent failure
  /// yields an empty, not-loaded result.
  Future<SocialProvidersResult> loadProviders() async {
    final cached = _cached;
    if (cached != null) return cached;
    var result = await providersApi.fetchProviders();
    for (var attempt = 1; attempt < 3 && !result.loaded; attempt++) {
      if (_retryDelay > Duration.zero) {
        await Future<void>.delayed(_retryDelay);
      }
      result = await providersApi.fetchProviders();
    }
    if (result.loaded) _cached = result;
    return result;
  }

  /// The central start URL for [provider]. The return-to is the https
  /// app-return marker on the central host itself.
  static Uri startUrl({
    required SocialProviderId provider,
    required String centralAuthHost,
  }) {
    final host = centralAuthHost.isNotEmpty
        ? centralAuthHost
        : AppConfig.authHost;
    final appReturn = Uri.parse(host).resolve('auth/social/app-return');
    return Uri.parse(host)
        .resolve('auth/social/start')
        .replace(
          queryParameters: {
            'provider': provider.name,
            'rt': appReturn.toString(),
          },
        );
  }

  /// Runs one provider's sign-in in the system browser, exchanges the
  /// returned code for a session, and returns the signed-in user.
  /// Throws [SocialSignInCancelled] when the user backs out, or
  /// [ApiException] when the sign-in itself fails.
  Future<SessionUser?> signInWithProvider(SocialProviderId provider) async {
    final loaded = await loadProviders();
    final url = startUrl(
      provider: provider,
      centralAuthHost: loaded.centralAuthHost,
    );
    final Uri result;
    try {
      result = await _launcher.authenticate(
        url: url,
        callbackUrlScheme: callbackScheme,
      );
    } on PlatformException catch (e) {
      if (_looksCancelled(e)) throw const SocialSignInCancelled();
      throw const ApiException('Social sign-in failed. Please try again.');
    }
    final error = result.queryParameters['error'];
    if (error != null && error.isNotEmpty) {
      // The user backed out (or denied the provider) — silent cancel.
      // Any other error is a real failure.
      if (error == 'cancelled' || error == 'access_denied') {
        throw const SocialSignInCancelled();
      }
      if (error == 'account_not_linked') {
        throw const ApiException(
          'That social account uses a different email than your EcoMate account. Sign in with the social account for your EcoMate email, or use your password.',
        );
      }
      throw const ApiException('Social sign-in failed. Please try again.');
    }
    final code = result.queryParameters['code'];
    if (code == null || code.isEmpty) {
      // No code and no error: the flow ended without completing.
      throw const SocialSignInCancelled();
    }
    return authRepository.signInWithSocialCode(code);
  }

  static bool _looksCancelled(PlatformException e) {
    final haystack = '${e.code} ${e.message ?? ''}'.toLowerCase();
    return haystack.contains('cancel');
  }
}
