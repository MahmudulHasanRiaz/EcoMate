import 'package:ecomate_packing/core/l10n/strings_bn.dart';
import 'package:ecomate_packing/core/l10n/strings_en.dart';
import 'package:ecomate_packing/features/inbox/inbox_permissions.dart';
import 'package:ecomate_packing/features/inbox/inbox_searchable_dropdown.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('round7 mic gate: native authority, never false denied', () {
    test('granted (incl. manual Settings grant) records straight', () {
      expect(micDecision(InboxPermissionState.granted), MicDecision.record);
      expect(micDecision(InboxPermissionState.limited), MicDecision.record);
      // The recorder plugin may never veto a native grant — that
      // veto was the false "denied" toast root.
      expect(micRecorderMayVeto(InboxPermissionState.granted), isFalse);
      expect(micRecorderMayVeto(InboxPermissionState.limited), isFalse);
    });

    test('fresh install / denied goes to system dialog directly', () {
      expect(
        micDecision(InboxPermissionState.denied),
        MicDecision.requestSystemDialog,
      );
      expect(micRecorderMayVeto(InboxPermissionState.denied), isFalse);
    });

    test('permanent denial goes to settings, unknown to fallback', () {
      expect(
        micDecision(InboxPermissionState.permanentlyDenied),
        MicDecision.openSettings,
      );
      expect(
        micDecision(InboxPermissionState.unknown),
        MicDecision.recorderFallback,
      );
      // Only a channel failure lets the recorder decide; a
      // channel exception is unknown, never coerced to denied.
      expect(micRecorderMayVeto(InboxPermissionState.unknown), isTrue);
      expect(
        permissionAction(InboxPermissionState.unknown),
        InboxPermissionAction.request,
      );
    });

    test('voice failure copy never claims permission denied', () {
      expect(const EnStrings().inboxVoiceFailed, contains('failed'));
      expect(
        const EnStrings().inboxVoiceFailed.toLowerCase(),
        isNot(contains('permission')),
      );
      expect(const BnStrings().inboxVoiceFailed, isNotEmpty);
      expect(const EnStrings().inboxSearchOptions, 'Search…');
      expect(const BnStrings().inboxSearchOptions, 'খুঁজুন…');
    });
  });

  group('round7 searchable dropdown filtering', () {
    const options = <InboxDropdownOption>[
      InboxDropdownOption(value: 'all', label: 'All channels'),
      InboxDropdownOption(
        value: 'channel:messenger',
        label: 'Messenger',
        searchText: 'Messenger',
      ),
      InboxDropdownOption(
        value: 'account:entity:1',
        label: 'Panjabi Club',
        subtitle: 'Messenger',
        searchText: 'Panjabi Club MESSENGER',
      ),
      InboxDropdownOption(
        value: 'account:entity:2',
        label: 'ZAMMAM',
        subtitle: 'Instagram',
        searchText: 'ZAMMAM INSTAGRAM',
      ),
      InboxDropdownOption(
        value: 'staff-1',
        label: 'Ariful Islam',
        subtitle: 'ariful@example.com',
        searchText: 'Ariful Islam ariful@example.com',
      ),
    ];

    test('empty query shows all; typing filters label/subtitle', () {
      expect(filterDropdownOptions(options, ''), hasLength(5));
      expect(
        filterDropdownOptions(options, 'panjabi').map((o) => o.value),
        <String>['account:entity:1'],
      );
      expect(
        filterDropdownOptions(options, 'instagram').map((o) => o.value),
        <String>['account:entity:2'],
      );
      expect(
        filterDropdownOptions(options, 'ariful@').map((o) => o.value),
        <String>['staff-1'],
      );
    });

    test('multi-token query narrows across fields', () {
      expect(
        filterDropdownOptions(options, 'messenger panjabi').map((o) => o.value),
        <String>['account:entity:1'],
      );
      expect(filterDropdownOptions(options, 'messenger zammam'), isEmpty);
    });
  });
}
