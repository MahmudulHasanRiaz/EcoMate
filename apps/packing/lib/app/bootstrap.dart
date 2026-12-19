import 'package:material_ui/material_ui.dart';
import 'package:get_it/get_it.dart';
import 'package:http/http.dart' as http;

import '../core/api/api_client.dart';
import '../core/api/auth_api.dart';
import '../core/api/module_access_api.dart';
import '../core/api/packing_api.dart';
import '../core/api/social_providers_api.dart';
import '../core/api/tenant_api.dart';
import '../core/auth/auth_repository.dart';
import '../core/auth/session_store.dart';
import '../core/auth/social_auth_service.dart';
import '../core/printing/printer_service.dart';
import '../core/realtime/tenant_realtime_client.dart';
import '../core/printing/printer_settings.dart';
import '../core/printing/sticker_printer.dart';
import '../core/utils/logger.dart';
import 'app.dart';
import 'app_config.dart';
import 'app_flavor.dart';
import 'error_handling.dart';
import 'router.dart';

/// Shared startup for every EcoMate app flavour: wires config + DI for
/// [flavor], then runs [App]. Entry points only pick the flavour.
Future<void> bootstrap(AppFlavor flavor) async {
  // First, so a startup failure shows a readable error screen instead
  // of a blank grey screen.
  installGlobalErrorHandling();
  WidgetsFlutterBinding.ensureInitialized();
  Logger.info(
    flavor.id,
    '${flavor.displayName} starting (env: ${AppConfig.appEnv})',
  );

  final sessionStore = SessionStore();
  final apiClient = ApiClient(
    httpClient: http.Client(),
    sessionCookieProvider: sessionStore.getSessionCookie,
  );
  final authApi = AuthApi(apiClient);
  final tenantApi = TenantApi(apiClient);
  final authRepository = AuthRepository(
    authApi: authApi,
    sessionStore: sessionStore,
  );
  final socialAuthService = SocialAuthService(
    providersApi: SocialProvidersApi(),
    authRepository: authRepository,
  );
  final packingApi = HttpPackingApi(
    apiClient: apiClient,
    sessionStore: sessionStore,
  );
  final moduleAccessApi = HttpModuleAccessApi(
    apiClient: apiClient,
    sessionStore: sessionStore,
  );
  final printerService = PrinterService();
  final printerSettingsStore = PrinterSettingsStore();

  final getIt = GetIt.instance;
  getIt.registerSingleton<AppFlavor>(flavor);
  getIt.registerSingleton<SessionStore>(sessionStore);
  getIt.registerSingleton<ApiClient>(apiClient);
  getIt.registerSingleton<AuthApi>(authApi);
  getIt.registerSingleton<TenantApi>(tenantApi);
  getIt.registerSingleton<AuthRepository>(authRepository);
  getIt.registerSingleton<SocialAuthService>(socialAuthService);
  getIt.registerSingleton<PackingApi>(packingApi);
  // Tenant realtime (/tenant Socket.IO): registered, not connected —
  // QueuePage acquires/releases it with its lifecycle (refcounted).
  getIt.registerSingleton<TenantRealtimeSource>(
    TenantRealtimeClient(
      originProvider: packingApi.tenantOrigin,
      ticketFetcher: packingApi.fetchRealtimeTicket,
    ),
  );
  getIt.registerSingleton<ModuleAccessApi>(moduleAccessApi);
  getIt.registerSingleton<PrinterService>(printerService);
  getIt.registerSingleton<StickerPrinter>(printerService);
  getIt.registerSingleton<PrinterSettingsStore>(printerSettingsStore);

  final router = AppRouter(
    flavor: flavor,
    authRepository: authRepository,
    tenantApi: tenantApi,
    moduleAccessApi: moduleAccessApi,
    socialAuthService: socialAuthService,
  );
  runApp(App(flavor: flavor, router: router, authRepository: authRepository));
}
