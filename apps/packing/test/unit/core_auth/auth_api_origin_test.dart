import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// Origin-header regression tests (2026-12-01, Build #5).
///
/// Better Auth 1.7.28 enforces its origin/CSRF gate on the auth
/// service (`disableOriginCheck: false`) and rejects an origin-less
/// POST with 403 "Missing or null Origin". A native client sends no
/// Origin by default, so every auth POST must carry
/// `Origin: <auth host>` — the auth host itself is in the service's
/// trusted-hosts allowlist. Without it, OTP send and the social
/// exchange both failed on the login screen while GETs worked.
void main() {
  group('AuthApi sends Origin on auth POSTs', () {
    Future<Map<String, String>> captureHeaders(
      Future<void> Function(AuthApi api) call,
    ) async {
      Map<String, String>? seen;
      final client = ApiClient(
        httpClient: MockClient((request) async {
          seen = Map<String, String>.from(request.headers);
          return http.Response('{}', 200);
        }),
      );
      final api = AuthApi(
        client,
        authHost: 'https://auth.staging.em.commercians.com',
      );
      await call(api);
      return seen ?? {};
    }

    test('sendEmailOtp carries Origin: the auth host', () async {
      final headers =
          await captureHeaders((api) => api.sendEmailOtp('a@b.co'));
      expect(headers['Origin'], 'https://auth.staging.em.commercians.com');
    });

    test('signInEmailOtp carries Origin: the auth host', () async {
      final headers =
          await captureHeaders((api) => api.signInEmailOtp('a@b.co', '123456'));
      expect(headers['Origin'], 'https://auth.staging.em.commercians.com');
    });

    test('signInEmail carries Origin: the auth host', () async {
      final headers = await captureHeaders(
        (api) => api.signInEmail('a@b.co', 'pw123456'),
      );
      expect(headers['Origin'], 'https://auth.staging.em.commercians.com');
    });

    test('exchangeSocialAppCode carries Origin: the auth host', () async {
      final headers = await captureHeaders(
        (api) => api.exchangeSocialAppCode('code-1'),
      );
      expect(headers['Origin'], 'https://auth.staging.em.commercians.com');
    });
  });
}
