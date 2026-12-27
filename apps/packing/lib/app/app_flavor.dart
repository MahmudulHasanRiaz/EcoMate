/// The five EcoMate apps built from this one Flutter codebase.
///
/// The flavour is chosen by the entry point (`main_ecomate.dart`,
/// `main_packing.dart`, `main_orders.dart`, `main_pos.dart`,
/// `main_inbox.dart`) and, on
/// Android/iOS/macOS, by the matching native flavour/scheme. It decides
/// which modules may be registered at all; permission + package checks
/// then decide which of those the signed-in user may enter.
enum AppFlavor {
  ecomate(
    id: 'ecomate',
    displayName: 'EcoMate',
    artifactName: 'EcoMate',
    androidApplicationId: 'com.ecomate.app',
    appleBundleId: 'com.ecomate.app',
    moduleIds: <String>['packing', 'orders', 'pos', 'inbox'],
  ),
  packing(
    id: 'packing',
    displayName: 'EcoMate Packing',
    artifactName: 'EcoMate-Packing',
    // Existing installed identity — do not change.
    androidApplicationId: 'com.ecomate.ecomate_packing',
    appleBundleId: 'com.ecomate.ecomatePacking',
    moduleIds: <String>['packing'],
  ),
  orders(
    id: 'orders',
    displayName: 'EcoMate Order Management',
    artifactName: 'EcoMate-Order-Management',
    androidApplicationId: 'com.ecomate.ecomate_orders',
    appleBundleId: 'com.ecomate.ecomateOrders',
    moduleIds: <String>['orders'],
  ),
  inbox(
    id: 'inbox',
    displayName: 'EcoMate Inbox',
    artifactName: 'EcoMate-Inbox',
    androidApplicationId: 'com.ecomate.ecomate_inbox',
    appleBundleId: 'com.ecomate.ecomateInbox',
    moduleIds: <String>['inbox'],
  ),
  pos(
    id: 'pos',
    displayName: 'EcoMate POS',
    artifactName: 'EcoMate-POS',
    androidApplicationId: 'com.ecomate.ecomate_pos',
    appleBundleId: 'com.ecomate.ecomatePos',
    moduleIds: <String>['pos'],
  );

  const AppFlavor({
    required this.id,
    required this.displayName,
    required this.artifactName,
    required this.androidApplicationId,
    required this.appleBundleId,
    required this.moduleIds,
  });

  /// Flavour name used by `--flavor`, schemes and CI (`ecomate`,
  /// `packing`, `orders`, `pos`, `inbox`).
  final String id;

  /// User-visible app name.
  final String displayName;

  /// Predictable download artifact stem, e.g. `EcoMate-Packing.apk`.
  final String artifactName;

  final String androidApplicationId;
  final String appleBundleId;

  /// Modules this build may register. Single-module apps contain only
  /// their own module; other modules have no routes/navigation here.
  final List<String> moduleIds;

  bool get isAllInOne => this == AppFlavor.ecomate;

  static AppFlavor fromId(String id) {
    return AppFlavor.values.firstWhere(
      (flavor) => flavor.id == id,
      orElse: () => AppFlavor.packing,
    );
  }
}
