import 'package:material_ui/material_ui.dart';

import '../core/api/module_access_api.dart';
import '../features/inbox/inbox_page.dart';
import 'app_flavor.dart';

/// One bottom-nav section inside a live module. The shell builds its
/// bottom nav from the active module's [AppModuleDescriptor.sections],
/// so a module's nav is declared here, never in the shell.
class ModuleSection {
  const ModuleSection({
    required this.id,
    required this.title,
    required this.icon,
  });

  final String id;
  final String title;
  final IconData icon;
}

/// One EcoMate module and the server-truth keys that gate it.
///
/// A module is enterable only when ALL of these hold:
/// 1. this app flavour registers it ([AppFlavor.moduleIds]),
/// 2. the tenant package includes [featureKey], and
/// 3. the user holds at least one of [permissionKeys] (effective
///    permissions from the backend — role defaults, HR preset, or the
///    Packing Assistant / POS Manager / Order Manager toggles).
///
/// Permission keys are the backend's snake_case catalogue keys; never
/// invent dotted variants here.
class AppModuleDescriptor {
  const AppModuleDescriptor({
    required this.id,
    required this.title,
    required this.icon,
    required this.route,
    required this.permissionKeys,
    required this.featureKey,
    this.sections = const <ModuleSection>[],
    this.pageBuilder,
    this.isImplemented = false,
  });

  /// `'packing'`, `'orders'`, `'pos'`, `'inbox'`.
  final String id;

  final String title;
  final IconData icon;

  /// `'packing'` → `'/packing'`.
  final String route;

  /// Any one of these effective permissions grants the module.
  final List<String> permissionKeys;

  /// Tenant package feature that must be active.
  final String featureKey;

  /// Bottom-nav sections of a live module (empty = one page).
  final List<ModuleSection> sections;

  /// Page for a module with no sections.
  final WidgetBuilder? pageBuilder;

  /// Whether the feature UI actually exists in this build. An
  /// unimplemented module (Orders/POS today) is NEVER enterable and
  /// never shown as a chip leading to a "Coming soon" dead end: the
  /// all-in-one app hides it, and its single-module flavour lands on
  /// an honest not-available screen. Flip this only when the real
  /// feature slice lands.
  final bool isImplemented;

  bool isAllowedFor(ModuleAccess access) {
    return isImplemented &&
        access.hasFeature(featureKey) &&
        access.hasAnyPermission(permissionKeys);
  }
}

/// Packing's bottom-nav sections: Home / Queue / My Hold / Done / More.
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

/// Every module in the codebase. A build registers only its flavour's
/// subset (see [modulesForFlavor]); the all-in-one EcoMate app
/// registers all of them.
Widget _inboxPage(BuildContext context) => const InboxPage();

const List<AppModuleDescriptor> allModules = <AppModuleDescriptor>[
  AppModuleDescriptor(
    id: 'packing',
    title: 'Packing',
    icon: Icons.inventory_2_outlined,
    route: '/packing',
    permissionKeys: <String>['manage_packing'],
    featureKey: 'admin_packing',
    sections: packingSections,
    isImplemented: true,
  ),
  AppModuleDescriptor(
    id: 'orders',
    title: 'Orders',
    icon: Icons.receipt_long_outlined,
    route: '/orders',
    permissionKeys: <String>[
      'view_orders',
      'edit_orders',
      'assign_orders',
      'change_status_orders',
      'book_courier_orders',
    ],
    featureKey: 'admin_orders',
  ),
  // Unified Inbox (Boss, 2026-12-27): standalone EcoMate Inbox app +
  // module in the all-in-one. Keys are Rust catalogue truth —
  // feature `admin_unified_inbox`
  // (rust/crates/ecomate-api/src/guard/feature_catalogue.rs),
  // permissions `view_inbox` et al. (permission_catalogue.rs).
  // Phase 1 is the UI shell on seed data; Phase 2 wires staging
  // `/api/inbox/*` + Socket.IO `/inbox`.
  AppModuleDescriptor(
    id: 'inbox',
    title: 'Inbox',
    icon: Icons.forum_outlined,
    route: '/inbox',
    permissionKeys: <String>[
      'view_inbox',
      'create_inbox',
      'edit_inbox',
      'assign_inbox',
    ],
    featureKey: 'admin_unified_inbox',
    pageBuilder: _inboxPage,
    isImplemented: true,
  ),
  AppModuleDescriptor(
    id: 'pos',
    title: 'POS',
    icon: Icons.point_of_sale_outlined,
    route: '/pos',
    permissionKeys: <String>['manage_pos_sessions', 'view_pos_analytics'],
    featureKey: 'pos_system',
  ),
];

/// Modules this flavour registers, before permission/package checks.
List<AppModuleDescriptor> modulesForFlavor(AppFlavor flavor) {
  return allModules
      .where((module) => flavor.moduleIds.contains(module.id))
      .toList(growable: false);
}

/// Modules the user may actually enter in this flavour: registered by
/// the flavour AND in the tenant package AND permitted. Empty means
/// the no-access screen — never module content.
List<AppModuleDescriptor> allowedModules({
  required AppFlavor flavor,
  required ModuleAccess access,
}) {
  return modulesForFlavor(flavor)
      .where((module) => module.isAllowedFor(access))
      .toList(growable: false);
}

/// Why one registered module is denied, for the no-access screen.
class ModuleDenial {
  const ModuleDenial({
    required this.module,
    required this.featureMissing,
    required this.permissionMissing,
    required this.notImplemented,
  });

  final AppModuleDescriptor module;
  final bool featureMissing;
  final bool permissionMissing;

  /// The module's feature UI does not exist in this build yet.
  final bool notImplemented;

  /// Diagnostic fragment naming the exact missing keys.
  String get diagnostic {
    final parts = <String>[
      module.id,
      if (notImplemented) 'not implemented in this app',
      if (featureMissing) 'feature ${module.featureKey} missing',
      if (permissionMissing)
        'permission ${module.permissionKeys.join('|')} missing',
    ];
    return parts.join(' · ');
  }
}

/// Denials for every module this flavour registers that [access]
/// does not allow. Empty when at least the allowed set is non-empty
/// is the caller's concern; this lists all denied modules so the
/// no-access screen can give the per-module reason (package vs
/// permission) instead of a generic message.
List<ModuleDenial> moduleDenials({
  required AppFlavor flavor,
  required ModuleAccess access,
}) {
  return modulesForFlavor(flavor)
      .where((module) => !module.isAllowedFor(access))
      .map(
        (module) => ModuleDenial(
          module: module,
          featureMissing: !access.hasFeature(module.featureKey),
          permissionMissing: !access.hasAnyPermission(module.permissionKeys),
          notImplemented: !module.isImplemented,
        ),
      )
      .toList(growable: false);
}
