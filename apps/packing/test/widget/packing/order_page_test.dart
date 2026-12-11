import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/order_page.dart';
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
    // After a pack there is no next order, so the page pops to queue.
    repository.queueResult = const QueueResult(orders: [], total: 0);
  });

  Future<void> pumpPage(WidgetTester tester) async {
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
  }

  ElevatedButton packButton(WidgetTester tester) => tester.widget<ElevatedButton>(
        find.widgetWithText(ElevatedButton, 'Pack'),
      );

  testWidgets('Pack button is disabled until all items are verified',
      (tester) async {
    await pumpPage(tester);
    expect(packButton(tester).onPressed, isNull);
    expect(repository.markDoneCalls, 0);
  });

  testWidgets('scanning the SKU verifies the item and enables Pack',
      (tester) async {
    await pumpPage(tester);

    await tester.enterText(
      find.byType(TextField).first,
      'SKU-A',
    );
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();

    expect(find.text('1/1'), findsOneWidget);
    expect(packButton(tester).onPressed, isNotNull);
    expect(repository.scanCalls, 1);
  });

  testWidgets('Pack calls markDone and prints the sticker', (tester) async {
    await pumpPage(tester);

    await tester.enterText(find.byType(TextField).first, 'SKU-A');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pack'));
    await tester.pumpAndSettle();

    expect(repository.markDoneCalls, 1);
    expect(repository.lastMarkDoneMode, 'strict_scan');
    expect(printer.printed.length, 1);
    expect(printer.printed.first.displayId, 'ORD-261129-0001');
    expect(printer.printed.first.items.first.sku, 'SKU-A');
  });

  testWidgets('pack still succeeds when printing fails', (tester) async {
    printer = FakeStickerPrinter(shouldThrow: true);
    await pumpPage(tester);

    await tester.enterText(find.byType(TextField).first, 'SKU-A');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Pack'));
    // Short pumps only: pumpAndSettle would let the 4 s SnackBar expire.
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump(const Duration(milliseconds: 200));

    expect(repository.markDoneCalls, 1);
    // Shown both as the in-page notice row and in the SnackBar.
    expect(find.text('Packed — print from Printer settings'), findsWidgets);
  });

  testWidgets('Strict Scan blocks tap-to-verify', (tester) async {
    await pumpPage(tester);

    await tester.tap(find.text('Test Product'));
    await tester.pumpAndSettle();

    expect(find.text('1/1'), findsNothing);
    expect(packButton(tester).onPressed, isNull);
    expect(
      find.text(
        'Strict Scan Mode is enabled. Scan the product barcode/SKU to verify.',
      ),
      findsOneWidget,
    );
  });

  testWidgets('Manual mode allows tap increment and enables Pack',
      (tester) async {
    await pumpPage(tester);

    await tester.tap(find.text('Manual'));
    await tester.pump();
    await tester.tap(find.text('Test Product'));
    await tester.pumpAndSettle();

    expect(find.text('1/1'), findsOneWidget);
    expect(packButton(tester).onPressed, isNotNull);
  });

  testWidgets('Manual tap toggles back to 0 when full', (tester) async {
    await pumpPage(tester);

    await tester.tap(find.text('Manual'));
    await tester.pump();
    await tester.tap(find.text('Test Product'));
    await tester.pumpAndSettle();
    expect(packButton(tester).onPressed, isNotNull);

    await tester.tap(find.text('Test Product'));
    await tester.pumpAndSettle();
    expect(find.text('0/1'), findsOneWidget);
    expect(packButton(tester).onPressed, isNull);
  });

  testWidgets('wrong SKU shows the wrong-product feedback', (tester) async {
    await pumpPage(tester);

    await tester.enterText(find.byType(TextField).first, 'SKU-WRONG');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();

    expect(
      find.text(
        'Wrong Product! SKU "SKU-WRONG" does not belong to this order!',
      ),
      findsOneWidget,
    );
    expect(packButton(tester).onPressed, isNull);
  });

  testWidgets('Hold button opens the hold sheet', (tester) async {
    await pumpPage(tester);
    await tester.tap(find.text('Hold'));
    await tester.pumpAndSettle();
    expect(find.text('Select Reason *'), findsOneWidget);
    expect(find.text('Product Missing'), findsOneWidget);
  });
}
