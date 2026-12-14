/// Build 12: self-diagnosing no-access (reason mapping EN/BN,
/// diagnostic line, 401-at-gate to login), whole-request timeout,
/// cookie host scoping, '*' feature wildcard, organization
/// terminology, centered 400px auth/no-access layout at
/// 360/800/1440/1920, and duplicate-Enter busy guards.
library;

import 'dart:async';

import 'package:ecomate_packing/app/app_flavor.dart';
import 'package:ecomate_packing/app/app_shell.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/app/router.dart';
import 'package:ecomate_packing/core/api/access_failure.dart';
import 'package:ecomate_packing/core/api/api_client.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/auth_api.dart';
import 'package:ecomate_packing/core/api/module_access_api.dart';
import 'package:ecomate_packing/core/api/tenant_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/session_store.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/core/l10n/strings_bn.dart';
import 'package:ecomate_packing/core/l10n/strings_en.dart';
import 'package:ecomate_packing/core/theme/app_theme.dart';
import 'package:ecomate_packing/features/auth/presentation/login_page.dart';
import 'package:ecomate_packing/features/auth/presentation/org_picker_page.dart';
import 'package:ecomate_packing/features/auth/presentation/otp_page.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import '../../fakes/fake_secure_storage.dart';

class MockAuthRepository extends Mock implements AuthRepository {}

class MockTenantApi extends Mock implements TenantApi {}

class MockAuthApi extends Mock implements AuthApi {}

class _FakeModuleAccessApi implements ModuleAccessApi {
  _FakeModuleAccessApi(this.error);

  final Object error;

  @override
  Future<ModuleAccess> loadAccess() async => throw error;
}

class _FakeApiClient extends ApiClient {
  _FakeApiClient(this.handler);

  final Future<Map<String, dynamic>> Function(Uri uri) handler;

  @override
  Future<Map<String, dynamic>> request({
    required String method,
    required Uri uri,
    Map<String, String>? headers,
    Object? body,
    String? origin,
    Duration? timeout,
  }) => handler(uri);
}

/// Headers arrive instantly; the body never does.
class _SlowBodyClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    return http.StreamedResponse(
      StreamController<List<int>>().stream,
      200,
      headers: const {'content-type': 'application/json'},
    );
  }
}

