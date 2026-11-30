import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../fakes/fake_secure_storage.dart';

class MockAuthApi extends Mock implements AuthApi {}

ApiResponse _okResponse({
  Object? body,
  Map<String, String> headers = const <String, String>{},
}) {
  return ApiResponse(body: body, headers: headers, statusCode: 200);
}

/// OTP sign-in session regression tests (2026-11-30, Build #4 report).
///
/// Root cause of the live failure, proven against the Better Auth
/// 1.7.28 source (`dist/plugins/email-otp/routes.mjs`,
/// `dist/api/routes/sign-in.mjs`): BOTH sign-in endpoints return the
/// session token at the TOP level of the JSON body —
/// `{ token: <session token>, user: {...} }` — there is NO
/// `session.token` key. The app's body-token fallback only read
/// `body['session']['token']`, so on the OTP path the fallback was
/// dead: whenever the `Set-Cookie` header was not captured, the
/// session was lost and the next `/get-session` answered "no session"
/// ("Could not load your session. Please sign in again."). These
/// tests pin the exact live response shapes, with and without
/// `Set-Cookie`.
void main() {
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

  group('email-OTP sign-in session capture', () {
    test('OTP response {token, user} without Set-Cookie still saves the session', () async {
      when(() => authApi.signInEmailOtp(any(), any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'token': 'tok-otp',
            'user': {'id': 'user-1', 'email': 'packer@example.com'},
          },
        ),
      );
      when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

      final user = await repo.signInWithEmailOtp('packer@example.com', '123456');

      expect(user?.email, 'packer@example.com');
      final cookie = await store.getSessionCookie();
      expect(cookie?.value, 'tok-otp');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('OTP response with Set-Cookie still stores the cookie by name', () async {
      when(() => authApi.signInEmailOtp(any(), any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'token': 'tok-otp',
            'user': {'id': 'user-1', 'email': 'packer@example.com'},
          },
          headers: {
            'set-cookie':
                '__Secure-better-auth.session_token=tok-cookie; Path=/; HttpOnly; Secure',
          },
        ),
      );
      when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

      await repo.signInWithEmailOtp('packer@example.com', '123456');

      // The cookie wins over the body token when both are present.
      final cookie = await store.getSessionCookie();
      expect(cookie?.value, 'tok-cookie');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('OTP response with a two-factor challenge throws a clear error', () async {
      when(() => authApi.signInEmailOtp(any(), any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'twoFactorRedirect': true,
            'twoFactorMethods': ['totp'],
          },
        ),
      );

      await expectLater(
        repo.signInWithEmailOtp('packer@example.com', '123456'),
        throwsA(
          isA<ApiException>().having(
            (e) => e.message,
            'message',
            contains('Two-factor'),
          ),
        ),
      );
      expect(await store.getSessionCookie(), isNull);
      verifyNever(() => authApi.getSession());
    });
  });

  group('password sign-in session capture', () {
    test('password response {token, user} without Set-Cookie still saves the session', () async {
      when(() => authApi.signInEmail(any(), any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'redirect': false,
            'token': 'tok-pw',
            'url': null,
            'user': {'id': 'user-1', 'email': 'packer@example.com'},
          },
        ),
      );
      when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

      final user = await repo.signInWithPassword('packer@example.com', 'pw123456');

      expect(user?.email, 'packer@example.com');
      final cookie = await store.getSessionCookie();
      expect(cookie?.value, 'tok-pw');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('password response with a two-factor challenge throws a clear error', () async {
      when(() => authApi.signInEmail(any(), any())).thenAnswer(
        (_) async => _okResponse(
          body: {
            'twoFactorRedirect': true,
            'twoFactorMethods': ['totp'],
          },
        ),
      );

      await expectLater(
        repo.signInWithPassword('packer@example.com', 'pw123456'),
        throwsA(
          isA<ApiException>().having(
            (e) => e.message,
            'message',
            contains('Two-factor'),
          ),
        ),
      );
      expect(await store.getSessionCookie(), isNull);
    });
  });
}
