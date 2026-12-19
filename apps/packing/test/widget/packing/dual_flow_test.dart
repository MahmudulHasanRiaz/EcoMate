/// v2 dual-flow tests: list-first prints at finish, sticker-first
/// does not print (Reprint covers a lost sticker), duplicate scans
/// count once, and the sticker scanner's error states are inline.
library;

import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/order_page.dart';
import 'package:ecomate_packing/features/packing/presentation/sticker_scanner_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

void main() {
  late FakePackingRepository repository;
  late FakeStickerPrinter printer;

  setUp(() {
    repository = FakePackingRepository();
    printer = FakeStickerPrinter();
    repository.orderToOpen = sampleOrder();
    repository.queueResult = QueueResult(orders: [sampleOrder()], total: 1);
    repository.statsResult = const PackingStats(packed: 3, held: 1, pending: 1);
  });

  /// Host page with a button that pushes the order page, so the test
  /// can assert the order page pops back after packing.
  Future<void> pumpOrderHost(
    WidgetTester tester, {
    PackEntry entry = PackEntry.list,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        home: _OrderHost(
          entry: entry,
          repository: repository,
          printer: printer,
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open order'));
    await tester.pumpAndSettle();
    expect(find.text('Pack'), findsOneWidget);
  }

  Future<void> scanSku(WidgetTester tester, String sku) async {
    await tester.enterText(find.byType(TextField).first, sku);
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();
  }

  Future<void> pumpScanner(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: StickerScannerPage(repository: repository, enableCamera: false),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> submitScannerCode(WidgetTester tester, String code) async {
    await tester.enterText(find.byType(TextField).first, code);
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();
  }

  testWidgets('list-first finish prints the sticker', (tester) async {
    await pumpOrderHost(tester, entry: PackEntry.list);
    await scanSku(tester, 'SKU-A');
    await tester.tap(find.text('Pack'));
    await tester.pumpAndSettle();

    expect(repository.markDoneCalls, 1);
    expect(printer.printed.length, 1);
    expect(printer.printed.first.displayId, 'ORD-261129-0001');
    // Back at the host — the order page popped after packing.
    expect(find.text('Open order'), findsOneWidget);
  });

  testWidgets('sticker-first finish does NOT print', (tester) async {
    await pumpOrderHost(tester, entry: PackEntry.sticker);
    await scanSku(tester, 'SKU-A');
    await tester.tap(find.text('Pack'));
    await tester.pumpAndSettle();

    expect(repository.markDoneCalls, 1);
    expect(printer.printed, isEmpty);
    expect(find.text('Open order'), findsOneWidget);
  });

  testWidgets('sticker-first Reprint prints the sticker', (tester) async {
    await pumpOrderHost(tester, entry: PackEntry.sticker);
    await tester.tap(find.byTooltip('Reprint sticker'));
    await tester.pump(const Duration(milliseconds: 100));

    expect(printer.printed.length, 1);
    expect(printer.printed.first.displayId, 'ORD-261129-0001');
    expect(find.text('Sticker reprinted.'), findsOneWidget);
  });

  testWidgets('duplicate scan counts once', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: OrderPage(
          order: sampleOrder(),
          repository: repository,
          printer: printer,
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField).first, 'SKU-A');
    await tester.tap(find.text('Scan'));
    await tester.pump();
    // Same code again inside the 1200 ms repeat window: deduped.
    await tester.enterText(find.byType(TextField).first, 'SKU-A');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();

    expect(repository.scanCalls, 1);
    expect(find.text('1/1'), findsOneWidget);
  });

  testWidgets('sticker scanner opens an order by code', (tester) async {
    await pumpScanner(tester);
    await submitScannerCode(tester, 'ORD-261129-0001');

    expect(find.text('Pack'), findsOneWidget);
    expect(repository.openOrderCalls, 1);
  });

  testWidgets('sticker scanner shows a locked order inline, no navigation', (
    tester,
  ) async {
    repository.openOrderThrowsConflict = true;
    await pumpScanner(tester);
    await submitScannerCode(tester, 'ORD-261129-0001');

    expect(find.text('Order is being packed by another user'), findsOneWidget);
    expect(find.text('Pack'), findsNothing);
  });

  testWidgets('sticker scanner shows an unknown code inline', (tester) async {
    await pumpScanner(tester);
    await submitScannerCode(tester, 'ORD-999999-9999');

    expect(find.text('Order ORD-999999-9999 not found.'), findsOneWidget);
    expect(find.text('Pack'), findsNothing);
  });

  testWidgets('sticker scanner shows an already-packed sticker inline', (
    tester,
  ) async {
    repository.orderToOpen = sampleOrder(statusName: 'Packed');
    repository.queueResult = QueueResult(
      orders: [sampleOrder(statusName: 'Packed')],
      total: 1,
    );
    await pumpScanner(tester);
    await submitScannerCode(tester, 'ORD-261129-0001');

    expect(
      find.text('Order ORD-261129-0001 is already packed.'),
      findsOneWidget,
    );
    expect(find.text('Pack'), findsNothing);
  });

  testWidgets('sticker scanner shows offline inline, never a fake success', (
    tester,
  ) async {
    repository.openOrderError = const OfflineException();
    await pumpScanner(tester);
    await submitScannerCode(tester, 'ORD-261129-0001');

    expect(find.text('You are offline.'), findsOneWidget);
    expect(find.text('Pack'), findsNothing);
  });

  testWidgets(
    'offline product scan queues + local-verifies, labelled pending sync',
    (tester) async {
      repository.scanError = const OfflineException();
      repository.offlineQueueEnabled = true;
      await tester.pumpWidget(
        MaterialApp(
          home: OrderPage(
            order: sampleOrder(),
            repository: repository,
            printer: printer,
            enableCamera: false,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await scanSku(tester, 'SKU-A');

      // Queued for replay and honestly labelled — not server-confirmed.
      expect(repository.queuedScanCodes, ['SKU-A']);
      expect(find.textContaining('pending sync'), findsWidgets);
      expect(find.text('1/1'), findsWidgets);
    },
  );

  testWidgets('offline scan without outbox wiring never fakes a verify', (
    tester,
  ) async {
    repository.scanError = const OfflineException();
    await tester.pumpWidget(
      MaterialApp(
        home: OrderPage(
          order: sampleOrder(),
          repository: repository,
          printer: printer,
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
    await scanSku(tester, 'SKU-A');

    expect(repository.queuedScanCodes, isEmpty);
    expect(find.text('You are offline.'), findsWidgets);
    expect(find.text('1/1'), findsNothing);
  });
}

class _OrderHost extends StatelessWidget {
  const _OrderHost({
    required this.entry,
    required this.repository,
    required this.printer,
  });

  final PackEntry entry;
  final FakePackingRepository repository;
  final FakeStickerPrinter printer;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: TextButton(
          onPressed: () {
            Navigator.of(context).push(
              MaterialPageRoute<void>(
                builder: (_) => OrderPage(
                  order: sampleOrder(),
                  repository: repository,
                  printer: printer,
                  enableCamera: false,
                  entry: entry,
                ),
              ),
            );
          },
          child: const Text('Open order'),
        ),
      ),
    );
  }
}
