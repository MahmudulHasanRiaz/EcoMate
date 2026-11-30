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

  test('sign-in success saves the session cookie and emits needsOrg', () async {
    when(
      () => authApi.signInEmail(any(), any()),
    ).thenAnswer(
      (_) async => _okResponse(
        body: {'user': {'id': 'user-1'}},
        headers: {'set-cookie': 'better-auth.session_token=tok-123; Path=/; HttpOnly'},
      ),
    );
    when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

    final states = <AuthState>[];
    final subscription = repo.authState.listen(states.add);

    final user = await repo.signInWithPassword('packer@example.com', 'pw123456');

    expect(user?.email, 'packer@example.com');
    expect((await store.getSessionCookie())?.value, 'tok-123');
    expect((await store.getSessionCookie())?.name, SessionCookie.plainName);
    // Broadcast stream delivery is async — let it land before asserting.
    await Future<void>.delayed(Duration.zero);
    expect(states, [AuthState.needsOrg]);
    await subscription.cancel();
  });

  test('sign-in success with a stored org emits authenticated', () async {
    await store.saveActiveOrg(id: 'org-1', name: 'Canary Store');
    when(
      () => authApi.signInEmail(any(), any()),
    ).thenAnswer(
      (_) async => _okResponse(
        headers: {'set-cookie': 'better-auth.session_token=tok-123; Path=/; HttpOnly'},
      ),
    );
    when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

    final states = <AuthState>[];
    final subscription = repo.authState.listen(states.add);

    await repo.signInWithPassword('packer@example.com', 'pw123456');

    // Broadcast stream delivery is async — let it land before asserting.
    await Future<void>.delayed(Duration.zero);
    expect(states, [AuthState.authenticated]);
    await subscription.cancel();
  });

  test('sign-in 401 clears the session and emits unauthenticated', () async {
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'stale-token'),
    );
    when(
      () => authApi.signInEmail(any(), any()),
    ).thenThrow(const UnauthorizedException());

    final states = <AuthState>[];
    final subscription = repo.authState.listen(states.add);

    await expectLater(
      repo.signInWithPassword('packer@example.com', 'wrong'),
      throwsA(isA<UnauthorizedException>()),
    );

    expect(await store.getSessionCookie(), isNull);
    expect(repo.currentState, AuthState.unauthenticated);
    expect(states, [AuthState.unauthenticated]);
    await subscription.cancel();
  });

  test('fetchSession 401 clears the session', () async {
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'stale-token'),
    );
    when(() => authApi.getSession()).thenThrow(const UnauthorizedException());

    await expectLater(repo.fetchSession(), throwsA(isA<UnauthorizedException>()));

    expect(await store.getSessionCookie(), isNull);
    expect(repo.currentState, AuthState.unauthenticated);
  });

  test('restoreSession with a live session and no org emits needsOrg', () async {
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok-123'),
    );
    when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

    await repo.restoreSession();

    expect(repo.currentState, AuthState.needsOrg);
    expect(repo.currentUser?.email, 'packer@example.com');
  });

  test('restoreSession with no stored cookie emits unauthenticated', () async {
    await repo.restoreSession();

    expect(repo.currentState, AuthState.unauthenticated);
    verifyNever(() => authApi.getSession());
  });

  test('listOrganizations parses the org list and records roles', () async {
    when(() => authApi.listOrganizations()).thenAnswer(
      (_) async => _okResponse(
        body: [
          {
            'id': 'org-1',
            'name': 'Canary Store',
            'slug': 'canary',
            'role': 'packing_assistant',
          },
          {'id': 'org-2', 'name': 'Features Store', 'slug': 'features', 'role': 'admin'},
        ],
      ),
    );

    final orgs = await repo.listOrganizations();

    expect(orgs.length, 2);
    expect(orgs.first.id, 'org-1');
    expect(orgs.first.name, 'Canary Store');
    expect(orgs.first.slug, 'canary');
    expect(repo.currentRoles, ['packing_assistant', 'admin']);
  });

  test('sign-in success with a __Secure- cookie stores the secure name', () async {
    when(
      () => authApi.signInEmail(any(), any()),
    ).thenAnswer(
      (_) async => _okResponse(
        body: {'user': {'id': 'user-1'}},
        headers: {
          'set-cookie':
              '__Secure-better-auth.session_token=tok-secure; Path=/; HttpOnly; Secure',
        },
      ),
    );
    when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

    await repo.signInWithPassword('packer@example.com', 'pw123456');

    final cookie = await store.getSessionCookie();
    expect(cookie?.value, 'tok-secure');
    expect(cookie?.name, SessionCookie.secureName);
  });

  test('sign-in without Set-Cookie stores the body token under the secure name', () async {
    when(
      () => authApi.signInEmail(any(), any()),
    ).thenAnswer(
      (_) async => _okResponse(
        body: {
          'session': {'token': 'tok-body'},
          'user': {'id': 'user-1'},
        },
      ),
    );
    when(() => authApi.getSession()).thenAnswer((_) async => sessionResponse());

    await repo.signInWithPassword('packer@example.com', 'pw123456');

    final cookie = await store.getSessionCookie();
    expect(cookie?.value, 'tok-body');
    expect(cookie?.name, SessionCookie.secureName);
  });

  test('signOut clears everything even when the server call fails', () async {
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.plainName, value: 'tok-123'),
    );
    await store.saveActiveOrg(id: 'org-1', name: 'Canary Store');
    when(() => authApi.signOut()).thenThrow(const ServerException('boom'));

    await repo.signOut();

    expect(await store.getSessionCookie(), isNull);
    expect(await store.getActiveOrg(), isNull);
    expect(repo.currentState, AuthState.unauthenticated);
  });
}
