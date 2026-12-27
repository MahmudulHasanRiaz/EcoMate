import 'package:ecomate_packing/app/app_flavor.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/core/api/module_access_api.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  ModuleAccess access({
    Set<String> permissions = const <String>{},
    Set<String> features = const <String>{},
  }) {
    return ModuleAccess(permissions: permissions, features: features);
  }

  List<String> ids(AppFlavor flavor, ModuleAccess value) {
    return allowedModules(
      flavor: flavor,
      access: value,
    ).map((module) => module.id).toList();
  }

  test('flavours register only their modules', () {
    expect(modulesForFlavor(AppFlavor.ecomate).map((m) => m.id), <String>[
      'packing',
      'orders',
      'inbox',
      'pos',
    ]);
    expect(modulesForFlavor(AppFlavor.inbox).map((m) => m.id), <String>[
      'inbox',
    ]);
    expect(modulesForFlavor(AppFlavor.packing).map((m) => m.id), <String>[
      'packing',
    ]);
    expect(modulesForFlavor(AppFlavor.orders).map((m) => m.id), <String>[
      'orders',
    ]);
    expect(modulesForFlavor(AppFlavor.pos).map((m) => m.id), <String>['pos']);
  });

  test('packing keeps its existing installed identity', () {
    expect(
      AppFlavor.packing.androidApplicationId,
      'com.ecomate.ecomate_packing',
    );
    expect(AppFlavor.packing.appleBundleId, 'com.ecomate.ecomatePacking');
  });

  test('permission without package feature is not enough', () {
    expect(
      ids(AppFlavor.packing, access(permissions: <String>{'manage_packing'})),
      isEmpty,
    );
  });

  test('package feature without permission is not enough', () {
    expect(
      ids(AppFlavor.packing, access(features: <String>{'admin_packing'})),
      isEmpty,
    );
  });

  test('packing toggle permission + package opens packing only', () {
    final value = access(
      permissions: <String>{'manage_packing'},
      features: <String>{'admin_packing', 'admin_orders', 'pos_system'},
    );
    expect(ids(AppFlavor.ecomate, value), <String>['packing']);
    expect(ids(AppFlavor.pos, value), isEmpty);
  });

  test('unimplemented Orders/POS never open (no Coming-soon dead end)', () {
    final value = access(
      permissions: <String>{
        'manage_packing',
        'book_courier_orders',
        'manage_pos_sessions',
      },
      features: <String>{'admin_packing', 'admin_orders', 'pos_system'},
    );
    // All-in-one hides them; single-module flavours open nothing and
    // land on the honest not-available screen via moduleDenials.
    expect(ids(AppFlavor.ecomate, value), <String>['packing']);
    expect(ids(AppFlavor.orders, value), isEmpty);
    expect(ids(AppFlavor.pos, value), isEmpty);
    final denials = moduleDenials(flavor: AppFlavor.pos, access: value);
    expect(denials.single.notImplemented, isTrue);
    expect(denials.single.featureMissing, isFalse);
    expect(denials.single.permissionMissing, isFalse);
  });

  test('no permissions (customer) opens nothing', () {
    final value = access(
      features: <String>{'admin_packing', 'admin_orders', 'pos_system'},
    );
    for (final flavor in AppFlavor.values) {
      expect(ids(flavor, value), isEmpty, reason: flavor.id);
    }
  });

  test('ModuleAccess parses backend shapes and ignores junk', () {
    final value = ModuleAccess.fromJson(
      me: <String, dynamic>{
        'permissions': <Object?>['manage_packing', 42, null],
      },
      entitlements: <String, dynamic>{
        'features': <Object?>['admin_packing'],
      },
    );
    expect(value.permissions, <String>{'manage_packing'});
    expect(value.features, <String>{'admin_packing'});
    expect(
      ModuleAccess.fromJson(
        me: const <String, dynamic>{},
        entitlements: const <String, dynamic>{'features': 'admin_packing'},
      ).features,
      isEmpty,
    );
  });
}
