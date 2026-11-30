import 'package:material_ui/material_ui.dart';
import 'package:get_it/get_it.dart';
import 'package:http/http.dart' as http;

import 'app/app.dart';
import 'app/app_config.dart';
import 'app/error_handling.dart';
import 'app/router.dart';
import 'core/api/api_client.dart';
import 'core/api/auth_api.dart';
import 'core/api/packing_api.dart';
import 'core/api/social_providers_api.dart';
import 'core/api/tenant_api.dart';
import 'core/auth/auth_repository.dart';
import 'core/auth/session_store.dart';
import 'core/auth/social_auth_service.dart';
import 'core/printing/printer_service.dart';
import 'core/printing/printer_settings.dart';
import 'core/printing/sticker_printer.dart';
import 'core/utils/logger.dart';

/// Entry point: wires config + DI, then runs [App]. Nothing else lives
/// here.
Future<void> main() async {
  // First, so a startup failure shows a readable error screen instead
  // of a blank grey screen.
  installGlobalErrorHandling();
  WidgetsFlutterBinding.ensureInitialized();
  Logger.info('Packing', 'EcoMate Packing starting (env: ${AppConfig.appEnv})');

  final sessionStore = SessionStore();
  final apiClient = ApiClient(
    httpClient: http.Client(),
    sessionCookieProvider: sessionStore.getSessionCookie,
  );
  final authApi = AuthApi(apiClient);
  final tenantApi = TenantApi(apiClient);
  final authRepository = AuthRepository(authApi: authApi, sessionStore: sessionStore);
  final socialAuthService = SocialAuthService(
    providersApi: SocialProvidersApi(),
    authRepository: authRepository,
  );
  final packingApi = HttpPackingApi(apiClient: apiClient, sessionStore: sessionStore);
  final printerService = PrinterService();
  final printerSettingsStore = PrinterSettingsStore();

  final getIt = GetIt.instance;
  getIt.registerSingleton<SessionStore>(sessionStore);
  getIt.registerSingleton<ApiClient>(apiClient);
  getIt.registerSingleton<AuthApi>(authApi);
  getIt.registerSingleton<TenantApi>(tenantApi);
  getIt.registerSingleton<AuthRepository>(authRepository);
  getIt.registerSingleton<SocialAuthService>(socialAuthService);
  getIt.registerSingleton<PackingApi>(packingApi);
  getIt.registerSingleton<PrinterService>(printerService);
  getIt.registerSingleton<StickerPrinter>(printerService);
  getIt.registerSingleton<PrinterSettingsStore>(printerSettingsStore);

  final router = AppRouter(
    authRepository: authRepository,
    tenantApi: tenantApi,
    socialAuthService: socialAuthService,
  );
  runApp(App(router: router, authRepository: authRepository));
}
