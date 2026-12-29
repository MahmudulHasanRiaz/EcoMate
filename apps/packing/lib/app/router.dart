import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../core/api/access_failure.dart';
import '../core/api/module_access_api.dart';
import '../core/api/tenant_api.dart';
import '../core/auth/auth_repository.dart';
import '../core/auth/social_auth_service.dart';
import '../core/l10n/locale_controller.dart';
import '../features/auth/presentation/login_page.dart';
import '../features/auth/presentation/org_picker_page.dart';
import '../features/auth/presentation/otp_page.dart';
import '../shared/widgets/brand_mark.dart';
import 'app_flavor.dart';
import 'app_shell.dart';
import 'module_registry.dart';

/// Named routes + guards.
///
/// Guards: `/app` requires an authenticated session AND an active org
/// — otherwise redirect to `/login`, or to `/orgs` when signed in but
/// no org is active yet. Module access (flavour + permission +
/// package) is then loaded from the backend; unauthorised users get
/// the no-access screen, never module content.
class AppRouter {
  AppRouter({
    required this.authRepository,
    required this.tenantApi,
    this.flavor = AppFlavor.packing,
    this.moduleAccessApi,
    this.socialAuthService,
  });

  final AppFlavor flavor;
  final AuthRepository authRepository;
  final TenantApi tenantApi;

  /// Loads effective permissions + package features for the active
  /// organization. Null (tests without wiring) fails closed to no-access.
  final ModuleAccessApi? moduleAccessApi;

  /// Social sign-in (optional: null keeps the login email-only).
  final SocialAuthService? socialAuthService;

  Route<dynamic>? onGenerateRoute(RouteSettings settings) {
    final name = settings.name ?? '/';
    final path = Uri.parse(name).path;
    final args = settings.arguments is Map<String, dynamic>
        ? settings.arguments as Map<String, dynamic>
        : const <String, dynamic>{};

    switch (path) {
      case '/':
      case '/login':
        return MaterialPageRoute(
          builder: (_) => LoginPage(
            authRepository: authRepository,
            tenantApi: tenantApi,
            initialEmail: args['email'] as String?,
            initialMessage: args['message'] as String?,
            socialAuthService: socialAuthService,
          ),
          settings: settings,
        );
      case '/otp':
        return MaterialPageRoute(
          builder: (_) => OtpPage(
            email: args['email'] as String? ?? '',
            mode: args['mode'] as String? ?? 'sign-in',
            newPassword: args['newPassword'] as String?,
            authRepository: authRepository,
            tenantApi: tenantApi,
          ),
          settings: settings,
        );
      case '/orgs':
        return MaterialPageRoute(
          builder: (_) => OrgPickerPage(
            authRepository: authRepository,
            tenantApi: tenantApi,
            isSwitching: args['switching'] == true,
          ),
          settings: settings,
        );
      case '/app':
      case '/packing':
        return _guarded(
          _ModuleAccessGate(
            flavor: flavor,
            moduleAccessApi: moduleAccessApi,
            authRepository: authRepository,
          ),
          settings,
        );
      default:
        if (path.startsWith('/packing/')) {
          // Packing sub-screens (order detail, help, printers) are
          // reached by imperative pushes inside the shell; a deep
          // link to one lands in the real guarded app instead of a
          // placeholder trap.
          return _guarded(
            _ModuleAccessGate(
              flavor: flavor,
              moduleAccessApi: moduleAccessApi,
              authRepository: authRepository,
            ),
            settings,
          );
        }
        // Unknown route: say so honestly instead of silently
        // rendering the login page.
        return MaterialPageRoute(
          builder: (_) => const _NotFoundPage(),
          settings: settings,
        );
    }
  }

  Route<dynamic> _guarded(Widget child, RouteSettings settings) {
    return MaterialPageRoute(
      builder: (_) => _RouteGuard(authRepository: authRepository, child: child),
      settings: settings,
    );
  }
}

/// Redirects to `/login` (no session) or `/orgs` (no active org), and
/// keeps watching: a 401 anywhere drops the state to unauthenticated,
/// which bounces the user back to login.
class _RouteGuard extends StatefulWidget {
  const _RouteGuard({required this.authRepository, required this.child});

  final AuthRepository authRepository;
  final Widget child;

  @override
  State<_RouteGuard> createState() => _RouteGuardState();
}

class _RouteGuardState extends State<_RouteGuard> {
  StreamSubscription<AuthState>? _subscription;
  bool _checked = false;
  bool _allowed = false;

  @override
  void initState() {
    super.initState();
    _subscription = widget.authRepository.authState.listen((state) {
      if (state == AuthState.unauthenticated && mounted) {
        final expired =
            widget.authRepository.consumeSessionExpiredNotice();
        Navigator.of(context).pushReplacementNamed(
          '/login',
          arguments: expired
              ? <String, dynamic>{
                  'message':
                      LocaleController.instance.strings.sessionExpired,
                }
              : null,
        );
      }
    });
    _check();
  }

  Future<void> _check() async {
    final repo = widget.authRepository;
    if (repo.currentState == AuthState.unauthenticated) {
      _redirect('/login');
      return;
    }
    if (repo.currentState == AuthState.needsOrg ||
        await repo.activeOrg == null) {
      _redirect('/orgs');
      return;
    }
    if (mounted) {
      setState(() {
        _allowed = true;
        _checked = true;
      });
    }
  }

