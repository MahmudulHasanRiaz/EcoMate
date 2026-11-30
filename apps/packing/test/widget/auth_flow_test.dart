import 'package:ecomate_packing/app/router.dart';
import 'package:ecomate_packing/core/api/tenant_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/theme/app_theme.dart';
import 'package:ecomate_packing/features/auth/presentation/login_page.dart';
import 'package:ecomate_packing/features/auth/presentation/org_picker_page.dart';
import 'package:ecomate_packing/features/auth/presentation/otp_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

class MockAuthRepository extends Mock implements AuthRepository {}

class MockTenantApi extends Mock implements TenantApi {}

void main() {
  late MockAuthRepository repo;
  late MockTenantApi tenantApi;

  setUp(() {
    repo = MockAuthRepository();
    tenantApi = MockTenantApi();
  });

  Widget wrap(Widget child) {
    return MaterialApp(theme: AppTheme.light, home: child);
  }

  testWidgets('login page renders email-first', (tester) async {
    await tester.pumpWidget(
      wrap(LoginPage(authRepository: repo, tenantApi: tenantApi)),
    );

    expect(find.text('Email'), findsOneWidget);
    expect(find.text('Continue'), findsOneWidget);
    expect(find.text('Password'), findsNothing);
    expect(find.text('Use email code instead'), findsNothing);
  });

  testWidgets('login page shows the password step after Continue', (tester) async {
    await tester.pumpWidget(
      wrap(LoginPage(authRepository: repo, tenantApi: tenantApi)),
    );

    await tester.enterText(find.byType(TextField).first, 'packer@example.com');
    await tester.tap(find.text('Continue'));
    await tester.pump();

    expect(find.text('Password'), findsOneWidget);
    expect(find.text('Sign in'), findsOneWidget);
    expect(find.text('Use email code instead'), findsOneWidget);
    expect(find.text('Forgot password?'), findsOneWidget);
    // Terms/Privacy live below the card, never inside it.
    expect(find.textContaining('Terms of Service'), findsOneWidget);
  });

  testWidgets('login page shows an error for an invalid email', (tester) async {
    await tester.pumpWidget(
      wrap(LoginPage(authRepository: repo, tenantApi: tenantApi)),
    );

    await tester.enterText(find.byType(TextField).first, 'not-an-email');
    await tester.tap(find.text('Continue'));
    await tester.pump();

    expect(find.text('Enter a valid email address.'), findsOneWidget);
    expect(find.text('Password'), findsNothing);
  });

  testWidgets('otp page renders the 6-digit entry with a resend cooldown', (tester) async {
    await tester.pumpWidget(
      wrap(
        OtpPage(
          email: 'packer@example.com',
          mode: 'sign-in',
          authRepository: repo,
          tenantApi: tenantApi,
        ),
      ),
    );

    expect(find.text('Code'), findsOneWidget);
    expect(find.text('Verify'), findsOneWidget);
    expect(find.textContaining('Resend code in'), findsOneWidget);
    expect(find.textContaining('packer@example.com'), findsOneWidget);
  });

  testWidgets('otp page Change email pops back to login with the email kept', (tester) async {
    when(
      () => repo.sendEmailOtp(any()),
    ).thenAnswer((_) async {});
    final router = AppRouter(authRepository: repo, tenantApi: tenantApi);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light,
        onGenerateRoute: router.onGenerateRoute,
        initialRoute: '/login',
      ),
    );
    await tester.pump();

    await tester.enterText(find.byType(TextField).first, 'packer@example.com');
    await tester.tap(find.text('Continue'));
    await tester.pump();
    await tester.tap(find.text('Use email code instead'));
    await tester.pump();
    await tester.pump();

    expect(find.text('Enter code'), findsOneWidget);
    expect(find.text('Change email'), findsOneWidget);
    await tester.tap(find.text('Change email'));
    await tester.pump();
    await tester.pump();

    // Back on the login page (password step, state preserved) with the
    // typed email still in the field — no app restart to fix a typo.
    expect(find.text('Enter code'), findsNothing);
    expect(find.text('Password'), findsOneWidget);
    expect(find.text('packer@example.com'), findsOneWidget);
  });

  testWidgets('login page pre-fills initialEmail', (tester) async {
    await tester.pumpWidget(
      wrap(
        LoginPage(
          authRepository: repo,
          tenantApi: tenantApi,
          initialEmail: 'kept@example.com',
        ),
      ),
    );

    expect(find.text('kept@example.com'), findsOneWidget);
  });

  testWidgets('router passes the email argument into login as initialEmail', (tester) async {
    final router = AppRouter(authRepository: repo, tenantApi: tenantApi);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light,
        onGenerateRoute: router.onGenerateRoute,
        initialRoute: '/login',
      ),
    );
    await tester.pump();

    final context = tester.element(find.byType(LoginPage));
    Navigator.of(
      context,
    ).pushNamed('/login', arguments: {'email': 'routed@example.com'});
    await tester.pump();
    await tester.pump();

    expect(find.text('routed@example.com'), findsOneWidget);
  });

  testWidgets('org picker lists orgs', (tester) async {
    when(() => repo.listOrganizations()).thenAnswer(
      (_) async => const [
        OrgItem(id: 'org-1', name: 'Canary Store', slug: 'canary'),
        OrgItem(id: 'org-2', name: 'Features Store', slug: 'features'),
      ],
    );

    await tester.pumpWidget(
      wrap(OrgPickerPage(authRepository: repo, tenantApi: tenantApi)),
    );
    await tester.pump();

    expect(find.text('Choose your store'), findsOneWidget);
    expect(find.text('Canary Store'), findsOneWidget);
    expect(find.text('canary'), findsOneWidget);
    expect(find.text('Features Store'), findsOneWidget);
    expect(find.text('features'), findsOneWidget);
  });

  testWidgets('org picker shows the Switch store header when switching', (tester) async {
    when(() => repo.listOrganizations()).thenAnswer((_) async => const <OrgItem>[]);

    await tester.pumpWidget(
      wrap(OrgPickerPage(authRepository: repo, tenantApi: tenantApi, isSwitching: true)),
    );
    await tester.pump();

    expect(find.text('Switch store'), findsOneWidget);
    expect(find.text('No store is assigned to this account yet.'), findsOneWidget);
  });
}
