import 'package:material_ui/material_ui.dart';

import '../core/auth/auth_repository.dart';
import '../core/theme/app_theme.dart';
import 'router.dart';

/// [MaterialApp] wiring: token-driven light/dark themes + router.
/// No business logic here.
class App extends StatefulWidget {
  const App({super.key, required this.router, required this.authRepository});

  final AppRouter router;
  final AuthRepository authRepository;

  @override
  State<App> createState() => _AppState();
}

class _AppState extends State<App> {
  bool _restored = false;

  @override
  void initState() {
    super.initState();
    _restore();
  }

  Future<void> _restore() async {
    await widget.authRepository.restoreSession();
    if (mounted) {
      setState(() => _restored = true);
    }
  }

  String get _initialRoute {
    return switch (widget.authRepository.currentState) {
      AuthState.authenticated => '/packing',
      AuthState.needsOrg => '/orgs',
      AuthState.unauthenticated => '/login',
    };
  }

  @override
  Widget build(BuildContext context) {
    if (!_restored) {
      return MaterialApp(
        title: 'EcoMate Packing',
        theme: AppTheme.light,
        darkTheme: AppTheme.dark,
        home: const Scaffold(body: Center(child: CircularProgressIndicator())),
      );
    }
    return MaterialApp(
      title: 'EcoMate Packing',
      theme: AppTheme.light,
      darkTheme: AppTheme.dark,
      themeMode: ThemeMode.system,
      initialRoute: _initialRoute,
      onGenerateRoute: widget.router.onGenerateRoute,
    );
  }
}
