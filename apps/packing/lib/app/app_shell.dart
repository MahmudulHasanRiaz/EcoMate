import 'dart:async';

import 'package:flutter/services.dart';
import 'package:get_it/get_it.dart';
import 'package:material_ui/material_ui.dart';

import '../core/auth/auth_repository.dart';
import '../core/l10n/app_strings.dart';
import '../core/printing/printer_service.dart';
import '../core/printing/printer_settings.dart';
import '../core/printing/sticker_printer.dart';
import '../core/theme/design_tokens.dart';
import '../features/packing/data/packing_models.dart';
import '../features/packing/data/packing_repository.dart';
import '../features/packing/data/packing_sync.dart';
import '../features/packing/presentation/history_page.dart';
import '../features/packing/presentation/home_page.dart';
import '../features/packing/presentation/more_page.dart';
import '../features/packing/presentation/order_page.dart';
import '../features/inbox/inbox_page.dart';
import '../features/packing/presentation/queue_page.dart';
import '../shared/widgets/brand_mark.dart';
import 'module_registry.dart';

/// Honest body for a module whose feature UI does not exist in this
/// build. Unimplemented modules are filtered out by the access gate
/// (see module_registry), so this is defence-in-depth only — it must
/// never read as a "Coming soon" promise inside a shipped app.
class ModuleNotAvailablePage extends StatelessWidget {
  const ModuleNotAvailablePage({super.key, required this.title, this.message});

