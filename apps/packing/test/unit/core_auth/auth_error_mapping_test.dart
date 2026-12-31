import 'dart:async';
import 'dart:convert';

import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/api/social_providers_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/social_auth_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:mocktail/mocktail.dart';

class MockAuthRepository extends Mock implements AuthRepository {}

/// Answers every request with [status] + [body], counting calls.
class _StaticClient extends http.BaseClient {
  _StaticClient(this.body, {this.status = 200});

  final String body;
  final int status;
  int calls = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    calls++;
    return http.StreamedResponse(Stream.value(utf8.encode(body)), status);
  }
}

/// First request never answers (client timeout fires); later requests
/// answer 200. Models a slow first connection on a weak network.
class _HangThenOkClient extends http.BaseClient {
  int calls = 0;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    calls++;
    if (calls == 1) return Completer<http.StreamedResponse>().future;
    return Future.value(
      http.StreamedResponse(Stream.value(utf8.encode('{"token":"t"}')), 200),
    );
  }
}

/// Providers endpoint that fails the first [failures] times (empty,
/// not loaded), then reports Google configured.
class _FlakyProvidersApi extends SocialProvidersApi {
  _FlakyProvidersApi(this.failures);

  final int failures;
  int calls = 0;

  @override
  Future<SocialProvidersResult> fetchProviders() async {
    calls++;
    if (calls <= failures) {
      return const SocialProvidersResult(
        providers: [],
        centralAuthHost: '',
        loaded: false,
      );
    }
    return const SocialProvidersResult(
      providers: [SocialProviderId.google],
      centralAuthHost: 'https://auth.em.commercians.com',
    );
  }
}

void main() {
  group('ApiClient 401 mapping', () {
    test('wrong password keeps the server code and message', () async {
      // Live backend shape (verified 2026-12-31):
      // 401 {"code":"INVALID_EMAIL_OR_PASSWORD",
      //      "message":"Invalid email or password"}
      final client = ApiClient(
        httpClient: _StaticClient(
          '{"code":"INVALID_EMAIL_OR_PASSWORD","message":"Invalid email or password"}',
          status: 401,
        ),
      );
      await expectLater(
        client.requestRaw(
          method: 'POST',
          uri: Uri.parse(
            'https://auth.em.commercians.com/api/better-auth/sign-in/email',
          ),
        ),
        throwsA(
          isA<UnauthorizedException>()
              .having((e) => e.code, 'code', 'INVALID_EMAIL_OR_PASSWORD')
              .having((e) => e.message, 'message', 'Invalid email or password.')
              .having(
                (e) => e.localizedMessage,
                'localizedMessage',
                'Invalid email or password.',
              ),
        ),
      );
    });

    test('bare 401 (dead session) still reads as session expired', () async {
      final client = ApiClient(
        httpClient: _StaticClient('{"message":"Unauthorized"}', status: 401),
      );
      await expectLater(
        client.requestRaw(
          method: 'GET',
          uri: Uri.parse(
            'https://auth.em.commercians.com/api/better-auth/get-session',
          ),
        ),
        throwsA(
          isA<UnauthorizedException>().having(
            (e) => e.message,
            'message',
            'Session expired. Please sign in again.',
          ),
        ),
      );
    });
  });

  group('AuthApi sign-in timeout resilience', () {
    test('one timed-out attempt is retried, then succeeds', () async {
      final httpClient = _HangThenOkClient();
      final api = AuthApi(
        ApiClient(httpClient: httpClient),
        authHost: 'https://auth.em.commercians.com',
        requestTimeout: const Duration(milliseconds: 50),
        retryDelay: Duration.zero,
      );
      final response = await api.signInEmail('a@example.com', 'secret-123');
      expect(response.statusCode, 200);
      expect(httpClient.calls, 2);
    });

    test('a real 401 is never retried', () async {
      final httpClient = _StaticClient(
        '{"code":"INVALID_EMAIL_OR_PASSWORD","message":"Invalid email or password"}',
        status: 401,
      );
      final api = AuthApi(
        ApiClient(httpClient: httpClient),
        authHost: 'https://auth.em.commercians.com',
        requestTimeout: const Duration(milliseconds: 50),
        retryDelay: Duration.zero,
      );
      await expectLater(
        api.signInEmail('a@example.com', 'wrong'),
        throwsA(isA<UnauthorizedException>()),
      );
      expect(httpClient.calls, 1);
    });
  });

  group('SocialAuthService.loadProviders', () {
    test(
      'a failed first load is not cached: Google appears on retry',
      () async {
        final service = SocialAuthService(
          providersApi: _FlakyProvidersApi(1),
          authRepository: MockAuthRepository(),
          retryDelay: Duration.zero,
        );
        final result = await service.loadProviders();
        expect(result.providers, [SocialProviderId.google]);
      },
    );

    test('persistent failure stays empty but a later call retries', () async {
      final api = _FlakyProvidersApi(99);
      final service = SocialAuthService(
        providersApi: api,
        authRepository: MockAuthRepository(),
        retryDelay: Duration.zero,
      );
      final first = await service.loadProviders();
      expect(first.providers, isEmpty);
      final callsAfterFirst = api.calls;
      await service.loadProviders();
      expect(api.calls, greaterThan(callsAfterFirst));
    });
  });
}
