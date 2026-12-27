import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

/// Phase 4 perf harness — HOST widget-test numbers only.
///
/// These measure build/layout cost on the CI/dev host with a fake
/// clock; they are NOT device proof and must never be quoted as
/// fps/cold-start numbers. Device proof (profile mode, low-end
/// Android, DevTools frame chart) is Boss's device step in PLAN.md.
/// What this harness does prove: 1,000 conversations and a
/// 5,000-message thread build + scroll without eager blow-up
/// (only visible + cache-extent rows/bubbles exist in the tree),
/// and it prints host timings so regressions are visible in CI logs.
void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  List<InboxConversation> conversations(int count) => <InboxConversation>[
    for (var i = 0; i < count; i++)
      InboxConversation(
        id: 'perf-$i',
        customerName: 'Customer $i',
        channel: InboxChannel.values[i % InboxChannel.values.length],
        preview: 'Preview message number $i, price koto?',
        waitingMinutes: i % 180,
        unread: i % 4,
        priority: i % 17 == 0 ? InboxPriority.urgent : InboxPriority.normal,
        assigneeName: i.isEven ? 'Rahim' : null,
      ),
  ];

  Future<void> pumpInbox(
    WidgetTester tester, {
    required List<InboxConversation> seed,
    Map<String, List<InboxMessage>>? seedMessages,
  }) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: InboxPage(
          loadingDuration: Duration.zero,
          seedConversations: seed,
          seedMessages: seedMessages,
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets('perf: 1000-conversation list builds + scrolls lazily', (
    tester,
  ) async {
    final seed = conversations(1000);
    final stopwatch = Stopwatch()..start();
    await pumpInbox(tester, seed: seed);
    final firstPumpMs = stopwatch.elapsedMilliseconds;

    // Lazy proof: far rows do not exist yet.
    expect(find.text('Customer 0'), findsOneWidget);
    expect(find.text('Customer 999'), findsNothing);
    final builtRows = find.byType(Dismissible).evaluate().length;
    expect(builtRows, lessThan(60));

    // Scroll simulation: 30 drags, one frame each; host wall time
    // per frame printed for regression visibility (not fps).
    final scrollWatch = Stopwatch()..start();
    for (var i = 0; i < 30; i++) {
      await tester.drag(find.byType(ListView).last, const Offset(0, -600));
      await tester.pump(const Duration(milliseconds: 16));
    }
    scrollWatch.stop();
    // ignore: avoid_print
    print(
      'PERF host-only: list1000 firstPump=${firstPumpMs}ms '
      'builtRows=$builtRows scroll30frames='
      '${scrollWatch.elapsedMilliseconds}ms '
      'avg=${(scrollWatch.elapsedMilliseconds / 30).toStringAsFixed(1)}'
      'ms/frame',
    );
    expect(find.text('Customer 0'), findsNothing);
  });

  testWidgets('perf: 5000-message thread builds + scrolls lazily', (
    tester,
  ) async {
    final seed = conversations(1);
    final messages = <InboxMessage>[
      for (var i = 0; i < 5000; i++)
        InboxMessage(
          id: 'perf-msg-$i',
          conversationId: seed.first.id,
          body: 'Message $i — delivery charge koto hobe?',
          fromCustomer: i.isEven,
          timeLabel: '10:${(i % 60).toString().padLeft(2, '0')}',
          status: InboxMessageStatus.seen,
        ),
    ];
    await pumpInbox(
      tester,
      seed: seed,
      seedMessages: <String, List<InboxMessage>>{seed.first.id: messages},
    );
    final openWatch = Stopwatch()..start();
    await tester.tap(find.text('Customer 0'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    openWatch.stop();

    // Reverse lazy list: latest message visible, oldest not built.
    expect(find.textContaining('Message 4999'), findsOneWidget);
    expect(find.textContaining('Message 0 —'), findsNothing);
    final builtBubbles = find.byType(Dismissible).evaluate().length;
    expect(builtBubbles, lessThan(80));

    final scrollWatch = Stopwatch()..start();
    for (var i = 0; i < 30; i++) {
      await tester.drag(find.byType(ListView).last, const Offset(0, 600));
      await tester.pump(const Duration(milliseconds: 16));
    }
    scrollWatch.stop();
    // ignore: avoid_print
    print(
      'PERF host-only: thread5000 open=${openWatch.elapsedMilliseconds}ms '
      'builtBubbles=$builtBubbles scroll30frames='
      '${scrollWatch.elapsedMilliseconds}ms '
      'avg=${(scrollWatch.elapsedMilliseconds / 30).toStringAsFixed(1)}'
      'ms/frame',
    );
  });
}
