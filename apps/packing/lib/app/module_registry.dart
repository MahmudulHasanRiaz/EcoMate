import 'package:material_ui/material_ui.dart';

/// One bottom-nav module (ARCHITECTURE.md §5.1).
///
/// A future module plugs in by adding one feature folder + one
/// descriptor line here — no shell changes, no changes to existing
/// features.
class AppModuleDescriptor {
  const AppModuleDescriptor({
    required this.id,
    required this.title,
    required this.icon,
    required this.route,
    required this.roles,
    this.enabled = _alwaysEnabled,
  });

  static bool _alwaysEnabled() => true;

  /// `'packing'`, later `'orders'`, …
  final String id;

  /// Bottom-nav label.
  final String title;

  final IconData icon;

  /// `'packing'` → `'/packing'`.
  final String route;

  /// Org roles allowed to see this module.
  final List<String> roles;

  /// Feature-flag hook.
  final bool Function() enabled;
}

/// v1 registers exactly one module: packing.
const List<AppModuleDescriptor> allModules = <AppModuleDescriptor>[
  AppModuleDescriptor(
    id: 'packing',
    title: 'Packing',
    icon: Icons.inventory_2_outlined,
    route: '/packing',
    roles: <String>['packing_assistant', 'admin', 'superadmin', 'owner'],
  ),
];

/// Modules visible for [roles]: enabled ones whose role list intersects
/// the user's roles. An empty role list (roles unknown) shows all
/// enabled modules — the shell is UX only, the backend enforces roles.
List<AppModuleDescriptor> modulesForRoles(List<String> roles) {
  return allModules
      .where(
        (m) => m.enabled() && (roles.isEmpty || m.roles.any(roles.contains)),
      )
      .toList(growable: false);
}
