import 'package:ecomate_packing/app/app_flavor.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/core/api/module_access_api.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_seed.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final seed = InboxSeedData.conversations();

  test('seed covers all five channels', () {
    expect(
      seed.map((c) => c.channel).toSet(),
      containsAll(InboxChannel.values),
    );
  });

  test('folder filters match chip counts', () {
    for (final folder in InboxFolder.values) {
      final rows = InboxFilter.apply(seed, folder: folder);
      expect(rows.length, InboxFilter.count(seed, folder: folder));
      for (final row in rows) {
        expect(InboxFilter.inFolder(row, folder), isTrue);
      }
    }
    expect(
      InboxFilter.apply(
        seed,
        folder: InboxFolder.unassigned,
      ).every((c) => c.assigneeName == null),
      isTrue,
    );
    expect(
      InboxFilter.apply(
        seed,
        folder: InboxFolder.waiting,
      ).every((c) => c.waitingMinutes >= 30),
      isTrue,
    );
    expect(
      InboxFilter.apply(seed, folder: InboxFolder.mine).every((c) => c.isMine),
      isTrue,
    );
  });

  test('channel + search filter compose', () {
    final rows = InboxFilter.apply(
      seed,
      folder: InboxFolder.all,
      channel: InboxChannel.whatsapp,
      query: 'tanvir',
    );
    expect(rows.map((c) => c.id), <String>['c3']);
  });

  test('resolved conversations leave every folder', () {
    final resolved = seed.first.copyWith(resolved: true);
    for (final folder in InboxFolder.values) {
      expect(InboxFilter.inFolder(resolved, folder), isFalse);
    }
  });

  test('inbox module gates on real Rust catalogue keys', () {
    ModuleAccess access({
      Set<String> permissions = const <String>{},
      Set<String> features = const <String>{},
    }) => ModuleAccess(permissions: permissions, features: features);

    List<String> ids(AppFlavor flavor, ModuleAccess value) =>
        allowedModules(flavor: flavor, access: value).map((m) => m.id).toList();

    // Permission alone / feature alone: closed.
    expect(
      ids(AppFlavor.inbox, access(permissions: <String>{'view_inbox'})),
      isEmpty,
    );
    expect(
      ids(AppFlavor.inbox, access(features: <String>{'admin_unified_inbox'})),
      isEmpty,
    );
    // Both: standalone opens inbox, all-in-one includes it.
    final granted = access(
      permissions: <String>{'view_inbox'},
      features: <String>{'admin_unified_inbox'},
    );
    expect(ids(AppFlavor.inbox, granted), <String>['inbox']);
    expect(ids(AppFlavor.ecomate, granted), <String>['inbox']);
    // Packing flavour never registers inbox.
    expect(ids(AppFlavor.packing, granted), isEmpty);
    expect(AppFlavor.inbox.androidApplicationId, 'com.ecomate.ecomate_inbox');
    expect(AppFlavor.inbox.displayName, 'EcoMate Inbox');
  });
}
