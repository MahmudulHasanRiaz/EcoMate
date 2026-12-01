import 'package:get_it/get_it.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api/packing_api.dart';
import '../core/auth/auth_repository.dart';
import '../core/printing/printer_service.dart';
import '../core/printing/printer_settings.dart';
import '../core/printing/sticker_printer.dart';
import '../core/theme/design_tokens.dart';
import '../features/packing/data/packing_repository.dart';
import '../features/packing/presentation/history_page.dart';
import '../features/packing/presentation/home_page.dart';
import '../features/packing/presentation/more_page.dart';
import '../features/packing/presentation/queue_page.dart';
import 'module_registry.dart';

/// Placeholder body for a module whose feature screen has not landed
/// yet. Future modules use this until their feature slice wires its
/// page in; the shell itself is complete and module-driven.
class ModulePlaceholderPage extends StatelessWidget {
  const ModulePlaceholderPage({super.key, required this.title, this.message});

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
                message ?? 'This screen lands with the packing feature slice.',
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

/// Role/module-aware shell: the bottom nav is built from the ACTIVE
/// module's sections in the registry — never hard-coded here. Today the
/// only live module is packing, so the nav is Home / Queue / My Hold /
/// Done / More. When another module goes live, its descriptor's
/// sections become the nav the moment the user switches to it (from a
/// Home module tile); upcoming modules never appear in the nav.
///
/// Tab bar height comes from tokens (43px) and safe-area insets are
/// respected. The packing repository/printer are resolved from GetIt
/// in production; tests inject them directly.
class AppShell extends StatefulWidget {
  const AppShell({
    super.key,
    required this.modules,
    this.initialIndex = 0,
    this.repository,
    this.printer,
    this.printerService,
    this.settingsStore,
    this.authRepository,
    this.enableCamera = true,
  });

  /// Already role-filtered LIVE modules (see [modulesForRoles]).
  final List<AppModuleDescriptor> modules;

  final int initialIndex;

  /// Injected in tests; resolved from GetIt in production.
  final PackingRepository? repository;
  final StickerPrinter? printer;
  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;

  /// False in widget tests — scanner/order pages render manual input.
  final bool enableCamera;

  @override
  State<AppShell> createState() => _AppShellState();
}

class _AppShellState extends State<AppShell> {
  late int _moduleIndex;
  int _sectionIndex = 0;

  PackingRepository get _repository =>
      widget.repository ?? PackingRepository(GetIt.instance<PackingApi>());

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
    _moduleIndex = widget.initialIndex.clamp(0, widget.modules.length - 1);
  }

  AppModuleDescriptor get _module => widget.modules[_moduleIndex];

  List<ModuleSection> get _sections => _module.sections;

  void _goToSection(String id) {
    final index = _sections.indexWhere((s) => s.id == id);
    if (index >= 0) setState(() => _sectionIndex = index);
  }

  void _selectModule(String id) {
    final index = widget.modules.indexWhere((m) => m.id == id);
    if (index >= 0) {
      setState(() {
        _moduleIndex = index;
        _sectionIndex = 0;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final modules = widget.modules;
    if (modules.isEmpty) {
      return const ModulePlaceholderPage(
        title: 'EcoMate',
        message: 'No modules are available for your role.',
      );
    }
    final module = _module;
    final sections = _sections;
    final navItems = sections.isEmpty
        ? <BottomNavigationBarItem>[
            BottomNavigationBarItem(
              icon: Icon(module.icon),
              label: module.title,
            ),
          ]
        : sections
              .map(
                (s) =>
                    BottomNavigationBarItem(icon: Icon(s.icon), label: s.title),
              )
              .toList(growable: false);
    final currentNavIndex = sections.isEmpty
        ? 0
        : _sectionIndex.clamp(0, sections.length - 1);
    return Scaffold(
      body: _ModuleBody(
        module: module,
        sectionId: sections.isEmpty ? null : sections[currentNavIndex].id,
        repository: _repository,
        printer: _printer,
        printerService: _printerService,
        settingsStore: _settingsStore,
        authRepository: _authRepository,
        enableCamera: widget.enableCamera,
        onGoToQueue: () => _goToSection('queue'),
        onSelectModule: _selectModule,
      ),
      bottomNavigationBar: SafeArea(
        top: false,
        child: SizedBox(
          height: DesignTokens.tabBarHeight,
          child: BottomNavigationBar(
            type: BottomNavigationBarType.fixed,
            currentIndex: currentNavIndex,
            onTap: (i) => setState(() => _sectionIndex = i),
            items: navItems,
          ),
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
    required this.onGoToQueue,
    required this.onSelectModule,
  });

  final AppModuleDescriptor module;

  /// Active section id, or null for a module with no sections.
  final String? sectionId;
  final PackingRepository repository;
  final StickerPrinter? printer;
  final PrinterService? printerService;
  final PrinterSettingsStore? settingsStore;
  final AuthRepository? authRepository;
  final bool enableCamera;
  final VoidCallback onGoToQueue;
  final void Function(String moduleId) onSelectModule;

  @override
  Widget build(BuildContext context) {
    if (module.id == 'packing') {
      return switch (sectionId) {
        'queue' => QueuePage(
          repository: repository,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
        ),
        'my-hold' => HistoryPage(
          repository: repository,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
          initialTab: 1,
        ),
        'done' => HistoryPage(
          repository: repository,
          printer: printer,
          enableCamera: enableCamera,
          embedded: true,
          initialTab: 0,
        ),
        'more' => MorePage(
          printerService: printerService,
          settingsStore: settingsStore,
          authRepository: authRepository,
        ),
        _ => HomePage(
          repository: repository,
          printer: printer,
          printerService: printerService,
          settingsStore: settingsStore,
          onGoToQueue: onGoToQueue,
          onSelectModule: onSelectModule,
          enableCamera: enableCamera,
        ),
      };
    }
    if (module.pageBuilder != null) {
      return Builder(builder: module.pageBuilder!);
    }
    return ModulePlaceholderPage(
      title: module.title,
      message: 'The ${module.title} screen lands with its feature slice.',
    );
  }
}
