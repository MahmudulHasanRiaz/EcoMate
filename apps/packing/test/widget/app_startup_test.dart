import 'dart:async';

import 'package:ecomate_packing/app/app.dart';
import 'package:ecomate_packing/app/router.dart';
import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/api/tenant_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../fakes/fake_secure_storage.dart';

class MockAuthRepository extends Mock implements AuthRepository {}

class MockTenantApi extends Mock implements TenantApi {}

/// Startup regression tests.
///
/// The first APK showed a blank grey screen on launch: [App] used to
/// build two different MaterialApps (a loading one, then the real one),
/// and Flutter reused the WidgetsApp state across the swap, so the
/// first app's initial route evaluated `widget.home!` on the second
/// app's null `home` and threw during the first frame. In release mode
/// that renders as a solid grey screen with no login. These tests pump
/// the REAL [App] widget so that failure can never go unnoticed again.
void main() {
  testWidgets('real App startup reaches the login page', (tester) async {
    final sessionStore = SessionStore(storage: newMapBackedSecureStorage());
    final apiClient = ApiClient(
      sessionCookieProvider: sessionStore.getSessionCookie,
    );
    final authApi = AuthApi(apiClient);
    final tenantApi = TenantApi(apiClient);
    final authRepository = AuthRepository(
      authApi: authApi,
      sessionStore: sessionStore,
    );
    final router = AppRouter(
      authRepository: authRepository,
      tenantApi: tenantApi,
    );

    await tester.pumpWidget(App(router: router, authRepository: authRepository));
    // Let restoreSession() complete (no stored cookie -> unauthenticated)
    // and the startup gate navigate to /login.
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 500));

    expect(
      tester.takeException(),
      isNull,
      reason: 'startup threw during the first frames',
    );
    expect(find.text('Email'), findsOneWidget);
    expect(find.text('Continue'), findsOneWidget);
  });

  testWidgets('a hung restoreSession still falls through to login',
      (tester) async {
    final repo = MockAuthRepository();
    final tenantApi = MockTenantApi();
    when(() => repo.restoreSession()).thenAnswer(
      (_) => Completer<void>().future,
    );
    when(() => repo.currentState).thenReturn(AuthState.unauthenticated);
    final router = AppRouter(authRepository: repo, tenantApi: tenantApi);

    await tester.pumpWidget(
      App(
        router: router,
        authRepository: repo,
        restoreTimeout: const Duration(milliseconds: 100),
      ),
    );
    // Timeout fires -> gate navigates to /login (needs a frame for the
    // post-frame navigation and one more for the pushed route).
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));

    expect(tester.takeException(), isNull);
    expect(find.text('Email'), findsOneWidget);
    expect(find.text('Continue'), findsOneWidget);
  });

  testWidgets('a throwing restoreSession still falls through to login',
      (tester) async {
    final repo = MockAuthRepository();
    final tenantApi = MockTenantApi();
    when(() => repo.restoreSession()).thenThrow(Exception('storage boom'));
    when(() => repo.currentState).thenReturn(AuthState.unauthenticated);
    final router = AppRouter(authRepository: repo, tenantApi: tenantApi);

    await tester.pumpWidget(App(router: router, authRepository: repo));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));

    expect(tester.takeException(), isNull);
    expect(find.text('Email'), findsOneWidget);
    expect(find.text('Continue'), findsOneWidget);
  });
}
