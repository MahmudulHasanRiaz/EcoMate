import 'dart:async';
import 'dart:ui' show PointerDeviceKind;

import 'package:flutter_localizations/flutter_localizations.dart'
    hide GlobalMaterialLocalizations;
import 'package:material_ui/material_ui.dart';

import '../core/auth/auth_repository.dart';
import '../core/l10n/app_strings.dart';
import '../core/l10n/locale_controller.dart';
import '../core/theme/app_theme.dart';
import '../core/theme/theme_controller.dart';
import '../core/utils/logger.dart';
import '../features/update/app_update.dart';
import '../shared/widgets/brand_mark.dart';
import 'app_flavor.dart';
import 'router.dart';

/// Root navigator key — the desktop close guard shows its
/// pending-sync dialog through this (native close has no context).
final GlobalKey<NavigatorState> rootNavigatorKey = GlobalKey<NavigatorState>();

/// [MaterialApp] wiring: token-driven light/dark themes + router.
///
/// There is exactly ONE [MaterialApp] for the whole app lifetime. The
/// session-restore gate lives INSIDE it ([_StartupGate]) as the `home`
/// widget.
///
/// This matters: an earlier version built two different MaterialApps at
/// the same tree position — a loading one, then the real one once the
/// session was restored. Flutter reuses the underlying WidgetsApp state
/// across that swap, and the first app's initial route kept a
/// `pageContentBuilder` closure over `WidgetsApp.home`. Once the second
/// app (which has no `home`) replaced it, rebuilding that route
/// evaluated `widget.home!` on a null home and threw
/// `_TypeError: Null check operator used on a null value`. In release
/// mode that renders as a solid grey screen (RenderErrorBox) with no
/// login — exactly the blank screen the first APK showed on a real
/// phone. Never build two MaterialApps here again.
class App extends StatefulWidget {
  const App({
    super.key,
    required this.router,
    required this.authRepository,
    this.flavor = AppFlavor.packing,
    this.restoreTimeout = const Duration(seconds: 10),
  });

  final AppFlavor flavor;
  final AppRouter router;
  final AuthRepository authRepository;

  /// How long session restore may take before the app falls through to
  /// the login page. A hung secure-storage read must never leave the app
  /// on a permanent spinner.
  final Duration restoreTimeout;

  @override
  State<App> createState() => _AppState();
}

class _AppState extends State<App> {
  bool _restored = false;

  @override
  void initState() {
    super.initState();
    // Instant language switching: rebuild the whole app (one
    // MaterialApp, new locale + strings) on controller change.
    LocaleController.instance.addListener(_onLanguageChanged);
    ThemeController.instance.addListener(_onLanguageChanged);
    unawaited(ThemeController.instance.loadPersisted());
    _restore();
  }

  @override
  void dispose() {
    LocaleController.instance.removeListener(_onLanguageChanged);
    ThemeController.instance.removeListener(_onLanguageChanged);
    super.dispose();
  }

  void _onLanguageChanged() {
    if (mounted) setState(() {});
  }

  Future<void> _restore() async {
    try {
      await widget.authRepository.restoreSession().timeout(
        widget.restoreTimeout,
      );
    } on TimeoutException {
      Logger.error(
        'App',
        'restoreSession timed out, continuing unauthenticated',
      );
    } catch (error) {
      Logger.error(
        'App',
        'restoreSession failed, continuing unauthenticated',
        error,
      );
    }
    if (mounted) {
      setState(() => _restored = true);
    }
  }

  String get _initialRoute {
    return switch (widget.authRepository.currentState) {
      AuthState.authenticated => '/app',
      AuthState.needsOrg => '/orgs',
      AuthState.unauthenticated => '/login',
    };
  }

  @override
  Widget build(BuildContext context) {
    final language = LocaleController.instance.language;
    return MaterialApp(
      title: widget.flavor.displayName,
      theme: AppTheme.lightFor(bangla: language == AppLanguage.bn),
      darkTheme: AppTheme.darkFor(bangla: language == AppLanguage.bn),
      themeMode: ThemeController.instance.mode,
      scrollBehavior: const _AppScrollBehavior(),
      navigatorKey: rootNavigatorKey,
      locale: language.locale,
      supportedLocales: const [Locale('en'), Locale('bn')],
      // material_ui ships GlobalMaterialLocalizations (incl.
      // Bangla); flutter_localizations provides the Widgets one.
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
      ],
      builder: (context, child) => StringsScope(
        strings: language.strings,
        child: Stack(
          children: [
            child ?? const SizedBox.shrink(),
            AppUpdateBanner(flavor: widget.flavor),
          ],
        ),
      ),
      home: _StartupGate(restored: _restored, initialRoute: _initialRoute),
      onGenerateRoute: widget.router.onGenerateRoute,
    );
  }
}

/// Shows the loading spinner until the session is restored, then
/// replaces itself with the real initial route (`/login`, `/orgs` or
/// `/app`). Lives inside the single [MaterialApp] so the Navigator
/// is created exactly once.
class _StartupGate extends StatefulWidget {
  const _StartupGate({required this.restored, required this.initialRoute});

  final bool restored;
  final String initialRoute;

  @override
  State<_StartupGate> createState() => _StartupGateState();
}

class _StartupGateState extends State<_StartupGate> {
  bool _navigated = false;

  @override
  void initState() {
    super.initState();
    _maybeNavigate();
  }

  @override
  void didUpdateWidget(_StartupGate oldWidget) {
    super.didUpdateWidget(oldWidget);
    _maybeNavigate();
  }

  void _maybeNavigate() {
    if (!widget.restored || _navigated) return;
    _navigated = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        Navigator.of(context).pushReplacementNamed(widget.initialRoute);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return const Scaffold(
      body: Center(child: EcoMateLoader(size: EcoMateLoader.large)),
    );
  }
}

/// Desktop: mouse/trackpad drag scrolling everywhere (Flutter desktop
/// disables mouse drag by default); touch/stylus unchanged.
class _AppScrollBehavior extends MaterialScrollBehavior {
  const _AppScrollBehavior();

  // One scroll feel across EcoMate/EcoPOS/EcoChat/EcoPack:
  // bounce + fast momentum (web/Messenger parity), never the
  // stiff Android clamp+glow default.
  @override
  ScrollPhysics getScrollPhysics(BuildContext context) =>
      const BouncingScrollPhysics(
        parent: AlwaysScrollableScrollPhysics(),
        decelerationRate: ScrollDecelerationRate.fast,
      );

  @override
  Set<PointerDeviceKind> get dragDevices => <PointerDeviceKind>{
    ...super.dragDevices,
    PointerDeviceKind.mouse,
    PointerDeviceKind.trackpad,
  };
}
