import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

Widget _app({required Size size}) {
  return MaterialApp(
    home: MediaQuery(
      data: MediaQueryData(size: size),
      child: const InboxPage(loadingDuration: Duration.zero),
    ),
  );
}

void main() {
  round4BackTest();
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  testWidgets('mobile list shows folders, channels and rows', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    expect(find.text('EcoChat'), findsWidgets);
    expect(find.textContaining('All'), findsWidgets);
    // Folder chips scroll horizontally; later folders build on scroll.
    expect(find.textContaining('Unread'), findsWidgets);
    expect(find.text('Ariful Islam'), findsOneWidget);
    expect(find.text('Tanvir Hasan'), findsOneWidget);
  });

  testWidgets('opening a chat shows thread and optimistic send works', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();
    expect(find.textContaining('সাদা পাঞ্জাবিটা'), findsWidgets);

    await tester.enterText(find.byType(TextField).last, 'জি ভাই, আছে');
    await tester.pump();
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
    expect(find.text('জি ভাই, আছে'), findsOneWidget);
    // Optimistic ack timer settles the status.
    await tester.pump(const Duration(milliseconds: 600));
  });

  testWidgets('saved reply shortcut lists replies', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField).last, '/');
    await tester.pump();
    expect(find.text('Saved replies'), findsOneWidget);
  });

  testWidgets('wide layout shows list and empty thread pane', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(1280, 800)));
    await tester.pump();

    expect(find.text('Select a conversation'), findsOneWidget);
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();
    expect(find.textContaining('সাদা পাঞ্জাবিটা'), findsWidgets);
  });

  testWidgets('bangla strings render in Bangla', (tester) async {
    LocaleController.instance.debugSetLanguage(AppLanguage.bn);
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    expect(find.text('EcoChat'), findsWidgets);
    expect(find.textContaining('অ্যাসাইন হয়নি'), findsWidgets);
  });

  // Boss device screenshot 2026-12-27: empty server name let the
  // preview pose as the name with a "?" disc, no time, no second
  // line. Row must show a real name line + preview + clock + unread.
  testWidgets('unknown name row: name line, preview, time, unread', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final now = DateTime.now();
    await tester.pumpWidget(
      MaterialApp(
        home: InboxPage(
          loadingDuration: Duration.zero,
          seedConversations: <InboxConversation>[
            InboxConversation(
              id: 'unknown-1',
              customerName: '',
              channel: InboxChannel.messenger,
              preview: 'Price',
              waitingMinutes: 45,
              unread: 3,
              lastMessageAt: DateTime(now.year, now.month, now.day, 9, 5),
            ),
            const InboxConversation(
              id: 'named-1',
              customerName: 'Riaz',
              channel: InboxChannel.website,
              preview: '',
              waitingMinutes: 0,
              unread: 0,
            ),
          ],
          seedMessages: const <String, List<InboxMessage>>{
            'unknown-1': <InboxMessage>[],
          },
        ),
      ),
    );
    await tester.pump();

    expect(find.text('Unknown customer'), findsOneWidget);
    expect(find.textContaining('Price'), findsOneWidget);
    expect(find.text('09:05'), findsOneWidget);
    expect(find.text('3'), findsWidgets);
    expect(find.text('?'), findsNothing);
    // Named row with empty preview still gets a second line.
    expect(find.text('Riaz'), findsOneWidget);
    expect(find.text('Website'), findsWidgets);

    // Empty thread: centred empty state, no floating Today pill,
    // composer hint is just "Message".
    await tester.tap(find.text('Unknown customer'));
    await tester.pumpAndSettle();
    expect(find.text('No messages yet'), findsOneWidget);
    expect(find.text('Today'), findsNothing);
    final field = tester.widget<TextField>(find.byType(TextField).last);
    expect(field.decoration?.hintText, 'Message');
  });

  // Boss swipe guard: swipe alone must NOT assign/resolve; only
  // tapping the revealed button executes.
  testWidgets('swipe reveals only; tap revealed button assigns', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    // Tanvir Hasan is unassigned in seed data.
    await tester.drag(find.text('Tanvir Hasan'), const Offset(140, 0));
    await tester.pumpAndSettle();
    expect(find.text('Assign to me'), findsOneWidget);
    expect(find.text('Assigned'), findsNothing);

    await tester.tap(find.text('Assign to me'));
    await tester.pump();
    expect(find.text('Assigned'), findsOneWidget);
    expect(find.text('Undo'), findsOneWidget);
    await tester.pump(const Duration(seconds: 6));
  });

  testWidgets(
    'voice: no save/stop icon, pause/resume vs preview play are distinct, '
    'waveform never overflows a narrow phone',
    (tester) async {
      // Narrow phone: the live waveform used to paint over the
      // pause/save icons because its fixed-width bars overflowed
      // the Expanded slot (Boss device report 2026-12-30).
      tester.view.physicalSize = const Size(320, 700);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(_app(size: const Size(320, 700)));
      await tester.pump();
      await tester.tap(find.text('Ariful Islam'));
      await tester.pumpAndSettle();

      await tester.tap(find.byIcon(Icons.mic_none_outlined));
      // Let amplitudes accumulate past the bar's width.
      await tester.pump(const Duration(seconds: 3));
      expect(tester.takeException(), isNull);
      // Recording: pause-recording + send, NO save/stop icon.
      expect(find.byTooltip('Pause recording'), findsOneWidget);
      expect(find.byIcon(Icons.stop_circle_outlined), findsNothing);
      expect(find.byIcon(Icons.save_outlined), findsNothing);
      expect(find.byIcon(Icons.delete_outline), findsOneWidget);

      await tester.tap(find.byTooltip('Pause recording'));
      await tester.pump();
      expect(tester.takeException(), isNull);
      // Paused: preview play (filled, left) and resume-recording
      // (mic, right) are different icons in different places —
      // resume is never a bare play triangle.
      expect(find.byTooltip('Play preview'), findsOneWidget);
      expect(find.byTooltip('Resume recording'), findsOneWidget);
      expect(find.byIcon(Icons.stop_circle_outlined), findsNothing);

      // Resume continues the same take.
      await tester.tap(find.byTooltip('Resume recording'));
      await tester.pump(const Duration(milliseconds: 600));
      expect(find.byTooltip('Pause recording'), findsOneWidget);

      // Pause again, then preview: play/pause preview + send.
      await tester.tap(find.byTooltip('Pause recording'));
      await tester.pump();
      await tester.tap(find.byTooltip('Play preview'));
      await tester.pump();
      expect(tester.takeException(), isNull);
      expect(find.byTooltip('Pause preview'), findsOneWidget);
      expect(find.byIcon(Icons.send), findsWidgets);
      expect(find.byIcon(Icons.stop_circle_outlined), findsNothing);

      await tester.tap(find.byIcon(Icons.delete_outline));
      await tester.pump();
      expect(find.byIcon(Icons.mic_none_outlined), findsOneWidget);
    },
  );

  testWidgets('saved reply sheet: search + tap inserts, no send', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();

    await tester.tap(find.byIcon(Icons.bolt_outlined));
    await tester.pumpAndSettle();
    expect(find.textContaining('Cash on delivery'), findsOneWidget);

    await tester.enterText(find.byType(TextField).last, 'Cash');
    await tester.pumpAndSettle();
    await tester.tap(find.textContaining('Cash on delivery'));
    await tester.pumpAndSettle();

    final field = tester.widget<TextField>(find.byType(TextField).last);
    expect(field.controller?.text, contains('Cash on delivery'));
  });
}

void round4BackTest() {
  testWidgets('android back from thread returns to list, not exit', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
    await tester.pumpWidget(
      const MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(size: Size(400, 800)),
          child: InboxPage(loadingDuration: Duration.zero),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.arrow_back), findsWidgets);
    // System back: PopScope must intercept and show the list.
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('EcoChat'), findsWidgets);
    expect(find.text('Tanvir Hasan'), findsOneWidget);
  });
}
