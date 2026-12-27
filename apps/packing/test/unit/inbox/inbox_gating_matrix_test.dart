import 'package:ecomate_packing/app/app_flavor.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/core/api/module_access_api.dart';
import 'package:flutter_test/flutter_test.dart';

/// Phase 5 gating matrix proof (Boss 2026-12-27): flavour x package
/// feature `admin_unified_inbox` x permissions. Keys are Rust
/// catalogue truth (feature_catalogue.rs / permission_catalogue.rs).
/// Honest states only: denied = module absent (all-in-one) / denial
/// diagnostic (standalone no-access screen), never a locked teaser.
void main() {
  ModuleAccess access({
    Set<String> permissions = const <String>{},
    Set<String> features = const <String>{},
  }) => ModuleAccess(permissions: permissions, features: features);

  List<String> ids(AppFlavor flavor, ModuleAccess value) =>
      allowedModules(flavor: flavor, access: value).map((m) => m.id).toList();

  const feature = <String>{'admin_unified_inbox'};
  const granting = <String>[
    'view_inbox',
    'create_inbox',
    'edit_inbox',
    'assign_inbox',
  ];

  group('flavour axis', () {
    final granted = access(permissions: {'view_inbox'}, features: feature);
    test('standalone inbox + all-in-one register inbox', () {
      expect(ids(AppFlavor.inbox, granted), <String>['inbox']);
      expect(ids(AppFlavor.ecomate, granted), contains('inbox'));
    });
    test('packing/orders/pos flavours never register inbox', () {
      for (final flavor in [AppFlavor.packing, AppFlavor.orders, AppFlavor.pos]) {
        expect(ids(flavor, granted), isNot(contains('inbox')), reason: '$flavor');
        expect(
          modulesForFlavor(flavor).map((m) => m.id),
          isNot(contains('inbox')),
          reason: '$flavor registry',
        );
      }
    });
  });

  group('package feature axis', () {
    test('no feature: closed even with every permission', () {
      final value = access(permissions: granting.toSet());
      expect(ids(AppFlavor.inbox, value), isEmpty);
      expect(ids(AppFlavor.ecomate, value), isNot(contains('inbox')));
    });
    test('channel feature alone does not open the module', () {
      final value = access(
        permissions: {'view_inbox'},
        features: {'inbox_whatsapp'},
      );
      expect(ids(AppFlavor.inbox, value), isEmpty);
    });
    test('wildcard feature (owner package) opens with permission', () {
      final value = access(permissions: {'view_inbox'}, features: {'*'});
      expect(ids(AppFlavor.inbox, value), <String>['inbox']);
    });
  });

  group('permission axis', () {
    for (final permission in granting) {
      test('$permission alone + feature opens inbox', () {
        final value = access(permissions: {permission}, features: feature);
        expect(ids(AppFlavor.inbox, value), <String>['inbox']);
      });
    }
    test('no permission: closed even with feature', () {
      expect(ids(AppFlavor.inbox, access(features: feature)), isEmpty);
    });
    test('delete/manage_channels alone do NOT open the module', () {
      for (final permission in ['delete_inbox', 'manage_channels_inbox']) {
        final value = access(permissions: {permission}, features: feature);
        expect(ids(AppFlavor.inbox, value), isEmpty, reason: permission);
      }
    });
    test('unrelated permission does not open inbox', () {
      final value = access(permissions: {'manage_packing'}, features: feature);
      expect(ids(AppFlavor.inbox, value), isEmpty);
    });
  });

  group('denial honesty', () {
    test('standalone denial names missing feature and permission', () {
      final denials = moduleDenials(flavor: AppFlavor.inbox, access: access());
      expect(denials, hasLength(1));
      expect(denials.single.featureMissing, isTrue);
      expect(denials.single.permissionMissing, isTrue);
      expect(denials.single.diagnostic, contains('admin_unified_inbox'));
      expect(denials.single.diagnostic, contains('view_inbox'));
    });
    test('feature-only denial: permission missing only', () {
      final denials = moduleDenials(
        flavor: AppFlavor.inbox,
        access: access(features: feature),
      );
      expect(denials.single.featureMissing, isFalse);
      expect(denials.single.permissionMissing, isTrue);
    });
    test('granted: no inbox denial in either flavour', () {
      final granted = access(permissions: {'assign_inbox'}, features: feature);
      for (final flavor in [AppFlavor.inbox, AppFlavor.ecomate]) {
        expect(
          moduleDenials(flavor: flavor, access: granted)
              .where((d) => d.module.id == 'inbox'),
          isEmpty,
          reason: '$flavor',
        );
      }
    });
    test('unimplemented orders/pos stay hidden in all-in-one', () {
      final everything = access(
        permissions: {
          'view_orders', 'edit_orders', 'manage_pos_sessions',
          'view_pos_analytics', 'view_inbox',
        },
        features: {'*'},
      );
      expect(ids(AppFlavor.ecomate, everything), isNot(contains('orders')));
      expect(ids(AppFlavor.ecomate, everything), isNot(contains('pos')));
    });
  });
}
