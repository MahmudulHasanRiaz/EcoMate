import 'dart:convert';

import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/api/social_providers_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:ecomate_packing/core/auth/social_auth_service.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:mocktail/mocktail.dart';

import '../../fakes/fake_secure_storage.dart';

class MockAuthApi extends Mock implements AuthApi {}

class MockAuthRepository extends Mock implements AuthRepository {}

ApiResponse _okResponse({
  Object? body,
  Map<String, String> headers = const <String, String>{},
}) {
  return ApiResponse(body: body, headers: headers, statusCode: 200);
}

/// Fake system-browser launcher: returns a canned callback URL, or
/// throws a canned error (e.g. a PlatformException for cancellation).
class FakeLauncher implements SocialWebAuthLauncher {
  FakeLauncher({this.result, this.error});

  final Uri? result;
  final Object? error;
  Uri? lastUrl;
  String? lastScheme;

  @override
  Future<Uri> authenticate({required Uri url, required String callbackUrlScheme}) async {
    lastUrl = url;
    lastScheme = callbackUrlScheme;
    if (error != null) throw error!;
    return result!;
  }
}

void main() {
  group('SocialProviderId.parseList', () {
    test('canonical order, unknown ids dropped, de-duplicated', () {
      expect(
        SocialProviderId.parseList(['facebook', 'google', 'unknown', 'google', 'github']),
        [SocialProviderId.google, SocialProviderId.github, SocialProviderId.facebook],
      );
    });

    test('non-list input yields an empty list', () {
      expect(SocialProviderId.parseList(null), isEmpty);
      expect(SocialProviderId.parseList('google'), isEmpty);
      expect(SocialProviderId.parseList([42]), isEmpty);
    });

    test('labels and assets', () {
      expect(SocialProviderId.google.label, 'Google');
      expect(SocialProviderId.github.label, 'GitHub');
      expect(SocialProviderId.facebook.label, 'Facebook');
      // GitHub ships in two inks: near-black on light, white on dark.
      expect(
        SocialProviderId.github.asset(isDark: false),
        'assets/social/provider_github.svg',
      );
      expect(
        SocialProviderId.github.asset(isDark: true),
        'assets/social/provider_github_white.svg',
      );
      expect(
        SocialProviderId.google.asset(isDark: true),
        'assets/social/provider_google.svg',
      );
    });
  });

  group('SocialProvidersApi.fetchProviders', () {
    SocialProvidersApi apiWith(http.Client client) {
      return SocialProvidersApi(
        client: client,
        consoleHost: 'https://saas.staging.em.commercians.com',
      );
    }

    test('parses the platform public endpoint, canonical order', () async {
      final client = _StaticClient(
        '{"providers":["facebook","google"],"centralAuthHost":"https://auth.staging.em.commercians.com"}',
      );
      final result = await apiWith(client).fetchProviders();

      expect(result.providers, [SocialProviderId.google, SocialProviderId.facebook]);
      expect(result.centralAuthHost, 'https://auth.staging.em.commercians.com');
      expect(
        client.lastUri.toString(),
        'https://saas.staging.em.commercians.com/api/public/oauth-providers',
      );
    });

    test('fail-closed: non-200 yields an empty list', () async {
      final client = _StaticClient('oops', status: 500);
      final result = await apiWith(client).fetchProviders();
      expect(result.providers, isEmpty);
    });

    test('fail-closed: malformed body yields an empty list', () async {
      final client = _StaticClient('not json');
      final result = await apiWith(client).fetchProviders();
      expect(result.providers, isEmpty);
    });

    test('fail-closed: client error yields an empty list', () async {
      final client = _ThrowingClient();
      final result = await apiWith(client).fetchProviders();
      expect(result.providers, isEmpty);
    });
  });

  group('SocialAuthService.startUrl', () {
    test('provider + https app-return marker on the central host', () {
      final url = SocialAuthService.startUrl(
        provider: SocialProviderId.google,
        centralAuthHost: 'https://auth.staging.em.commercians.com',
      );
      expect(url.toString(), startsWith('https://auth.staging.em.commercians.com/auth/social/start?'));
      expect(url.queryParameters['provider'], 'google');
      expect(
        url.queryParameters['rt'],
        'https://auth.staging.em.commercians.com/auth/social/app-return',
      );
    });

    test('empty central host falls back to the configured auth host', () {
      final url = SocialAuthService.startUrl(
        provider: SocialProviderId.github,
        centralAuthHost: '',
      );
      expect(url.host, 'auth.staging.em.commercians.com');
    });
  });

  group('SocialAuthService.signInWithProvider', () {
    late MockAuthRepository repo;
    late SocialAuthService service;
    late FakeLauncher launcher;

    SocialAuthService buildService({required FakeLauncher fakeLauncher}) {
      final providersApi = SocialProvidersApi(
        client: _StaticClient(
          '{"providers":["google","github","facebook"],"centralAuthHost":"https://auth.staging.em.commercians.com"}',
        ),
        consoleHost: 'https://saas.staging.em.commercians.com',
      );
      return SocialAuthService(
        providersApi: providersApi,
        authRepository: repo,
        launcher: fakeLauncher,
      );
    }

    setUp(() {
      repo = MockAuthRepository();
    });

    test('code callback exchanges and returns the user', () async {
      final code = 'a' * 64;
      launcher = FakeLauncher(result: Uri.parse('ecomate://auth/social?code=$code'));
      service = buildService(fakeLauncher: launcher);
      when(
        () => repo.signInWithSocialCode(any()),
      ).thenAnswer(
        (_) async => const SessionUser(id: 'u1', email: 'packer@example.com'),
      );

      final user = await service.signInWithProvider(SocialProviderId.google);

      expect(user?.email, 'packer@example.com');
      verify(() => repo.signInWithSocialCode(code)).called(1);
      expect(launcher.lastScheme, 'ecomate');
      expect(launcher.lastUrl?.queryParameters['provider'], 'google');
    });

    test('error=cancelled is a silent cancel, repo never called', () async {
      launcher = FakeLauncher(
        result: Uri.parse('ecomate://auth/social?error=cancelled'),
      );
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.google),
        throwsA(isA<SocialSignInCancelled>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });

    test('error=access_denied is a silent cancel', () async {
      launcher = FakeLauncher(
        result: Uri.parse('ecomate://auth/social?error=access_denied'),
      );
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.github),
        throwsA(isA<SocialSignInCancelled>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });

    test('other callback errors are real failures', () async {
      launcher = FakeLauncher(
        result: Uri.parse('ecomate://auth/social?error=server_error'),
      );
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.google),
        throwsA(isA<ApiException>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });

    test('callback without a code is a silent cancel', () async {
      launcher = FakeLauncher(result: Uri.parse('ecomate://auth/social'));
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.google),
        throwsA(isA<SocialSignInCancelled>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });

    test('browser cancellation (PlatformException) is a silent cancel', () async {
      launcher = FakeLauncher(
        error: PlatformException(code: 'CANCELED', message: 'User cancelled'),
      );
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.google),
        throwsA(isA<SocialSignInCancelled>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });

    test('other browser errors are real failures', () async {
      launcher = FakeLauncher(
        error: PlatformException(code: 'ERROR', message: 'boom'),
      );
      service = buildService(fakeLauncher: launcher);

      await expectLater(
        service.signInWithProvider(SocialProviderId.google),
        throwsA(isA<ApiException>()),
      );
      verifyNever(() => repo.signInWithSocialCode(any()));
    });
  });

  group('AuthRepository.signInWithSocialCode', () {
    late MockAuthApi authApi;
    late SessionStore store;
    late AuthRepository repo;

    setUp(() {
      authApi = MockAuthApi();
      store = SessionStore(storage: newMapBackedSecureStorage());
      repo = AuthRepository(authApi: authApi, sessionStore: store);
    });

    tearDown(() {
      repo.dispose();
    });

    ApiResponse sessionResponse() {
      return _okResponse(
        body: {
          'session': {'id': 'sess-1'},
          'user': {'id': 'user-1', 'email': 'packer@example.com', 'name': 'Ana Packer'},
        },
      );
    }

    test('exchange body token is stored under the secure name', () async {
      // The exchange returns the SIGNED cookie value (`token.signature`),
      // not the raw token — that is what /get-session accepts.
      when(() => authApi.exchangeSocialAppCode(any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'token': 'tok-raw.sig-abc',
            'cookieName': '__Secure-better-auth.session_token',
            'user': {'id': 'user-1', 'email': 'packer@example.com'},
          },
        ),
      );
      when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

      final user = await repo.signInWithSocialCode('a' * 64);

      expect(user?.email, 'packer@example.com');
      final cookie = await store.getSessionCookie();
      expect(cookie?.value, 'tok-raw.sig-abc');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('exchange Set-Cookie wins over the body token', () async {
      when(() => authApi.exchangeSocialAppCode(any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'token': 'tok-body.sig',
            'cookieName': '__Secure-better-auth.session_token',
            'user': {'id': 'user-1', 'email': 'packer@example.com'},
          },
          headers: {
            'set-cookie':
                '__Secure-better-auth.session_token=tok-cookie.sig; Path=/; HttpOnly; Secure',
          },
        ),
      );
      when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

      await repo.signInWithSocialCode('a' * 64);

      final cookie = await store.getSessionCookie();
      expect(cookie?.value, 'tok-cookie.sig');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('exchange failure clears the session and rethrows', () async {
      when(
        () => authApi.exchangeSocialAppCode(any()),
      ).thenThrow(const UnauthorizedException());

      await expectLater(
        repo.signInWithSocialCode('a' * 64),
        throwsA(isA<UnauthorizedException>()),
      );
      expect(await store.getSessionCookie(), isNull);
    });
  });
}

/// Minimal http.Client that always answers with [body] + [status],
/// recording the requested URI.
class _StaticClient extends http.BaseClient {
  _StaticClient(this.body, {this.status = 200});

  final String body;
  final int status;
  Uri? lastUri;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    lastUri = request.url;
    final stream = Stream.value(utf8.encode(body));
    return http.StreamedResponse(stream, status, headers: {
      'content-type': 'application/json',
    });
  }
}

/// http.Client that always throws (offline).
class _ThrowingClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    throw http.ClientException('offline');
  }
}
