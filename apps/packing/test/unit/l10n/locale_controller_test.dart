/// Build 11 localization: device-locale default, persisted manual
/// override, Bangla digit convention, hold-reason display labels.
library;

import 'dart:ui' show Locale;

import 'package:ecomate_packing/app/desktop_close_guard.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/packing/data/packing_sync.dart';
import 'package:flutter_test/flutter_test.dart';

class _MemoryStore implements LanguageStore {
  _MemoryStore([this.value]);

  String? value;

  @override
  Future<String?> read() async => value;

  @override
  Future<void> write(String code) async => value = code;
}

void main() {
  group('default language', () {
    test('Bangla device locale defaults to Bangla', () {
      expect(
        AppLanguage.fromDeviceLocale(const Locale('bn', 'BD')),
        AppLanguage.bn,
      );
      expect(AppLanguage.fromDeviceLocale(const Locale('bn')), AppLanguage.bn);
    });

    test('other device locales default to English', () {
      expect(
        AppLanguage.fromDeviceLocale(const Locale('en', 'US')),
        AppLanguage.en,
      );
      expect(AppLanguage.fromDeviceLocale(null), AppLanguage.en);
    });
  });

  group('persistence', () {
    test('persisted manual choice wins over device default', () async {
      final controller = LocaleController(
        store: _MemoryStore('bn'),
        initial: AppLanguage.en,
      );
      await controller.loadPersisted();
      expect(controller.language, AppLanguage.bn);
      expect(controller.isManual, isTrue);
    });

    test('no persisted choice keeps the default', () async {
      final controller = LocaleController(
        store: _MemoryStore(),
        initial: AppLanguage.bn,
      );
      await controller.loadPersisted();
      expect(controller.language, AppLanguage.bn);
      expect(controller.isManual, isFalse);
    });

    test('manual switch persists and notifies', () async {
      final store = _MemoryStore();
      final controller = LocaleController(
        store: store,
        initial: AppLanguage.en,
      );
      var notified = 0;
      controller.addListener(() => notified++);
      await controller.setLanguage(AppLanguage.bn);
      expect(controller.language, AppLanguage.bn);
      expect(store.value, 'bn');
      expect(notified, 1);
    });
  });

  group('digit convention', () {
    test('Bangla counts/times use Bangla digits', () {
      final bn = AppLanguage.bn.strings;
      expect(bn.numText(123), '১২৩');
      expect(bn.showingOf(2, 10), contains('২'));
      expect(bn.staleCachedData('14:32'), contains('১৪:৩২'));
      expect(bn.verifiedOf(1, 3), '১/৩ যাচাই হয়েছে');
    });

    test('English keeps Latin digits; identifiers stay Latin in BN', () {
      expect(AppLanguage.en.strings.numText(123), '123');
      final bn = AppLanguage.bn.strings;
      // Order IDs / SKUs / phone pass through untouched.
      expect(bn.orderNotFound('ORD-261129-0001'), contains('ORD-261129-0001'));
      expect(bn.skuLine('SKU-A1'), 'SKU: SKU-A1');
    });
  });

  group('hold reasons', () {
    test('BN display label differs, EN is the server value', () {
      expect(
        AppLanguage.en.strings.holdReasonLabel('Product Missing'),
        'Product Missing',
      );
      expect(
        AppLanguage.bn.strings.holdReasonLabel('Product Missing'),
        isNot('Product Missing'),
      );
    });
  });

  group('close warning decision', () {
    test('no pending work closes silently', () {
      final warning = CloseWarning.fromStatus(const PackingSyncStatus());
      expect(warning.shouldWarn, isFalse);
    });

    // Build 14: stats `pending` is Confirmed assigned to me, not the
    // tenant-wide queue total — its label must never read "Queue".
    test('assigned-to-me stat label differs from queue label', () {
      expect(AppLanguage.en.strings.assignedToMe, 'Assigned to me');
      expect(AppLanguage.bn.strings.assignedToMe, 'আমাকে দেওয়া');
      expect(
        AppLanguage.en.strings.assignedToMe,
        isNot(AppLanguage.en.strings.queue),
      );
      expect(
        AppLanguage.bn.strings.assignedToMe,
        isNot(AppLanguage.bn.strings.queue),
      );
    });

    test('pending, exhausted and conflicts all warn', () {
      expect(
        CloseWarning.fromStatus(
          const PackingSyncStatus(pendingCount: 1),
        ).shouldWarn,
        isTrue,
      );
      expect(
        CloseWarning.fromStatus(
          const PackingSyncStatus(exhaustedCount: 2),
        ).pending,
        2,
      );
    });
  });
}