void main() {
  tearDown(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  group('access failure reason mapping', () {
    AccessFailure map(Object error) => AccessFailure.fromError(
      error,
      host: 'canary.staging.faah.net',
      endpoint: '/api/auth/me',
    );

    test('401 is sessionExpired with host/endpoint/status', () {
      final failure = map(
        const UnauthorizedException(
          'Session expired. Please sign in again.',
          'canary.staging.faah.net',
          '/api/auth/me',
        ),
      );
      expect(failure.reason, AccessFailureReason.sessionExpired);
      expect(failure.statusCode, 401);
      expect(
        failure.diagnosticLine,
        'sessionExpired · canary.staging.faah.net · /api/auth/me · 401',
      );
    });

    test('403 is forbidden, 503 is server with status', () {
      expect(
        map(const ForbiddenException('no')).reason,
        AccessFailureReason.forbidden,
      );
      final server = map(
        const ServerException('boom', 503),
      );
      expect(server.reason, AccessFailureReason.server);
      expect(server.statusCode, 503);
      expect(
        server.localizedMessage(const EnStrings()),
        contains('503'),
      );
    });

    test('offline is network, timeout is its own reason', () {
      expect(
        map(const OfflineException()).reason,
        AccessFailureReason.network,
      );
      expect(
        map(const OfflineException('t', null, null, true)).reason,
        AccessFailureReason.timeout,
      );
    });

    test('reasons localize EN and BN, never mixed', () {
      const en = EnStrings();
      const bn = BnStrings();
      final network = map(const OfflineException());
      expect(network.localizedMessage(en), contains('Could not reach'));
      expect(network.localizedMessage(bn), contains('সার্ভারে'));
      const feature = AccessFailure(
        reason: AccessFailureReason.noModuleFeature,
        host: 'h.test',
        detail: 'feature admin_packing missing',
      );
      expect(
        feature.localizedMessage(en, moduleTitle: 'Packing'),
        contains("package does not include Packing"),
      );
      expect(
        feature.localizedMessage(bn, moduleTitle: 'প্যাকিং'),
        contains('প্যাকেজে'),
      );
      const permission = AccessFailure(
        reason: AccessFailureReason.noPermission,
      );
      expect(
        permission.localizedMessage(en, moduleTitle: 'Packing'),
        contains('do not have permission'),
      );
    });
  });

  group('loadAccess failure precedence', () {
    Future<SessionStore> storeWithOrg() async {
      final store = SessionStore(storage: newMapBackedSecureStorage());
      await store.saveActiveOrg(
        id: 'org-1',
        name: 'Canary',
        host: 'canary.staging.faah.net',
      );
      return store;
    }

    test('me ok + entitlements 503 reports entitlements server error',
        () async {
      final api = HttpModuleAccessApi(
        apiClient: _FakeApiClient((uri) async {
          if (uri.path.endsWith('/auth/me')) {
            return <String, dynamic>{
              'permissions': <String>['manage_packing'],
            };
          }
          throw const ServerException('down', 503);
        }),
        sessionStore: await storeWithOrg(),
      );
      await expectLater(
        api.loadAccess(),
        throwsA(
          isA<AccessFailure>()
              .having((f) => f.reason, 'reason', AccessFailureReason.server)
              .having((f) => f.endpoint, 'endpoint',
                  '/api/entitlements/public')
              .having((f) => f.host, 'host', 'canary.staging.faah.net')
              .having((f) => f.statusCode, 'status', 503),
        ),
      );
    });

    test('me 401 surfaces immediately, not masked by slow entitlements',
        () async {
      final never = Completer<Map<String, dynamic>>();
      final api = HttpModuleAccessApi(
        apiClient: _FakeApiClient((uri) {
          if (uri.path.endsWith('/auth/me')) {
            return Future<Map<String, dynamic>>.error(
              const UnauthorizedException(),
            );
          }
          return never.future;
        }),
        sessionStore: await storeWithOrg(),
      );
      await expectLater(
        api.loadAccess().timeout(const Duration(seconds: 2)),
        throwsA(
          isA<AccessFailure>().having(
            (f) => f.reason,
            'reason',
            AccessFailureReason.sessionExpired,
          ),
        ),
      );
    });

    test('empty host is noOrganization, not a generic error', () async {
      final api = HttpModuleAccessApi(
        apiClient: _FakeApiClient((_) async => <String, dynamic>{}),
        sessionStore: SessionStore(storage: newMapBackedSecureStorage()),
      );
      await expectLater(
        api.loadAccess(),
        throwsA(
          isA<AccessFailure>().having(
            (f) => f.reason,
            'reason',
            AccessFailureReason.noOrganization,
          ),
        ),
      );
    });
  });

  test("'*' entitlements wildcard opens every feature", () {
    const access = ModuleAccess(
      permissions: <String>{'manage_packing', 'manage_pos_sessions'},
      features: <String>{'*'},
    );
    expect(access.hasFeature('admin_packing'), isTrue);
    expect(access.hasFeature('anything_at_all'), isTrue);
    expect(
      allowedModules(flavor: AppFlavor.ecomate, access: access)
          .map((m) => m.id),
      containsAll(<String>['packing', 'pos']),
    );
  });

  test('organization terminology EN + BN', () {
    const en = EnStrings();
    const bn = BnStrings();
    expect(en.switchOrganization, 'Switch organization');
    expect(bn.switchOrganization, 'অর্গানাইজেশন বদলান');
    expect(en.chooseYourOrganization, 'Choose your organization');
    expect(en.noOrganizationAssigned, contains('organization'));
    expect(en.noActiveOrganization, contains('organization'));
    expect(en.noAccessMessage, isNot(contains('store')));
    expect(bn.noAccessMessage, isNot(contains('স্টোর')));
  });

  test('whole-request timeout bounds a stalled body', () async {
    final client = ApiClient(
      httpClient: _SlowBodyClient(),
      timeout: const Duration(milliseconds: 50),
    );
    await expectLater(
      client.requestRaw(
        method: 'GET',
        uri: Uri.parse('https://canary.staging.faah.net/api/auth/me'),
      ),
      throwsA(
        isA<OfflineException>()
            .having((e) => e.isTimeout, 'isTimeout', isTrue)
            .having((e) => e.host, 'host', 'canary.staging.faah.net')
            .having((e) => e.endpoint, 'endpoint', '/api/auth/me'),
      ),
    );
  });

  test('session cookie only goes to listed hosts', () async {
    final seen = <String, Map<String, String>>{};
    final client = ApiClient(
      httpClient: _RecordingClient(seen),
      sessionCookieProvider: () async => const SessionCookie(
        name: SessionCookie.secureName,
        value: 'tok',
      ),
      cookieHostsProvider: () async => <String>{
        'auth.staging.em.commercians.com',
        'canary.staging.faah.net',
      },
    );
    await client.requestRaw(
      method: 'GET',
      uri: Uri.parse('https://canary.staging.faah.net/api/auth/me'),
    );
    await client.requestRaw(
      method: 'GET',
      uri: Uri.parse('https://evil.example.net/api/auth/me'),
    );
    expect(seen['canary.staging.faah.net']?['Cookie'], contains('tok'));
    expect(seen['evil.example.net']?.containsKey('Cookie'), isFalse);
  });

  group('layout', () {
    void setSize(WidgetTester tester, double width) {
      tester.view.physicalSize = Size(width, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
    }

    testWidgets('OTP card is centered, max 400, at 1440 and 1920',
        (tester) async {
      final repo = MockAuthRepository();
      final tenantApi = MockTenantApi();
      for (final width in <double>[800, 1440, 1920]) {
        setSize(tester, width);
        await tester.pumpWidget(
          MaterialApp(
            theme: AppTheme.light,
            home: OtpPage(
              email: 'packer@example.com',
              mode: 'sign-in',
              authRepository: repo,
              tenantApi: tenantApi,
            ),
          ),
        );
        await tester.pump();
        final card = find.byType(Card);
        expect(tester.getSize(card).width, lessThanOrEqualTo(400));
        expect(
          tester.getCenter(card).dx,
          closeTo(width / 2, 2),
          reason: 'width $width',
        );
        expect(tester.takeException(), isNull);
      }
    });

    testWidgets('login card centered at 1440, no overflow at 360 BN',
        (tester) async {
      final repo = MockAuthRepository();
      final tenantApi = MockTenantApi();
      setSize(tester, 1440);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: LoginPage(authRepository: repo, tenantApi: tenantApi),
        ),
      );
      await tester.pump();
      expect(tester.getCenter(find.byType(Card)).dx, closeTo(720, 2));
      expect(tester.getSize(find.byType(Card)).width, lessThanOrEqualTo(400));

      LocaleController.instance.debugSetLanguage(AppLanguage.bn);
      setSize(tester, 360);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: LoginPage(authRepository: repo, tenantApi: tenantApi),
        ),
      );
      await tester.pump();
      expect(tester.takeException(), isNull);
    });

    testWidgets('no-access content capped, buttons label-sized at 1440',
        (tester) async {
      setSize(tester, 1440);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: NoAccessPage(
            appName: 'EcoMate Packing',
            message: const EnStrings().accessNetworkError,
            diagnostic: 'canary.staging.faah.net · /api/auth/me',
            onRetry: () {},
          ),
        ),
      );
      await tester.pump();
      expect(find.textContaining('canary.staging.faah.net'), findsOneWidget);
      expect(find.text('Switch organization'), findsOneWidget);
      final retry = find.widgetWithText(OutlinedButton, 'Retry');
      expect(tester.getSize(retry).width, lessThan(220));
      expect(tester.getCenter(retry).dx, closeTo(720, 260));
      expect(tester.takeException(), isNull);
    });

    testWidgets('no-access BN at 360 does not overflow; retrying locks',
        (tester) async {
      LocaleController.instance.debugSetLanguage(AppLanguage.bn);
      setSize(tester, 360);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: NoAccessPage(
            appName: 'EcoMate Packing',
            message: const BnStrings().accessNetworkError,
            diagnostic: 'canary.staging.faah.net · /api/auth/me',
            onRetry: () {},
            retrying: true,
          ),
        ),
      );
      await tester.pump();
      expect(find.text('অর্গানাইজেশন বদলান'), findsOneWidget);
      expect(find.textContaining('যাচাই করা হচ্ছে'), findsOneWidget);
      final buttons = tester.widgetList<OutlinedButton>(
        find.byType(OutlinedButton),
      );
      expect(buttons.every((b) => b.onPressed == null), isTrue);
      expect(tester.takeException(), isNull);
    });
  });

  group('busy guards', () {
    testWidgets('duplicate Enter sends one OTP only', (tester) async {
      final repo = MockAuthRepository();
      final tenantApi = MockTenantApi();
      final pending = Completer<void>();
      when(() => repo.sendEmailOtp(any())).thenAnswer((_) => pending.future);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: LoginPage(
            authRepository: repo,
            tenantApi: tenantApi,
            loginMethods: const LoginMethods(defaultMethod: 'emailOtp'),
          ),
        ),
      );
      await tester.enterText(
        find.byType(TextField).first,
        'packer@example.com',
      );
      final field = tester.widget<TextField>(find.byType(TextField).first);
      field.onSubmitted!('packer@example.com');
      field.onSubmitted!('packer@example.com');
      await tester.pump();
      verify(() => repo.sendEmailOtp(any())).called(1);
    });

    testWidgets('duplicate Enter verifies OTP once only', (tester) async {
      final repo = MockAuthRepository();
      final tenantApi = MockTenantApi();
      final pending = Completer<SessionUser?>();
      when(
        () => repo.signInWithEmailOtp(any(), any()),
      ).thenAnswer((_) => pending.future);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: OtpPage(
            email: 'packer@example.com',
            mode: 'sign-in',
            authRepository: repo,
            tenantApi: tenantApi,
          ),
        ),
      );
      await tester.enterText(find.byType(TextField).first, '123456');
      final field = tester.widget<TextField>(find.byType(TextField).first);
      field.onSubmitted!('123456');
      field.onSubmitted!('123456');
      await tester.pump();
      verify(() => repo.signInWithEmailOtp(any(), any())).called(1);
    });

    testWidgets('org tiles all disable while one activates', (tester) async {
      final repo = MockAuthRepository();
      final tenantApi = MockTenantApi();
      when(() => repo.listOrganizations()).thenAnswer(
        (_) async => const [
          OrgItem(id: 'org-1', name: 'Canary', slug: 'canary'),
          OrgItem(id: 'org-2', name: 'Features', slug: 'features'),
        ],
      );
      final pending = Completer<TenantHost>();
      when(
        () => tenantApi.resolveTenantHost(any()),
      ).thenAnswer((_) => pending.future);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: OrgPickerPage(authRepository: repo, tenantApi: tenantApi),
        ),
      );
      await tester.pump();
      await tester.tap(find.text('Canary'));
      await tester.pump();
      await tester.tap(find.text('Features'));
      await tester.pump();
      verify(() => tenantApi.resolveTenantHost(any())).called(1);
      final tiles = tester.widgetList<ListTile>(find.byType(ListTile));
      expect(tiles.every((t) => t.onTap == null), isTrue);
    });
  });

  testWidgets('401 at gate clears session and lands on login with message',
      (tester) async {
    final store = SessionStore(storage: newMapBackedSecureStorage());
    await store.saveSessionCookie(
      const SessionCookie(name: SessionCookie.secureName, value: 'tok'),
    );
    await store.saveActiveOrg(
      id: 'org-1',
      name: 'Canary',
      host: 'canary.staging.faah.net',
    );
    final authApi = MockAuthApi();
    when(() => authApi.getSession()).thenAnswer(
      (_) async => const ApiResponse(
        body: <String, dynamic>{
          'user': <String, dynamic>{
            'id': 'u1',
            'email': 'packer@example.com',
          },
        },
        headers: <String, String>{},
        statusCode: 200,
      ),
    );
    final repo = AuthRepository(authApi: authApi, sessionStore: store);
    await repo.restoreSession();
    expect(repo.currentState, AuthState.authenticated);

    final router = AppRouter(
      authRepository: repo,
      tenantApi: MockTenantApi(),
      moduleAccessApi: _FakeModuleAccessApi(
        const AccessFailure(
          reason: AccessFailureReason.sessionExpired,
          host: 'canary.staging.faah.net',
          endpoint: '/api/auth/me',
          statusCode: 401,
        ),
      ),
    );
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light,
        onGenerateRoute: router.onGenerateRoute,
        initialRoute: '/app',
      ),
    );
    for (var i = 0; i < 8; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(find.byType(LoginPage), findsOneWidget);
    expect(find.textContaining('Session expired'), findsOneWidget);
    expect(await store.getSessionCookie(), isNull);
    repo.dispose();
  });
}

class _RecordingClient extends http.BaseClient {
  _RecordingClient(this.seen);

  final Map<String, Map<String, String>> seen;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    seen[request.url.host] = Map<String, String>.from(request.headers);
    return http.StreamedResponse(
      Stream<List<int>>.value(<int>[123, 125]),
      200,
      headers: const {'content-type': 'application/json'},
    );
  }
}