  void _redirect(String route) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) {
        Navigator.of(context).pushReplacementNamed(route);
      }
    });
    _checked = true;
  }

  @override
  void dispose() {
    _subscription?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (!_checked || !_allowed) {
      return const Scaffold(
        body: Center(child: EcoMateLoader(size: EcoMateLoader.large)),
      );
    }
    return widget.child;
  }
}

/// Loads server-truth module access for the active organization,
/// then shows only the modules this flavour registers that the
/// package includes and the user is permitted to use.
///
/// Failures are honest and self-diagnosing (Build 12): the
/// no-access screen states the reason category (network / timeout /
/// server + status / forbidden / package / permission) plus a
/// diagnostic line naming host + failing call + status. A 401
/// clears the session and the guard redirects to login with the
/// session-expired message — never an endless no-access loop.
/// Retry shows progress and then the new outcome in place.
class _ModuleAccessGate extends StatefulWidget {
  const _ModuleAccessGate({
    required this.flavor,
    required this.moduleAccessApi,
    required this.authRepository,
  });

  final AppFlavor flavor;
  final ModuleAccessApi? moduleAccessApi;
  final AuthRepository authRepository;

  @override
  State<_ModuleAccessGate> createState() => _ModuleAccessGateState();
}

class _ModuleAccessGateState extends State<_ModuleAccessGate>
    with WidgetsBindingObserver {
  ModuleAccess? _access;
  AccessFailure? _failure;
  bool _loading = true;
  bool _retrying = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _load(isRetry: false);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// Permission/package changes made while the app was backgrounded
  /// (grant or revocation) apply on resume instead of only at entry.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && !_loading) {
      _load(isRetry: false, silent: true);
    }
  }

  Future<void> _load({required bool isRetry, bool silent = false}) async {
    if (isRetry) {
      if (_retrying) return;
      setState(() => _retrying = true);
    }
    final api = widget.moduleAccessApi;
    try {
      final access = api == null
          ? const ModuleAccess(
              permissions: <String>{},
              features: <String>{},
            )
          : await api.loadAccess();
      if (!mounted) return;
      setState(() {
        _access = access;
        _failure = null;
        _loading = false;
        _retrying = false;
      });
    } catch (error) {
      // Silent resume re-check: a transient failure (offline on wake)
      // keeps the access already granted; only a dead session or a
      // successful reload may change what the user can enter.
      if (silent && _access != null) {
        final failure = AccessFailure.fromError(error);
        if (failure.reason != AccessFailureReason.sessionExpired) return;
      }
      final failure = AccessFailure.fromError(error);
      if (failure.reason == AccessFailureReason.sessionExpired) {
        // Dead session: clear it; the route guard redirects to
        // login with the session-expired message.
        await widget.authRepository.expireSession();
        return;
      }
      if (!mounted) return;
      setState(() {
        _failure = failure;
        _access = null;
        _loading = false;
        _retrying = false;
      });
    }
  }

  void _retry() => _load(isRetry: true);

  @override
  Widget build(BuildContext context) {
    final strings = LocaleController.instance.strings;
    if (_loading) {
      return Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const EcoMateLoader(size: EcoMateLoader.large),
              const SizedBox(height: 12),
              Text(strings.checkingAccess),
            ],
          ),
        ),
      );
    }
    final failure = _failure;
    if (failure != null) {
      return NoAccessPage(
        appName: widget.flavor.displayName,
        title: failure.localizedTitle(strings),
        icon: failure.isServerUnavailable
            ? Icons.cloud_off_outlined
            : Icons.lock_outline,
        message: failure.localizedMessage(strings),
        diagnostic: failure.diagnosticLine,
        onRetry: _retry,
        retrying: _retrying,
        authRepository: widget.authRepository,
      );
    }
    final access = _access!;
    final modules = allowedModules(flavor: widget.flavor, access: access);
    if (modules.isEmpty) {
      final denials = moduleDenials(flavor: widget.flavor, access: access);
      final String message;
      if (denials.length == 1) {
        final denial = denials.single;
        final title = strings.moduleTitle(
          denial.module.id,
          denial.module.title,
        );
        // Unimplemented module first: no package/permission change
        // can open a feature UI that does not exist in this build.
        // Then package before permission; diagnostic names all keys.
        message = denial.notImplemented
            ? strings.moduleNotAvailable(title)
            : denial.featureMissing
            ? strings.accessNoModuleFeature(title)
            : strings.accessNoPermission(title);
      } else {
        message = strings.noAccessMessage;
      }
      final diagnostic = <String>[
        if (access.host.isNotEmpty) access.host,
        ...denials.map((d) => d.diagnostic),
      ].join('\n');
      return NoAccessPage(
        appName: widget.flavor.displayName,
        message: message,
        diagnostic: diagnostic,
        onRetry: _retry,
        retrying: _retrying,
        authRepository: widget.authRepository,
      );
    }
    return AppShell(
      appName: widget.flavor.displayName,
      modules: modules,
      authRepository: widget.authRepository,
      permissions: access.permissions,
    );
  }
}

/// Unknown deep link: honest not-found with a way back into the app.
class _NotFoundPage extends StatelessWidget {
  const _NotFoundPage();

  @override
  Widget build(BuildContext context) {
    final strings = LocaleController.instance.strings;
    return Scaffold(
      appBar: AppBar(title: Text(strings.pageNotFound)),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                strings.pageNotFoundMessage,
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () =>
                    Navigator.of(context).pushReplacementNamed('/app'),
                child: Text(strings.goToApp),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