  final String title;
  final String? message;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(title)),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(DesignTokens.pagePadding),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                Icons.inventory_2_outlined,
                size: 40,
                color: theme.colorScheme.primary,
              ),
              const SizedBox(height: 12),
              Text(title, style: theme.textTheme.titleMedium),
              const SizedBox(height: 6),
              Text(
                message ?? context.strings.moduleNotAvailable(title),
                style: theme.textTheme.bodySmall,
                textAlign: TextAlign.center,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Shown when the signed-in user may enter no module in this app for
/// the active organization (missing permission and/or package
/// feature), or when access could not be verified. The [message]
/// states the honest reason and [diagnostic] names the host / call /
/// status so a screenshot self-diagnoses (Build 12). No module
/// content is rendered. Content is capped at 400px and centered at
/// every width; buttons size to their labels.
class NoAccessPage extends StatelessWidget {
  const NoAccessPage({
    super.key,
    required this.appName,
    this.title,
    this.icon = Icons.lock_outline,
    this.message,
    this.diagnostic,
    this.onRetry,
    this.retrying = false,
    this.authRepository,
  });

  final String appName;

  /// Screen title. Defaults to "No access"; server failures pass
  /// "Server unavailable" so a 502 is never mislabelled as a
  /// permission denial.
  final String? title;
  final IconData icon;
  final String? message;

  /// Language-neutral diagnostic line (host · endpoint · status).
  final String? diagnostic;
  final VoidCallback? onRetry;

  /// True while a retry is in flight: progress shows, buttons lock.
  final bool retrying;
  final AuthRepository? authRepository;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final strings = context.strings;
    return Scaffold(
      appBar: AppBar(title: AppBrandTitle(appName)),
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(DesignTokens.pagePadding),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 400),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(icon, size: 40, color: theme.colorScheme.primary),
                const SizedBox(height: 12),
                Text(
                  title ?? strings.noAccess,
                  style: theme.textTheme.titleMedium,
                ),
                const SizedBox(height: 6),
                Text(
                  message ?? strings.noAccessMessage,
                  style: theme.textTheme.bodySmall,
                  textAlign: TextAlign.center,
                ),
                if (diagnostic != null && diagnostic!.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    '${strings.diagnosticLabel}: $diagnostic',
                    style: theme.textTheme.bodySmall?.copyWith(
                      fontSize: 11,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                    textAlign: TextAlign.center,
                  ),
                ],
                if (retrying) ...[
                  const SizedBox(height: 12),
                  const EcoMateLoader(size: EcoMateLoader.small),
                  const SizedBox(height: 6),
                  Text(
                    strings.checkingAccess,
                    style: theme.textTheme.bodySmall,
                    textAlign: TextAlign.center,
                  ),
                ],
                const SizedBox(height: 16),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  alignment: WrapAlignment.center,
                  children: [
                    if (onRetry != null)
                      OutlinedButton(
                        onPressed: retrying ? null : onRetry,
                        child: Text(strings.retry),
                      ),
                    OutlinedButton(
                      onPressed: retrying
                          ? null
                          : () => Navigator.of(context).pushNamed(
                              '/orgs',
                              arguments: const <String, dynamic>{
                                'switching': true,
                              },
                            ),
                      child: Text(strings.switchOrganization),
                    ),
                    if (authRepository != null)
                      TextButton(
                        onPressed: retrying
                            ? null
                            : () async {
                                await authRepository!.signOut();
                                if (context.mounted) {
                                  Navigator.of(context)
                                      .pushReplacementNamed('/login');
                                }
                              },
                        child: Text(strings.signOut),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Permission/module-aware shell: the nav is built from the ACTIVE
/// module's sections in the registry — never hard-coded here. Today the
/// only live module is packing, so the nav is Home / Queue / My Hold /
/// Done / More. When another module goes live, its descriptor's
/// sections become the nav the moment the user switches to it (from a
/// Home module tile); upcoming modules never appear in the nav.
///
/// Two shells from one registry (Desktop Packing foundation):
/// - narrow (< [DesignTokens.desktopRailMinWidth]): the original bottom
///   nav, unchanged.
/// - wide (≥ the breakpoint): a NavigationRail sidebar from the SAME
///   sections, and the packing Queue section renders master-detail —
///   the order opens in a detail pane instead of a pushed route.
/// `Ctrl+1..9` jumps to a section on either shell. Tenant switching
/// rebuilds this whole widget (the org picker replaces the route), so
/// rail selection and the detail pane never leak across tenants.
///
/// Tab bar height comes from tokens (60px) and safe-area insets are
/// respected on mobile. The packing repository/printer are resolved
/// from GetIt in production; tests inject them directly.
class AppShell extends StatefulWidget {
  const AppShell({
    super.key,
    required this.modules,
    this.appName = 'EcoMate',
    this.initialIndex = 0,
    this.repository,
    this.printer,
    this.printerService,
    this.settingsStore,
    this.authRepository,
    this.enableCamera = true,
    this.permissions,
  });

  /// Already flavour + permission + package filtered modules
  /// (see [allowedModules]). Empty renders [NoAccessPage].
  final List<AppModuleDescriptor> modules;

  final String appName;

  final int initialIndex;

  /// Injected in tests; resolved from GetIt in production.
  final PackingRepository? repository;
  final StickerPrinter? printer;
  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;

  /// False in widget tests — scanner/order pages render manual input.
  final bool enableCamera;

  /// Effective permission keys from the access gate, forwarded to
  /// modules that gate actions inside the page (EcoChat composer:
  /// view-only without create/edit). Null in tests/seed mode.
  final Set<String>? permissions;

  @override
  State<AppShell> createState() => _AppShellState();
}

class _AppShellState extends State<AppShell> with WidgetsBindingObserver {
  late int _moduleIndex;
  int _sectionIndex = 0;

  /// The order shown in the desktop detail pane (master-detail); null
  /// shows the empty-state pane. Mobile never uses it.
  QueueItem? _paneOrder;

  /// Verified progress in the pane, reported by OrderPage — drives
  /// the leave veto for section/module switches and opening another
  /// order (previously only the pane Close button asked).
  int _paneVerified = 0;
  int _paneTotal = 0;
  bool _panePacked = false;

  /// Stable per-order key so the pane State (verified progress, lock)
  /// survives window resize across the 900px breakpoint via
  /// reparenting, instead of remounting unverified + unlocked.
  GlobalKey _paneKey = GlobalKey();
  String? _paneKeyOrderId;

  void _setPaneOrder(QueueItem? order) {
    _paneOrder = order;
    _paneVerified = 0;
    _paneTotal = 0;
    _panePacked = false;
    if (order != null && order.id != _paneKeyOrderId) {
      _paneKey = GlobalKey();
      _paneKeyOrderId = order.id;
    }
    if (order == null) _paneKeyOrderId = null;
  }

  /// Same leave-with-verified veto as the pane Close button.
  Future<bool> _confirmLeavePane() async {
    if (_paneOrder == null || _paneVerified == 0 || _panePacked) {
      return true;
    }
    final strings = context.strings;
    final leave = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(strings.leaveWithoutPackingTitle()),
        content: Text(
          strings.leaveWithoutPackingBody(_paneVerified, _paneTotal),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(strings.stay),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(strings.leave),
          ),
        ],
      ),
    );
    return leave == true;
  }

  /// Sync service without forcing repository resolution (the
  /// no-access shell must render even with nothing registered).
  PackingSyncService? get _syncService =>
      widget.repository?.syncService ?? _tryGet<PackingSyncService>();

  /// Null in flavours without the packing module (Phase 4: the
  /// packing stack is not constructed there). Packing sections are
  /// unreachable in those flavours, so [_ModuleBody] only force-
  /// unwraps inside its packing branch.
  PackingRepository? get _repository =>
      widget.repository ?? _tryGet<PackingRepository>();

  StickerPrinter? get _printer => widget.printer ?? _tryGet<StickerPrinter>();

  PrinterService? get _printerService =>
      widget.printerService ?? _tryGet<PrinterService>();

  PrinterSettingsStore? get _settingsStore =>
      widget.settingsStore ?? _tryGet<PrinterSettingsStore>();

  AuthRepository? get _authRepository =>
      widget.authRepository ?? _tryGet<AuthRepository>();

  static T? _tryGet<T extends Object>() {
    final getIt = GetIt.instance;
    return getIt.isRegistered<T>() ? getIt<T>() : null;
  }

  @override
  void initState() {
    super.initState();
    _moduleIndex = widget.modules.isEmpty
        ? 0
        : widget.initialIndex.clamp(0, widget.modules.length - 1);
    WidgetsBinding.instance.addObserver(this);
    // Shell mount = login / org select / tenant switch: replay any
    // queued work for the now-active tenant, then screens revalidate.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _syncService?.syncNow();
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Resume: sync queued work first; syncCompleted then makes the
    // visible screens revalidate online (online-first freshness).
    if (state == AppLifecycleState.resumed) {
      _syncService?.syncNow();
    }
  }

  AppModuleDescriptor get _module => widget.modules[_moduleIndex];

  List<ModuleSection> get _sections => _module.sections;

  void _goToSection(String id) {
    final index = _sections.indexWhere((s) => s.id == id);
    if (index >= 0) unawaited(_selectSection(index));
  }

  Future<void> _selectSection(int index) async {
    if (index == _sectionIndex) return;
    if (!await _confirmLeavePane() || !mounted) return;
    setState(() {
      _sectionIndex = index;
      // Leaving the queue discards the detail pane; OrderPage's dispose
      // releases the pack lock best-effort when it had no finish path.
      _setPaneOrder(null);
    });
  }

  Future<void> _selectModule(String id) async {
    final index = widget.modules.indexWhere((m) => m.id == id);
    if (index < 0 || index == _moduleIndex) return;
    if (!await _confirmLeavePane() || !mounted) return;
    setState(() {
      _moduleIndex = index;
      _sectionIndex = 0;
      _setPaneOrder(null);
    });
  }

  static const List<LogicalKeyboardKey> _digitKeys = <LogicalKeyboardKey>[
    LogicalKeyboardKey.digit1,
    LogicalKeyboardKey.digit2,
    LogicalKeyboardKey.digit3,
    LogicalKeyboardKey.digit4,
    LogicalKeyboardKey.digit5,
    LogicalKeyboardKey.digit6,
    LogicalKeyboardKey.digit7,
    LogicalKeyboardKey.digit8,
    LogicalKeyboardKey.digit9,
  ];

  /// Ctrl/Cmd + digit jumps to a section (both shells). VoidCallback
  /// bindings — CallbackShortcuts in this Flutter version maps
  /// activators straight to callbacks (no Intent plumbing needed).
  Map<ShortcutActivator, VoidCallback> _sectionShortcuts(
    List<ModuleSection> sections,
  ) {
    final bindings = <ShortcutActivator, VoidCallback>{};
    for (var i = 0; i < sections.length && i < _digitKeys.length; i++) {
      final index = i;
      bindings[LogicalKeySet(LogicalKeyboardKey.control, _digitKeys[i])] = () =>
          unawaited(_selectSection(index));
      bindings[LogicalKeySet(LogicalKeyboardKey.meta, _digitKeys[i])] = () =>
          unawaited(_selectSection(index));
    }
    return bindings;
  }

  @override
  Widget build(BuildContext context) {
    final modules = widget.modules;
    if (modules.isEmpty) {
      return NoAccessPage(
        appName: widget.appName,
        authRepository: _authRepository,
      );
    }
    final module = _module;
    final sections = _sections;
    final strings = context.strings;
    final navItems = sections.isEmpty
        ? <BottomNavigationBarItem>[
            BottomNavigationBarItem(
              icon: Icon(module.icon),
              label: strings.moduleTitle(module.id, module.title),
            ),
          ]
        : sections
              .map(
                (s) => BottomNavigationBarItem(
                  icon: Icon(s.icon),
                  label: strings.sectionTitle(s.id, s.title),
                ),
              )
              .toList(growable: false);
    final currentNavIndex = sections.isEmpty
        ? 0
        : _sectionIndex.clamp(0, sections.length - 1);

    return CallbackShortcuts(
      bindings: _sectionShortcuts(sections),
      child: Focus(
        autofocus: true,
        child: LayoutBuilder(
          builder: (context, constraints) {
            final wide =
                constraints.maxWidth >= DesignTokens.desktopRailMinWidth;
            return Scaffold(
              body: wide
                  ? _wideBody(module, sections, currentNavIndex)
                  : _narrowBody(module, sections, currentNavIndex),
              // Single-module app with no sections (EcoMate Inbox)
              // gets NO bottom nav — a one-item bar is dead space.
              // All-in-one switches modules via the chips row.
              bottomNavigationBar: wide || sections.length <= 1
                  ? null
                  : SafeArea(
                      top: false,
                      child: SizedBox(
                        height: DesignTokens.tabBarHeight,
                        child: BottomNavigationBar(
                          type: BottomNavigationBarType.fixed,
                          currentIndex: currentNavIndex,
                          onTap: _selectSection,
                          items: navItems,
                        ),
                      ),
                    ),
            );
          },
        ),
      ),
    );
  }

  Widget _moduleChipsRow() {
    final modules = widget.modules;
    final module = _module;
    if (modules.length <= 1) return const SizedBox.shrink();
    return SafeArea(
      bottom: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              for (final item in modules)
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: ChoiceChip(
                    avatar: Icon(item.icon, size: 16),
                    label: Text(
                      context.strings.moduleTitle(item.id, item.title),
                    ),
                    selected: item.id == module.id,
                    onSelected: (_) => unawaited(_selectModule(item.id)),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _narrowBody(
    AppModuleDescriptor module,
    List<ModuleSection> sections,
    int currentNavIndex,
  ) {
    // Resized below the breakpoint with an order open: keep the same
    // pane (GlobalKey reparenting preserves verified progress + lock)
    // full-screen instead of discarding it.
    if (_paneOrder != null && module.id == 'packing') {
      return Column(
        children: [
          _moduleChipsRow(),
          Expanded(child: _paneWidget()),
        ],
      );
    }
    return Column(
      children: [
        _moduleChipsRow(),
        Expanded(
          child: _moduleBody(
            module,
            sections,
            currentNavIndex,
            openInPane: false,
          ),
        ),
      ],
    );
  }

  Widget _paneWidget() {
    final paneOrder = _paneOrder!;
    return OrderPage(
      key: _paneKey,
      order: paneOrder,
      repository: _repository!,
      printer: _printer,
      enableCamera: widget.enableCamera,
      embedded: true,
      onClose: () => setState(() => _setPaneOrder(null)),
      onProgressChanged: (verified, total, packed) {
        _paneVerified = verified;
        _paneTotal = total;
        _panePacked = packed;
      },
    );
  }

  /// Wide shell: rail sidebar (same registry sections) + content; the
  /// packing Queue section becomes master-detail.
  Widget _wideBody(
    AppModuleDescriptor module,
    List<ModuleSection> sections,
    int currentNavIndex,
  ) {
    final content = _moduleBody(
      module,
      sections,
      currentNavIndex,
      // Build 11: every packing section opens orders into the pane
      // on wide windows (Home/My Hold included), not just Queue.
      openInPane: module.id == 'packing' && sections.isNotEmpty,
    );
    return Column(
      children: [
        _moduleChipsRow(),
        Expanded(
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (sections.isNotEmpty)
                SizedBox(
                  width: DesignTokens.desktopRailWidth,
                  child: NavigationRail(
                    selectedIndex: currentNavIndex,
                    onDestinationSelected: _selectSection,
                    labelType: NavigationRailLabelType.all,
                    destinations: [
                      for (final s in sections)
                        NavigationRailDestination(
                          icon: Icon(s.icon),
                          selectedIcon: Icon(s.icon),
                          label: Text(
                            context.strings.sectionTitle(s.id, s.title),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            textAlign: TextAlign.center,
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                    ],
                  ),
                ),
              const VerticalDivider(width: 1, thickness: 1),
              Expanded(child: content),
            ],
          ),
        ),
      ],
    );
  }

  Widget _moduleBody(
    AppModuleDescriptor module,
    List<ModuleSection> sections,
    int currentNavIndex, {
    required bool openInPane,
  }) {
    if (module.id == 'packing' && openInPane && sections.isNotEmpty) {
      // Desktop master-detail for EVERY packing section: section
      // list/hub on the left, order detail pane on the right. Queue
      // always shows the (possibly empty) pane; Home/My Hold/Done/
      // More take the full width until an order opens, then split.
      // The Row/SizedBox structure never changes shape, so section
      // state (scroll, loaded data) survives the split.
      final paneOrder = _paneOrder;
      final sectionId = sections[currentNavIndex].id;
      final isQueue = sectionId == 'queue';
      return LayoutBuilder(
        builder: (context, constraints) {
          final split = isQueue || paneOrder != null;
          return Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                width: split
                    ? DesignTokens.desktopListPaneWidth(
                        MediaQuery.sizeOf(context).width,
                      )
                    : constraints.maxWidth,
                child: isQueue
                    ? QueuePage(
                        repository: _repository!,
                        printer: _printer,
                        enableCamera: widget.enableCamera,
                        embedded: true,
                        openInPane: true,
                        // One wedge listener at a time: pane open =
                        // SKU verify.
                        wedgeEnabled: paneOrder == null,
                        activeOrderId: paneOrder?.id,
                        onBeforeOpen: _confirmLeavePane,
                        onOrderOpened: (order) =>
                            setState(() => _setPaneOrder(order)),
                      )
                    : _sectionBody(module, sections, currentNavIndex),
              ),
              if (split) ...[
                const VerticalDivider(width: 1, thickness: 1),
                Expanded(
                  child: paneOrder == null
                      ? const _EmptyDetailPane(
                          key: ValueKey('queue-detail-empty'),
                        )
                      : _paneWidget(),
                ),
              ],
            ],
          );
        },
      );
    }
    return _sectionBody(module, sections, currentNavIndex);
  }

  Widget _sectionBody(
    AppModuleDescriptor module,
    List<ModuleSection> sections,
    int currentNavIndex,
  ) {
    return _ModuleBody(
      module: module,
      sectionId: sections.isEmpty ? null : sections[currentNavIndex].id,
      repository: _repository,
      printer: _printer,
      printerService: _printerService,
      settingsStore: _settingsStore,
      authRepository: _authRepository,
      enableCamera: widget.enableCamera,
      permissions: widget.permissions,
      onGoToQueue: () => _goToSection('queue'),
      onSelectModule: _selectModule,
      modules: widget.modules,
      onOrderOpened: (order) => setState(() => _setPaneOrder(order)),
      onBeforeOpen: _confirmLeavePane,
      activeOrderId: _paneOrder?.id,
    );
  }
}

/// Detail-pane empty state — nothing opened yet from the queue.
class _EmptyDetailPane extends StatelessWidget {
  const _EmptyDetailPane({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ColoredBox(
      color: theme.scaffoldBackgroundColor,
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.inventory_2_outlined,
              size: 40,
              color: theme.colorScheme.primary,
            ),
            const SizedBox(height: 12),
            Text(
              context.strings.pickOrderFromQueue,
              style: theme.textTheme.titleMedium,
            ),
            const SizedBox(height: 6),
            Text(
              context.strings.pickOrderFromQueueHint,
              style: theme.textTheme.bodySmall,
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}

class _ModuleBody extends StatelessWidget {
  const _ModuleBody({
    required this.module,
    required this.sectionId,
    required this.repository,
    required this.printer,
    required this.printerService,
    required this.settingsStore,
    required this.authRepository,
    required this.enableCamera,
    required this.permissions,
    required this.onGoToQueue,
    required this.onSelectModule,
    required this.modules,
    this.onOrderOpened,
    this.onBeforeOpen,
    this.activeOrderId,
  });

  final AppModuleDescriptor module;

  /// Active section id, or null for a module with no sections.
  final String? sectionId;
  final PackingRepository? repository;
  final StickerPrinter? printer;
  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;
  final bool enableCamera;
  final Set<String>? permissions;
  final VoidCallback onGoToQueue;
  final void Function(String moduleId) onSelectModule;
  final List<AppModuleDescriptor> modules;

  /// Desktop pane hosting for Home/My Hold order opens. The shell
  /// only splits wide; narrow sections receive these too but the
  /// pages check width via [openInPane] computed here.
  final void Function(QueueItem order)? onOrderOpened;
  final Future<bool> Function()? onBeforeOpen;
  final String? activeOrderId;

  @override
  Widget build(BuildContext context) {
    // Pane hosting only at/above the desktop breakpoint; below it
    // Home/My Hold keep the mobile full-screen push.
    final openInPane =
        MediaQuery.sizeOf(context).width >= DesignTokens.desktopRailMinWidth;
    if (module.id == 'packing') {
      return switch (sectionId) {
        'queue' => QueuePage(
          repository: repository!,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
        ),
        'my-hold' => HistoryPage(
          repository: repository!,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
          initialTab: 1,
          openInPane: openInPane,
          onOrderOpened: onOrderOpened,
          onBeforeOpen: onBeforeOpen,
          activeOrderId: activeOrderId,
        ),
        'done' => HistoryPage(
          repository: repository!,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
          initialTab: 0,
        ),
        'more' => MorePage(
          printerService: printerService,
          settingsStore: settingsStore,
          authRepository: authRepository,
          syncService: repository!.syncService,
        ),
        _ => HomePage(
          repository: repository!,
          printer: printer,
          printerService: printerService,
          settingsStore: settingsStore,
          onGoToQueue: onGoToQueue,
          onSelectModule: onSelectModule,
          modules: modules,
          enableCamera: enableCamera,
          openInPane: openInPane,
          onOrderOpened: onOrderOpened,
          onBeforeOpen: onBeforeOpen,
          activeOrderId: activeOrderId,
        ),
      };
    }
    if (module.id == 'inbox') {
      return InboxPage(permissions: permissions);
    }
    if (module.pageBuilder != null) {
      return Builder(builder: module.pageBuilder!);
    }
    final title = context.strings.moduleTitle(module.id, module.title);
    return ModuleNotAvailablePage(
      title: title,
      message: context.strings.moduleNotAvailable(title),
    );
  }
}
