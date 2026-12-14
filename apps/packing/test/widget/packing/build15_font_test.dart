/// Build 15: bundled Anek Bangla font for Bangla UI. Bengali
/// digits (০-৯) are correct in this family (verified against the
/// OFL variable font), so BN counts/times stay in-font; English
/// keeps the platform Latin font.
library;

import 'package:ecomate_packing/core/theme/app_theme.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('Bangla theme uses bundled Anek Bangla, English does not', () {
    final bn = AppTheme.lightFor(bangla: true);
    expect(bn.textTheme.bodyMedium?.fontFamily, AppTheme.banglaFontFamily);
    expect(bn.textTheme.titleMedium?.fontFamily, AppTheme.banglaFontFamily);

    final bnDark = AppTheme.darkFor(bangla: true);
    expect(bnDark.textTheme.bodyMedium?.fontFamily, AppTheme.banglaFontFamily);

    final en = AppTheme.lightFor();
    expect(en.textTheme.bodyMedium?.fontFamily, isNot(AppTheme.banglaFontFamily));
  });

  for (final size in const [Size(360, 640), Size(800, 560), Size(900, 560)]) {
    testWidgets('BN text with digits no overflow at $size', (tester) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.lightFor(bangla: true),
          home: Scaffold(
            body: ListView(
              padding: const EdgeInsets.all(16),
              children: const [
                Text('প্যাকিং কিউ (৭)', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
                Text('প্যাক হয়েছে ০ · হোল্ডে আছে ০ · কিউ ২'),
                Text('স্টিকার স্ক্যান করুন — ১টি আইটেম, ০১২৩৪৫৬৭৮৯'),
                Text('কোনো প্রিন্টার কানেক্ট নেই। স্টিকার প্রিন্ট করতে প্রিন্টার কানেক্ট করুন।'),
              ],
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      final text = tester.widget<Text>(find.text('প্যাকিং কিউ (৭)'));
      expect(text.style?.fontFamily, isNull); // inherits theme family
      final element = tester.element(find.text('প্যাকিং কিউ (৭)'));
      expect(
        Theme.of(element).textTheme.bodyMedium?.fontFamily,
        AppTheme.banglaFontFamily,
      );
    });
  }
}
