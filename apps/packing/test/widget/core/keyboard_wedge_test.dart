/// WedgeScanListener tests: the USB keyboard-wedge capture algorithm
/// ported from the admin web packing page — printable burst commits on
/// Enter, a >200ms gap resets the buffer, typing in a text field and
/// pushed dialogs/routes are never captured.
library;

import 'package:ecomate_packing/core/scanning/keyboard_wedge.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late List<String> scans;
  late int nowMs;

  Future<void> pumpListener(WidgetTester tester) async {
    scans = <String>[];
    nowMs = 1000;
    await tester.pumpWidget(
      MaterialApp(
        home: WedgeScanListener(
          onScan: scans.add,
          clockNow: () => nowMs,
          child: const Scaffold(body: SizedBox.expand()),
        ),
      ),
    );
  }

  LogicalKeyboardKey keyFor(String char) {
    const map = {
      '0': LogicalKeyboardKey.digit0,
      '1': LogicalKeyboardKey.digit1,
      '2': LogicalKeyboardKey.digit2,
      '3': LogicalKeyboardKey.digit3,
      '4': LogicalKeyboardKey.digit4,
      '5': LogicalKeyboardKey.digit5,
      '6': LogicalKeyboardKey.digit6,
      '7': LogicalKeyboardKey.digit7,
      '8': LogicalKeyboardKey.digit8,
      '9': LogicalKeyboardKey.digit9,
      '-': LogicalKeyboardKey.minus,
      'o': LogicalKeyboardKey.keyO,
      'r': LogicalKeyboardKey.keyR,
      'd': LogicalKeyboardKey.keyD,
    };
    final key = map[char.toLowerCase()];
    if (key == null) {
      fail('Test helper does not map key for "$char"');
    }
    return key;
  }

  /// Burst-typing helper: down+up pairs within the same fake "instant"
  /// (the clock is test-controlled, so no real timing is involved).
  Future<void> type(WidgetTester tester, String text) async {
    for (final char in text.split('')) {
      nowMs += 5; // fast burst — well under the 200ms gap
      await tester.sendKeyDownEvent(keyFor(char));
      await tester.sendKeyUpEvent(keyFor(char));
    }
    await tester.pump();
  }

  testWidgets('fast burst + Enter commits one scan', (tester) async {
    await pumpListener(tester);

    await type(tester, 'ORD2612010001');
    nowMs += 5;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();

    // The simulator reports lowercase key labels (no shift state); the
    // commit passes codes through as received.
    expect(scans, ['ord2612010001']);
  });

  testWidgets('a >200ms gap resets the buffer — slow typing never scans', (
    tester,
  ) async {
    await pumpListener(tester);

    await type(tester, 'ORD');
    nowMs += 500; // human pause — beyond the gap
    await type(tester, '2612010001');
    nowMs += 5;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();

    // Only the post-gap characters were in the buffer.
    expect(scans, ['2612010001']);
  });

  testWidgets('keystrokes focused in a text field are never captured', (
    tester,
  ) async {
    scans = <String>[];
    nowMs = 1000;
    final field = TextEditingController();
    await tester.pumpWidget(
      MaterialApp(
        home: WedgeScanListener(
          onScan: scans.add,
          clockNow: () => nowMs,
          child: Scaffold(
            body: TextField(controller: field),
          ),
        ),
      ),
    );
    // Focus the field explicitly — autofocus timing in the simulator is
    // not the behaviour under test; the EditableText guard is.
    await tester.tap(find.byType(TextField));
    await tester.pump();

    await type(tester, 'ORD2612010001');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();

    expect(scans, isEmpty);
  });

  testWidgets('a pushed dialog route blocks capture until it closes', (
    tester,
  ) async {
    await pumpListener(tester);

    // Push a dialog on top of the listener's page.
    final context = tester.state(find.byType(Scaffold)).context;
    showDialog<void>(
      context: context,
      builder: (dialogContext) => const AlertDialog(title: Text('Hold')),
    );
    await tester.pumpAndSettle();

    await type(tester, 'ORD2612010001');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(scans, isEmpty);

    // Close the dialog — the same burst now commits.
    Navigator.of(context).pop();
    await tester.pumpAndSettle();
    await type(tester, 'ORD2612010001');
    nowMs += 5;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(scans, ['ord2612010001']);
  });

  testWidgets('disabled listener captures nothing', (tester) async {
    nowMs = 1000;
    scans = <String>[];
    await tester.pumpWidget(
      MaterialApp(
        home: WedgeScanListener(
          onScan: scans.add,
          enabled: false,
          clockNow: () => nowMs,
          child: const Scaffold(body: SizedBox.expand()),
        ),
      ),
    );

    await type(tester, 'ORD2612010001');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(scans, isEmpty);
  });

  testWidgets('human-paced typing + Enter never scans', (tester) async {
    await pumpListener(tester);
    for (final char in 'ORD2612010001'.split('')) {
      nowMs += 120; // fast human, still >60ms average
      await tester.sendKeyDownEvent(keyFor(char));
      await tester.sendKeyUpEvent(keyFor(char));
    }
    nowMs += 120;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(scans, isEmpty);
  });

  testWidgets('stray short burst + Enter never scans', (tester) async {
    await pumpListener(tester);
    await type(tester, 'OR');
    nowMs += 5;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(scans, isEmpty);
  });
}
