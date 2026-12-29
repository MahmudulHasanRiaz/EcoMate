import 'package:ecomate_packing/core/api/access_failure.dart';
import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/l10n/strings_bn.dart';
import 'package:ecomate_packing/core/l10n/strings_en.dart';
import 'package:ecomate_packing/features/inbox/inbox_access.dart';
import 'package:flutter_test/flutter_test.dart';

/// EcoChat lane C known gaps: 502 labelling + view-only composer.
void main() {
  group('502 is server-unavailable, never No access', () {
    test('server/network/timeout titles, EN and BN unmixed', () {
      const en = EnStrings();
      const bn = BnStrings();
      for (final error in <Object>[
        const ServerException('boom', 502),
        const ServerException('boom', 503),
        const OfflineException(),
        const OfflineException('t', null, null, true),
      ]) {
        final failure = AccessFailure.fromError(error);
        expect(failure.isServerUnavailable, isTrue, reason: '$error');
        expect(failure.localizedTitle(en), 'Server unavailable');
        expect(failure.localizedTitle(en), isNot(en.noAccess));
        expect(failure.localizedTitle(bn), 'সার্ভার পাওয়া যাচ্ছে না');
        expect(failure.localizedTitle(bn), isNot(bn.noAccess));
      }
      final server = AccessFailure.fromError(
        const ServerException('boom', 502),
      );
      expect(server.localizedMessage(en), contains('502'));
    });

    test('real denials still say No access', () {
      const en = EnStrings();
      for (final reason in <AccessFailureReason>[
        AccessFailureReason.forbidden,
        AccessFailureReason.noPermission,
        AccessFailureReason.noModuleFeature,
        AccessFailureReason.noOrganization,
      ]) {
        final failure = AccessFailure(reason: reason);
        expect(failure.isServerUnavailable, isFalse, reason: '$reason');
        expect(failure.localizedTitle(en), en.noAccess);
      }
    });
  });

  group('view-only permission hides composer', () {
    test('only create/edit may send', () {
      expect(inboxCanSend({'create_inbox'}), isTrue);
      expect(inboxCanSend({'edit_inbox'}), isTrue);
      expect(inboxCanSend({'view_inbox', 'create_inbox'}), isTrue);
      expect(inboxCanSend({'view_inbox'}), isFalse);
      expect(inboxCanSend({'assign_inbox'}), isFalse);
      expect(inboxCanSend({'view_inbox', 'assign_inbox'}), isFalse);
      expect(inboxCanSend(<String>{}), isFalse);
    });

    test('null permissions = seed/test mode, composer enabled', () {
      expect(inboxCanSend(null), isTrue);
    });

    test('view-only strings exist in both languages, unmixed', () {
      expect(const EnStrings().inboxViewOnly, contains('view'));
      expect(const BnStrings().inboxViewOnly, contains('দেখতে'));
      expect(const EnStrings().inboxOpenFailed, isNotEmpty);
      expect(const BnStrings().inboxVideoFailed, isNotEmpty);
    });
  });
}
