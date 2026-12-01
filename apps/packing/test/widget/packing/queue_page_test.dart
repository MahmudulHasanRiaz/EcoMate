import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/queue_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

void main() {
  late FakePackingRepository repository;

  setUp(() {
    repository = FakePackingRepository();
    final locked = sampleOrder(
      id: 'order-2',
      displayId: 'ORD-261129-0002',
      packingLock: const PackingLockInfo(
        packerId: 'packer-9',
        packerName: 'Karim',
        startedAt: '2026-11-29T09:00:00.000Z',
      ),
    );
    repository.queueResult = QueueResult(
      orders: [sampleOrder(), locked],
      total: 2,
    );
    repository.statsResult = const PackingStats(packed: 3, held: 1, pending: 2);
    repository.historyResult = const [
      HistoryEntry(
        id: 'order-9',
        displayId: 'ORD-261128-0009',
        statusName: 'Packed',
        statusColor: '#059669',
        packerName: 'Rahim',
        updatedAt: '2026-11-28T18:00:00.000Z',
      ),
      HistoryEntry(
        id: 'order-8',
        displayId: 'ORD-261128-0008',
        statusName: 'Packing Hold',
        statusColor: '#D97706',
        packerName: 'Rahim',
        updatedAt: '2026-11-28T17:00:00.000Z',
      ),
    ];
  });

  Future<void> pumpPage(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(home: QueuePage(repository: repository, enableCamera: false)),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('Scan tab renders queue, stats and showing X of Y', (
    tester,
  ) async {
    await pumpPage(tester);

    // Tabs (the stats strip also labels a column 'Packed'/'Held').
    expect(find.widgetWithText(Tab, 'Scan'), findsOneWidget);
    expect(find.widgetWithText(Tab, 'Packed'), findsOneWidget);
    expect(find.widgetWithText(Tab, 'Held'), findsOneWidget);
    // Stats strip.
    expect(find.text('3'), findsOneWidget);
    expect(find.text('1'), findsOneWidget);
    expect(find.text('2'), findsOneWidget);
    expect(find.text('Showing 2 of 2'), findsOneWidget);
    expect(find.text('ORD-261129-0001'), findsOneWidget);
    expect(find.text('ORD-261129-0002'), findsOneWidget);
    // Lock by another packer is shown inline on the card.
    expect(find.text('Being packed by Karim'), findsOneWidget);
  });

  testWidgets('Packed tab shows history Packed entries', (tester) async {
    await pumpPage(tester);
    await tester.tap(find.widgetWithText(Tab, 'Packed'));
    await tester.pumpAndSettle();
    expect(find.text('ORD-261128-0009'), findsOneWidget);
    expect(find.text('ORD-261128-0008'), findsNothing);
  });

  testWidgets('Held tab shows My Hold entries', (tester) async {
    await pumpPage(tester);
    await tester.tap(find.widgetWithText(Tab, 'Held'));
    await tester.pumpAndSettle();
    expect(find.text('ORD-261128-0008'), findsOneWidget);
    expect(find.text('ORD-261128-0009'), findsNothing);
  });

  testWidgets('tapping an order opens it', (tester) async {
    QueueItem? opened;
    await tester.pumpWidget(
      MaterialApp(
        home: QueuePage(
          repository: repository,
          onOrderOpened: (order) => opened = order,
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('ORD-261129-0001'));
    await tester.pumpAndSettle();
    expect(opened?.displayId, 'ORD-261129-0001');
    expect(repository.openOrderCalls, 1);
  });

  testWidgets('409 lock refusal is shown inline, no navigation', (
    tester,
  ) async {
    repository.openOrderThrowsConflict = true;
    await pumpPage(tester);
    await tester.tap(find.text('ORD-261129-0001'));
    await tester.pumpAndSettle();
    expect(find.text('Order is being packed by another user'), findsOneWidget);
    // Still on the queue page — no order page opened.
    expect(find.text('Pack'), findsNothing);
  });

  testWidgets('manual order-ID search opens the order', (tester) async {
    QueueItem? opened;
    await tester.pumpWidget(
      MaterialApp(
        home: QueuePage(
          repository: repository,
          onOrderOpened: (order) => opened = order,
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'ORD-261129-0001');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(opened?.displayId, 'ORD-261129-0001');
    expect(repository.checkOrderCalls, 1);
  });

  testWidgets('batch Print stickers prints the selected orders', (
    tester,
  ) async {
    final printer = FakeStickerPrinter();
    await tester.pumpWidget(
      MaterialApp(
        home: QueuePage(
          repository: repository,
          printer: printer,
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('Print stickers'));
    await tester.pumpAndSettle();
    // Select the first order, then print.
    await tester.tap(find.text('ORD-261129-0001'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Print 1 sticker'));
    await tester.pumpAndSettle();

    expect(printer.printed.length, 1);
    expect(printer.printed.first.displayId, 'ORD-261129-0001');
    expect(find.text('Printed 1 sticker.'), findsOneWidget);
  });
}
