import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mocktail/mocktail.dart';

import '../../fakes/fake_secure_storage.dart';

class MockAuthApi extends Mock implements AuthApi {}

/// Cookie-name regression tests (2026-11-30 OTP-login bug).
///
/// The auth host sets `__Secure-better-auth.session_token`
/// (`useSecureCookies: true`) and Better Auth only reads the cookie
/// under the name it set. The app used to read the VALUE out of the
/// `__Secure-` cookie and send it back under the plain name, so
/// `/get-session` answered "no session" right after a successful
/// sign-in. These tests pin the name round-trip end to end.
void main() {
  group('AuthApi.extractSessionCookie', () {
    test('secure Set-Cookie returns the secure name and the value', () {
      final cookie = AuthApi.extractSessionCookie({
        'set-cookie':
            '__Secure-better-auth.session_token=tok-secure; Path=/; HttpOnly; Secure',
      });
      expect(cookie?.name, SessionCookie.secureName);
      expect(cookie?.value, 'tok-secure');
    });

    test('plain Set-Cookie returns the plain name and the value', () {
      final cookie = AuthApi.extractSessionCookie({
        'set-cookie': 'better-auth.session_token=tok-plain; Path=/; HttpOnly',
      });
      expect(cookie?.name, SessionCookie.plainName);
      expect(cookie?.value, 'tok-plain');
    });

    test('prefers the secure cookie when both are present', () {
      final cookie = AuthApi.extractSessionCookie({
        'set-cookie':
            'better-auth.session_token=tok-plain; Path=/, __Secure-better-auth.session_token=tok-secure; Path=/; HttpOnly; Secure',
      });
      expect(cookie?.name, SessionCookie.secureName);
      expect(cookie?.value, 'tok-secure');
    });

    test('commas inside Expires dates do not confuse the parse', () {
      final cookie = AuthApi.extractSessionCookie({
        'set-cookie':
            '__Secure-better-auth.session_token=tok-secure; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure',
      });
      expect(cookie?.value, 'tok-secure');
      expect(cookie?.name, SessionCookie.secureName);
    });

    test('returns null when no session cookie is present', () {
      expect(AuthApi.extractSessionCookie({}), isNull);
      expect(
        AuthApi.extractSessionCookie({'set-cookie': 'other=1; Path=/'}),
        isNull,
      );
    });
  });

  group('ApiClient sends the stored cookie name', () {
    Future<Map<String, String>> captureCookieHeader(
      SessionCookie? cookie,
    ) async {
      Map<String, String>? seen;
      final client = ApiClient(
        httpClient: MockClient((request) async {
          seen = Map<String, String>.from(request.headers);
          return http.Response('{}', 200);
        }),
        sessionCookieProvider: () async => cookie,
      );
      await client.requestRaw(method: 'GET', uri: Uri.parse('https://x.test/ping'));
      return seen ?? {};
    }

    test('secure cookie is sent under the __Secure- name', () async {
      final headers = await captureCookieHeader(
        const SessionCookie(name: SessionCookie.secureName, value: 'tok-secure'),
      );
      expect(
        headers['Cookie'],
        '__Secure-better-auth.session_token=tok-secure',
      );
    });

    test('plain cookie is still sent under the plain name', () async {
      final headers = await captureCookieHeader(
        const SessionCookie(name: SessionCookie.plainName, value: 'tok-plain'),
      );
      expect(headers['Cookie'], 'better-auth.session_token=tok-plain');
    });

    test('no cookie means no Cookie header', () async {
      final headers = await captureCookieHeader(null);
      expect(headers.containsKey('Cookie'), isFalse);
    });
  });

  test('sign-in → stored cookie → next request carries the secure name', () async {
    final store = SessionStore(storage: newMapBackedSecureStorage());
    final authApi = MockAuthApi();
    final repo = AuthRepository(authApi: authApi, sessionStore: store);

    when(() => authApi.signInEmail(any(), any())).thenAnswer(
      (_) async => ApiResponse(
        body: {'user': {'id': 'user-1'}},
        headers: {
          'set-cookie':
              '__Secure-better-auth.session_token=tok-secure; Path=/; HttpOnly; Secure',
        },
        statusCode: 200,
      ),
    );
    when(() => authApi.getSession()).thenAnswer(
      (_) async => ApiResponse(
        body: {
          'session': {'id': 'sess-1'},
          'user': {'id': 'user-1', 'email': 'packer@example.com'},
        },
        headers: const <String, String>{},
        statusCode: 200,
      ),
    );

    await repo.signInWithPassword('packer@example.com', 'pw123456');

    // The stored cookie goes back out under the secure name — this is
    // the exact round-trip that used to fail with "Could not load your
    // session" right after OTP sign-in.
    Map<String, String>? seen;
    final client = ApiClient(
      httpClient: MockClient((request) async {
        seen = Map<String, String>.from(request.headers);
        return http.Response('{"user":{"id":"user-1"}}', 200);
      }),
      sessionCookieProvider: store.getSessionCookie,
    );
    await client.requestRaw(
      method: 'GET',
      uri: Uri.parse('https://auth.test/api/better-auth/get-session'),
    );
    expect(seen?['Cookie'], '__Secure-better-auth.session_token=tok-secure');
    repo.dispose();
  });
}
