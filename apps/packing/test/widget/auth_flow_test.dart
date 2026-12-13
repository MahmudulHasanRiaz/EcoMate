import 'package:ecomate_packing/app/router.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/social_providers_api.dart';
import 'package:ecomate_packing/core/api/tenant_api.dart';
import 'package:ecomate_packing/core/auth/auth_repository.dart';
import 'package:ecomate_packing/core/auth/social_auth_service.dart';
import 'package:ecomate_packing/core/theme/app_theme.dart';
import 'package:ecomate_packing/core/utils/app_version.dart';
import 'package:ecomate_packing/features/auth/presentation/login_page.dart';
import 'package:ecomate_packing/features/auth/presentation/org_picker_page.dart';
import 'package:ecomate_packing/features/auth/presentation/otp_page.dart';
import 'package:ecomate_packing/features/auth/presentation/social_sign_in.dart';
import 'package:ecomate_packing/shared/widgets/app_button.dart';
import 'package:ecomate_packing/shared/widgets/brand_mark.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

class MockAuthRepository extends Mock implements AuthRepository {}

class MockTenantApi extends Mock implements TenantApi {}

class MockSocialAuthService extends Mock implements SocialAuthService {}

/// Asset path of the SVG picture with the given semantics label.
String svgAsset(WidgetTester tester, String semanticsLabel) {
  final picture = tester.widget<SvgPicture>(
    find.byWidgetPredicate(
      (w) => w is SvgPicture && w.semanticsLabel == semanticsLabel,
    ),
  );
  return (picture.bytesLoader as SvgAssetLoader).assetName;
}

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

  testWidgets('otp page Change email returns to the email step with the email editable', (tester) async {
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
    // Two "Change email" buttons are in the tree: the login page's
    // (password step, below in the stack) and this page's on top —
    // scope the tap to the OTP page.
    expect(find.text('Change email'), findsNWidgets(2));
    await tester.tap(
      find.descendant(
        of: find.byType(OtpPage),
        matching: find.text('Change email'),
      ),
    );
    // Wait out the route transition — the replaced OTP page stays
    // mounted until the new route's animation completes.
    await tester.pumpAndSettle();

    // Back on the login page at the EMAIL step — not the password
    // step, whose email field is disabled — with the typed email
    // still in the field and editable, so a typo is fixable without
    // restarting the app.
    expect(find.text('Enter code'), findsNothing);
    expect(find.text('Continue'), findsOneWidget);
    expect(find.text('Password'), findsNothing);
    final emailField = tester.widget<TextField>(find.byType(TextField).first);
    expect(emailField.controller?.text, 'packer@example.com');
    expect(emailField.enabled, isTrue);
  });

  testWidgets('password step Change email returns to the email step', (tester) async {
    await tester.pumpWidget(
      wrap(LoginPage(authRepository: repo, tenantApi: tenantApi)),
    );

    await tester.enterText(find.byType(TextField).first, 'packer@example.com');
    await tester.tap(find.text('Continue'));
    await tester.pump();
    expect(find.text('Password'), findsOneWidget);

    await tester.tap(find.text('Change email'));
    await tester.pump();

    expect(find.text('Password'), findsNothing);
    expect(find.text('Continue'), findsOneWidget);
    final emailField = tester.widget<TextField>(find.byType(TextField).first);
    expect(emailField.controller?.text, 'packer@example.com');
    expect(emailField.enabled, isTrue);
  });

  testWidgets('login and OTP screens show the build label', (tester) async {
    await tester.pumpWidget(
      wrap(LoginPage(authRepository: repo, tenantApi: tenantApi)),
    );
    expect(find.textContaining(AppVersion.label), findsOneWidget);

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
    await tester.pump();
    expect(find.textContaining(AppVersion.label), findsOneWidget);
  });

  testWidgets('login page stays usable with the keyboard open', (tester) async {
    // Small phone viewport + an open keyboard covering the bottom half.
    tester.view.physicalSize = const Size(800, 1200);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light,
        home: MediaQuery(
          data: const MediaQueryData(
            viewInsets: EdgeInsets.only(bottom: 300),
          ),
          child: LoginPage(authRepository: repo, tenantApi: tenantApi),
        ),
      ),
    );
    await tester.pump();

    // No overflow from the shrunken viewport.
    expect(tester.takeException(), isNull);
    // The primary action stays reachable above the keyboard.
    await tester.ensureVisible(find.text('Continue'));
    await tester.pump(const Duration(milliseconds: 200));
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Continue'));
    await tester.pump();
    expect(find.text('Enter a valid email address.'), findsOneWidget);
  });

  testWidgets('otp page Verify stays reachable with the keyboard open', (tester) async {
    // Sign-in "succeeds" but the session load returns no user, so the
    // shared post-login step reports its real session error — the
    // point of this test is the Verify button was reachable and
    // tappable above the keyboard.
    when(
      () => repo.signInWithEmailOtp(any(), any()),
    ).thenAnswer(
      (_) async => const SessionUser(id: 'u1', email: 'packer@example.com'),
    );
    when(() => repo.currentUser).thenReturn(null);
    when(() => repo.fetchSession()).thenAnswer((_) async => null);
    tester.view.physicalSize = const Size(800, 1200);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.light,
        home: MediaQuery(
          data: const MediaQueryData(
            viewInsets: EdgeInsets.only(bottom: 300),
          ),
          child: OtpPage(
            email: 'packer@example.com',
            mode: 'sign-in',
            authRepository: repo,
            tenantApi: tenantApi,
          ),
        ),
      ),
    );
    await tester.pump();

    expect(tester.takeException(), isNull);
    await tester.enterText(find.byType(TextField).first, '123456');
    // Let the focused field's auto-scroll finish before scrolling the
    // Verify button into view — the two scroll animations fight if
    // they run together, and the tap then misses the button.
    await tester.pump(const Duration(milliseconds: 200));
    await tester.ensureVisible(find.text('Verify'));
    await tester.pump(const Duration(milliseconds: 200));
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Verify'));
    await tester.pump();
    await tester.pump();
    // The tap registered and the post-login step reported the session
    // error — the button was reachable and tappable above the keyboard.
    expect(find.textContaining('Could not load your session'), findsOneWidget);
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

    expect(find.text('Choose your organization'), findsOneWidget);
    expect(find.text('Canary Store'), findsOneWidget);
    expect(find.text('canary'), findsOneWidget);
    expect(find.text('Features Store'), findsOneWidget);
    expect(find.text('features'), findsOneWidget);
  });

  testWidgets('org picker shows the Switch organization header when switching', (tester) async {
    when(() => repo.listOrganizations()).thenAnswer((_) async => const <OrgItem>[]);

    await tester.pumpWidget(
      wrap(OrgPickerPage(authRepository: repo, tenantApi: tenantApi, isSwitching: true)),
    );
    await tester.pump();

    expect(find.text('Switch organization'), findsOneWidget);
    expect(find.text('No organization is assigned to this account yet.'), findsOneWidget);
  });

  group('social sign-in row', () {
    late MockSocialAuthService social;

    setUp(() {
      social = MockSocialAuthService();
    });

    Widget loginWithSocial() {
      return MaterialApp(
        theme: AppTheme.light,
        home: LoginPage(
          authRepository: repo,
          tenantApi: tenantApi,
          socialAuthService: social,
        ),
      );
    }

    testWidgets('one configured provider renders a full-width button', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(
          providers: [SocialProviderId.google],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        ),
      );

      await tester.pumpWidget(loginWithSocial());
      await tester.pump();
      await tester.pump();

      expect(find.text('Continue with Google'), findsOneWidget);
      expect(find.text('or'), findsOneWidget);
      expect(svgAsset(tester, 'Google'), 'assets/social/provider_google.svg');
    });

    testWidgets('no configured provider renders no row and no divider', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(providers: [], centralAuthHost: ''),
      );

      await tester.pumpWidget(loginWithSocial());
      await tester.pump();
      await tester.pump();

      expect(find.textContaining('Continue with'), findsNothing);
      expect(find.text('or'), findsNothing);
    });

    testWidgets('two providers render side by side with plain names', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(
          providers: [SocialProviderId.google, SocialProviderId.github],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        ),
      );

      await tester.pumpWidget(loginWithSocial());
      await tester.pump();
      await tester.pump();

      expect(find.text('Google'), findsOneWidget);
      expect(find.text('GitHub'), findsOneWidget);
      expect(find.text('Continue with Google'), findsNothing);
      // Light theme: the near-black GitHub mark.
      expect(svgAsset(tester, 'GitHub'), 'assets/social/provider_github.svg');
    });

    testWidgets('tapping a provider that fails shows the error', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(
          providers: [SocialProviderId.google],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        ),
      );
      when(
        () => social.signInWithProvider(SocialProviderId.google),
      ).thenThrow(const ApiException('Social sign-in failed. Please try again.'));

      await tester.pumpWidget(loginWithSocial());
      await tester.pump();
      await tester.pump();

      await tester.tap(find.text('Continue with Google'));
      await tester.pump();
      await tester.pump();

      expect(find.text('Social sign-in failed. Please try again.'), findsOneWidget);
      expect(find.text('Email'), findsOneWidget);
    });

    testWidgets('cancelling the browser flow stays silent on login', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(
          providers: [SocialProviderId.google],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        ),
      );
      when(
        () => social.signInWithProvider(SocialProviderId.google),
      ).thenThrow(const SocialSignInCancelled());

      await tester.pumpWidget(loginWithSocial());
      await tester.pump();
      await tester.pump();

      await tester.tap(find.text('Continue with Google'));
      await tester.pump();
      await tester.pump();

      expect(find.textContaining('failed'), findsNothing);
      expect(find.text('Email'), findsOneWidget);
    });

    testWidgets('social sign-in success routes through post-login', (tester) async {
      when(() => social.loadProviders()).thenAnswer(
        (_) async => const SocialProvidersResult(
          providers: [SocialProviderId.google],
          centralAuthHost: 'https://auth.staging.em.commercians.com',
        ),
      );
      when(
        () => social.signInWithProvider(SocialProviderId.google),
      ).thenAnswer(
        (_) async => const SessionUser(id: 'u1', email: 'packer@example.com'),
      );
      when(() => repo.currentUser).thenReturn(null);
      when(() => repo.fetchSession()).thenAnswer(
        (_) async => const SessionUser(id: 'u1', email: 'packer@example.com'),
      );
      when(() => repo.listOrganizations()).thenAnswer(
        (_) async => const [
          OrgItem(id: 'org-1', name: 'Canary Store', slug: 'canary'),
          OrgItem(id: 'org-2', name: 'Features Store', slug: 'features'),
        ],
      );
      final router = AppRouter(
        authRepository: repo,
        tenantApi: tenantApi,
        socialAuthService: social,
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          onGenerateRoute: router.onGenerateRoute,
          initialRoute: '/login',
        ),
      );
      await tester.pump();
      await tester.pump();

      await tester.tap(find.text('Continue with Google'));
      await tester.pump();
      await tester.pump();
      await tester.pump();

      expect(find.text('Choose your organization'), findsOneWidget);
      expect(find.text('Canary Store'), findsOneWidget);
    });
  });

  group('EcoMate loader', () {
    testWidgets('renders the blue assembling-leaf mark in light mode', (
      tester,
    ) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: const Scaffold(body: Center(child: EcoMateLoader())),
        ),
      );
      await tester.pump();

      final paint = tester.widget<CustomPaint>(
        find.descendant(
          of: find.byType(EcoMateLoader),
          matching: find.byType(CustomPaint),
        ),
      );
      expect(
        (paint.painter! as EcoMateLoaderPainter).color,
        const Color(0xFF1446CB),
      );
      expect(find.bySemanticsLabel('Loading'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });

    testWidgets('renders the lifted-blue mark in dark mode', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          darkTheme: AppTheme.dark,
          themeMode: ThemeMode.dark,
          home: const Scaffold(body: Center(child: EcoMateLoader())),
        ),
      );
      await tester.pump();

      final paint = tester.widget<CustomPaint>(
        find.descendant(
          of: find.byType(EcoMateLoader),
          matching: find.byType(CustomPaint),
        ),
      );
      expect(
        (paint.painter! as EcoMateLoaderPainter).color,
        const Color(0xFF5B8CFF),
      );
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });

    testWidgets('white variant forces the white mark on light surfaces', (
      tester,
    ) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: const Scaffold(body: Center(child: EcoMateLoader(white: true))),
        ),
      );
      await tester.pump();

      final paint = tester.widget<CustomPaint>(
        find.descendant(
          of: find.byType(EcoMateLoader),
          matching: find.byType(CustomPaint),
        ),
      );
      expect(
        (paint.painter! as EcoMateLoaderPainter).color,
        const Color(0xFFFFFFFF),
      );
    });

    testWidgets('social row uses the white GitHub mark in dark mode', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          darkTheme: AppTheme.dark,
          themeMode: ThemeMode.dark,
          home: Scaffold(
            body: SocialSignInRow(
              providers: [SocialProviderId.github],
              onSignIn: (_) {},
            ),
          ),
        ),
      );
      await tester.pump();

      expect(svgAsset(tester, 'GitHub'), 'assets/social/provider_github_white.svg');
    });

    testWidgets('primary button loading shows the EcoMate mark, not a spinner', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.light,
          home: Scaffold(
            body: AppButton(label: 'Sign in', loading: true, onPressed: () {}),
          ),
        ),
      );
      await tester.pump();

      expect(find.byType(EcoMateLoader), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });
  });
}
