import 'package:material_ui/material_ui.dart';

/// Module lifecycle: `live` modules ship a working feature and appear
/// in the bottom nav; `upcoming` modules are announced on Home (tile +
/// "Upcoming" chip) but are NOT nav items and cannot be opened until
/// their feature lands.
enum ModuleStatus { live, upcoming }

/// One bottom-nav section inside a live module. The shell builds its
/// bottom nav from the active module's [AppModuleDescriptor.sections],
/// so a module's nav is declared here, never in the shell.
class ModuleSection {
  const ModuleSection({
    required this.id,
    required this.title,
    required this.icon,
  });

  /// `'home'`, `'queue'`, `'my-hold'`, `'done'`, `'more'`.
  final String id;

  /// Bottom-nav label.
  final String title;

  final IconData icon;
}

/// One bottom-nav module (ARCHITECTURE.md §5.1).
///
/// A future module plugs in by adding one feature folder + one
/// descriptor line here — no shell changes, no changes to existing
/// features. A live module declares its sections (the shell's nav) and
/// optionally a [pageBuilder] for a module with no sections; an
/// upcoming module declares only its identity (Home shows it as
/// "Upcoming" and the shell never routes to it).
class AppModuleDescriptor {
  const AppModuleDescriptor({
    required this.id,
    required this.title,
    required this.icon,
    required this.route,
    required this.roles,
    this.enabled = _alwaysEnabled,
    this.status = ModuleStatus.live,
    this.sections = const <ModuleSection>[],
    this.pageBuilder,
  });

  static bool _alwaysEnabled() => true;

  /// `'packing'`, later `'orders'`, `'pos'`.
  final String id;

  /// Bottom-nav label / Home tile label.
  final String title;

  final IconData icon;

  /// `'packing'` → `'/packing'`.
  final String route;

  /// Org roles allowed to see this module.
  final List<String> roles;

  /// Feature-flag hook.
  final bool Function() enabled;

  final ModuleStatus status;

  /// Bottom-nav sections of a live module (empty = one page).
  final List<ModuleSection> sections;

  /// Page for a live module with no sections. Null → placeholder.
  final WidgetBuilder? pageBuilder;
}

/// Packing's bottom-nav sections (v2): Home / Queue / My Hold / Done /
/// More. The packing module owns these pages; the shell only renders
/// them (see `AppShell`).
const List<ModuleSection> packingSections = <ModuleSection>[
  ModuleSection(id: 'home', title: 'Home', icon: Icons.home_outlined),
  ModuleSection(id: 'queue', title: 'Queue', icon: Icons.inventory_2_outlined),
  ModuleSection(
    id: 'my-hold',
    title: 'My Hold',
    icon: Icons.pause_circle_outlined,
  ),
  ModuleSection(id: 'done', title: 'Done', icon: Icons.check_circle_outlined),
  ModuleSection(id: 'more', title: 'More', icon: Icons.more_horiz),
];

/// All modules: packing is live; Orders and POS are announced as
/// upcoming (Boss, 2026-12-01 — they WILL come into this app later, so
/// the structure reserves their slots now instead of being re-cut then).
const List<AppModuleDescriptor> allModules = <AppModuleDescriptor>[
  AppModuleDescriptor(
    id: 'packing',
    title: 'Packing',
    icon: Icons.inventory_2_outlined,
    route: '/packing',
    roles: <String>['packing_assistant', 'admin', 'superadmin', 'owner'],
    sections: packingSections,
  ),
  AppModuleDescriptor(
    id: 'orders',
    title: 'Orders',
    icon: Icons.receipt_long_outlined,
    route: '/orders',
    roles: <String>['admin', 'superadmin', 'owner'],
    status: ModuleStatus.upcoming,
  ),
  AppModuleDescriptor(
    id: 'pos',
    title: 'POS',
    icon: Icons.point_of_sale_outlined,
    route: '/pos',
    roles: <String>['admin', 'superadmin', 'owner'],
    status: ModuleStatus.upcoming,
  ),
];

/// Live modules visible for [roles]: enabled ones whose role list
/// intersects the user's roles. An empty role list (roles unknown)
/// shows all enabled live modules — the shell is UX only, the backend
/// enforces roles.
List<AppModuleDescriptor> modulesForRoles(List<String> roles) {
  return allModules
      .where(
        (m) =>
            m.enabled() &&
            m.status == ModuleStatus.live &&
            (roles.isEmpty || m.roles.any(roles.contains)),
      )
      .toList(growable: false);
}

/// Upcoming modules visible for [roles] (Home tiles only — never nav).
List<AppModuleDescriptor> upcomingModulesForRoles(List<String> roles) {
  return allModules
      .where(
        (m) =>
            m.enabled() &&
            m.status == ModuleStatus.upcoming &&
            (roles.isEmpty || m.roles.any(roles.contains)),
      )
      .toList(growable: false);
}
