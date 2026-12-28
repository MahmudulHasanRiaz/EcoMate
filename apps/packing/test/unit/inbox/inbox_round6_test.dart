import 'package:ecomate_packing/core/l10n/strings_bn.dart';
import 'package:ecomate_packing/core/l10n/strings_en.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('round6 simplify: platform filter first chip is just All', () {
    expect(const EnStrings().inboxAllPlatforms, 'All');
    expect(const BnStrings().inboxAllPlatforms, 'সব');
  });

  test('round6 stuck send copy offers retry, never fake success', () {
    expect(const EnStrings().inboxSendStuck, contains('retry'));
    expect(const BnStrings().inboxSendStuck, isNotEmpty);
  });
}
