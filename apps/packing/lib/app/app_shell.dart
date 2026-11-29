import 'package:get_it/get_it.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api/packing_api.dart';
import '../core/printing/sticker_printer.dart';
import '../core/theme/design_tokens.dart';
import '../features/packing/data/packing_repository.dart';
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

/// Role/module-aware shell: the bottom nav is built from the registry
/// filtered by the user's org roles. Tab bar height comes from tokens
/// (43px) and safe-area insets are respected.
class AppShell extends StatefulWidget {
  const AppShell({super.key, required this.modules, this.initialIndex = 0});

  /// Already role-filtered modules (see [modulesForRoles]).
  final List<AppModuleDescriptor> modules;

  final int initialIndex;

  @override
  State<AppShell> createState() => _AppShellState();
}

class _AppShellState extends State<AppShell> {
  late int _index;

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex.clamp(0, widget.modules.length - 1);
  }

  @override
  Widget build(BuildContext context) {
    final modules = widget.modules;
    if (modules.isEmpty) {
      return const ModulePlaceholderPage(
        title: 'EcoMate Packing',
        message: 'No modules are available for your role.',
      );
    }
    final module = modules[_index];
    return Scaffold(
      body: _ModuleBody(module: module),
      bottomNavigationBar: SafeArea(
        top: false,
        child: SizedBox(
          height: DesignTokens.tabBarHeight,
          child: BottomNavigationBar(
            currentIndex: _index,
            onTap: (i) => setState(() => _index = i),
            items: modules
                .map(
                  (m) => BottomNavigationBarItem(icon: Icon(m.icon), label: m.title),
                )
                .toList(growable: false),
          ),
        ),
      ),
    );
  }
}

class _ModuleBody extends StatelessWidget {
  const _ModuleBody({required this.module});

  final AppModuleDescriptor module;

  @override
  Widget build(BuildContext context) {
    // v1: only the packing module exists — its queue page is the
    // module body. Future modules add one branch here (or a
    // `builder` on the descriptor) and keep the placeholder for
    // screens that have not landed yet.
    if (module.id == 'packing') {
      return QueuePage(
        repository: PackingRepository(GetIt.instance<PackingApi>()),
        printer: GetIt.instance<StickerPrinter>(),
      );
    }
    return ModulePlaceholderPage(
      title: module.title,
      message: 'The ${module.title} screen lands with its feature slice.',
    );
  }
}
