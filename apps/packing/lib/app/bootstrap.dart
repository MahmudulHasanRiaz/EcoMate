import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:material_ui/material_ui.dart';
import 'package:get_it/get_it.dart';
import 'package:http/http.dart' as http;

import '../core/api/api_client.dart';
import '../core/api/auth_api.dart';
import '../core/api/attendance_api.dart';
import '../core/api/inbox_api.dart';
import '../core/api/module_access_api.dart';
import '../core/api/packing_api.dart';
import '../core/api/social_providers_api.dart';
import '../core/api/tenant_api.dart';
import '../core/auth/auth_repository.dart';
import '../core/auth/session_store.dart';
import '../core/auth/social_auth_service.dart';
import '../core/l10n/locale_controller.dart';
import '../core/printing/printer_service.dart';
import '../core/realtime/tenant_realtime_client.dart';
import '../core/storage/app_database.dart';
import '../core/storage/outbox_store.dart';
import '../core/storage/queue_cache.dart';
import '../core/utils/connectivity.dart';
import '../features/inbox/inbox_realtime.dart';
import '../features/inbox/inbox_repository.dart';
import '../features/packing/data/packing_repository.dart';
import '../features/packing/data/packing_sync.dart';
import '../core/printing/printer_settings.dart';
import '../core/printing/sticker_printer.dart';
import '../core/utils/logger.dart';
import 'app.dart';
import 'desktop_close_guard.dart';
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
  // Phase 4: cap decoded-image memory (default 100MB/1000 images is
  // wasteful on low-end phones; chat media decodes at display size).
  PaintingBinding.instance.imageCache
    ..maximumSizeBytes = 64 << 20
    ..maximumSize = 200;
  // Persisted manual language wins over the device-locale default.
  // Bounded: a hung secure-storage read must never block startup.
  await LocaleController.instance.loadPersisted().timeout(
    const Duration(seconds: 3),
    onTimeout: () {},
  );
  Logger.info(
    flavor.id,
    '${flavor.displayName} starting (env: ${AppConfig.appEnv})',
  );

  final sessionStore = SessionStore();
  final apiClient = ApiClient(
    httpClient: http.Client(),
    sessionCookieProvider: sessionStore.getSessionCookie,
    // Session cookie only to env hosts + the active organization's
    // tenant host (custom domains included via the active org).
    cookieHostsProvider: () async {
      String hostOf(String value) =>
          Uri.tryParse(value)?.host.isNotEmpty == true
          ? Uri.parse(value).host
          : value.split('/').first;
      final org = await sessionStore.getActiveOrg();
      return <String>{
        hostOf(AppConfig.authHost),
        hostOf(AppConfig.platformApiHost),
        hostOf(AppConfig.consoleHost),
        if (org != null)
          hostOf(
            AppConfig.selectTenantApiHost(
              slug: org.slug,
              returnedHost: org.host,
            ),
          ),
      };
    },
  );
  final authApi = AuthApi(apiClient);
  final tenantApi = TenantApi(apiClient);
  final authRepository = AuthRepository(
    authApi: authApi,
    sessionStore: sessionStore,
    tenantApi: tenantApi,
  );
  final socialAuthService = SocialAuthService(
    providersApi: SocialProvidersApi(),
    authRepository: authRepository,
  );
  final packingApi = HttpPackingApi(
    apiClient: apiClient,
    sessionStore: sessionStore,
  );
  final inboxApi = HttpInboxApi(
    apiClient: apiClient,
    sessionStore: sessionStore,
  );
  final moduleAccessApi = HttpModuleAccessApi(
    apiClient: apiClient,
    sessionStore: sessionStore,
  );
  // Phase 4 cold start: the packing stack (printer transports,
  // Drift outbox/cache, sync service + its connectivity subscription)
  // is only constructed for flavours that register the packing
  // module. EcoMate Inbox / Orders / POS never touch it; the shell
  // already null-guards every packing service lookup.
  final hasPacking = flavor.moduleIds.contains('packing');
  final printerService = hasPacking ? PrinterService() : null;
  final printerSettingsStore = hasPacking ? PrinterSettingsStore() : null;

  // Online-first offline fallback: tenant-scoped outbox + read cache.
  // Native/desktop share one Drift database; web uses in-memory
  // stores (queued work does not survive a page reload on web —
  // stated in ARCHITECTURE.md and the sync banner copy stays honest:
  // web is not the offline packing surface).
  final connectivity = ConnectivityService();
  // Drift/SQLite for EVERY native flavour (Boss 2027-01-01):
  // EcoChat offline cache (list/threads/profile) shares the
  // tenant-partitioned CachedQueues store with packing; only
  // the packing sync/printer stack stays flavour-gated.
  final AppDatabase? database = kIsWeb ? null : AppDatabase();
  final QueueCache queueCache = database == null
      ? InMemoryQueueCache()
      : DriftQueueCache(database);
  final PackingSyncService? packingSync;
  final PackingRepository? packingRepository;
  if (hasPacking) {
    final outbox = database == null
        ? OutboxStore.memory(connectivity: connectivity)
        : OutboxStore(DriftOutboxBackend(database), connectivity: connectivity);
    packingSync = PackingSyncService(
      outbox: outbox,
      api: packingApi,
      tenantIdProvider: () async => (await sessionStore.getActiveOrg())?.id,
      connectivity: connectivity,
    );
    packingRepository = PackingRepository(
      packingApi,
      syncService: packingSync,
      cache: queueCache,
    );
  } else {
    packingSync = null;
    packingRepository = null;
  }

  final getIt = GetIt.instance;
  getIt.registerSingleton<AppFlavor>(flavor);
  getIt.registerSingleton<LocaleController>(LocaleController.instance);
  getIt.registerSingleton<SessionStore>(sessionStore);
  getIt.registerSingleton<ApiClient>(apiClient);
  getIt.registerSingleton<AuthApi>(authApi);
  getIt.registerSingleton<TenantApi>(tenantApi);
  getIt.registerSingleton<AuthRepository>(authRepository);
  getIt.registerSingleton<SocialAuthService>(socialAuthService);
  getIt.registerSingleton<PackingApi>(packingApi);
  // Tenant realtime (/tenant Socket.IO): registered, not connected —
  // QueuePage acquires/releases it with its lifecycle (refcounted).
  if (hasPacking) {
    getIt.registerSingleton<TenantRealtimeSource>(
      TenantRealtimeClient(
        originProvider: packingApi.tenantOrigin,
        ticketFetcher: packingApi.fetchRealtimeTicket,
      ),
    );
  }
  getIt.registerSingleton<ModuleAccessApi>(moduleAccessApi);
  // Unified Inbox (Phase 2): staging API + Socket.IO /inbox,
  // registered, not connected — InboxPage acquires/releases the
  // realtime client with its lifecycle (refcounted).
  getIt.registerSingleton<InboxApi>(inboxApi);
  // HR self-service attendance (header clock in Inbox): same
  // backend state as web admin; page gates on admin_hr feature.
  getIt.registerSingleton<AttendanceApi>(
    HttpAttendanceApi(apiClient: apiClient, sessionStore: sessionStore),
  );
  getIt.registerSingleton<InboxRepository>(InboxRepository(inboxApi));
  getIt.registerSingleton<InboxRealtimeSource>(
    InboxRealtimeClient(
      originProvider: inboxApi.tenantOrigin,
      ticketFetcher: inboxApi.fetchRealtimeTicket,
    ),
  );
  getIt.registerSingleton<ConnectivityService>(connectivity);
  getIt.registerSingleton<QueueCache>(queueCache);
  if (database != null) getIt.registerSingleton<AppDatabase>(database);
  if (printerService != null && printerSettingsStore != null) {
    getIt.registerSingleton<PrinterService>(printerService);
    getIt.registerSingleton<StickerPrinter>(printerService);
    getIt.registerSingleton<PrinterSettingsStore>(printerSettingsStore);
  }
  if (packingSync != null && packingRepository != null) {
    getIt.registerSingleton<PackingSyncService>(packingSync);
    getIt.registerSingleton<PackingRepository>(packingRepository);
    // Desktop: warn before closing with unsynced work (native
    // runners ask over the ecomate/window channel; no-op on
    // mobile/web). Packing flavours only — Inbox has no outbox.
    DesktopCloseGuard(
      syncService: packingSync,
      navigatorKey: rootNavigatorKey,
    ).install();
  }

  final router = AppRouter(
    flavor: flavor,
    authRepository: authRepository,
    tenantApi: tenantApi,
    moduleAccessApi: moduleAccessApi,
    socialAuthService: socialAuthService,
  );
  runApp(App(flavor: flavor, router: router, authRepository: authRepository));
}
