/// Desktop polish (Build 10): key window sizes render without
/// overflow, and the detail pane's leave veto + resize preservation.
library;

import 'package:ecomate_packing/app/app_shell.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/order_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

void main() {
  late FakePackingRepository repository;

  setUp(() {
    repository = FakePackingRepository();
    repository.queueResult = QueueResult(
      orders: [
        sampleOrder(
          items: [
            sampleProduct(quantity: 2),
            sampleProduct(id: 'item-2', productName: 'Second', sku: 'SKU-B'),
          ],
        ),
      ],
      total: 1,
    );
    repository.statsResult = const PackingStats(packed: 3, held: 1, pending: 1);
  });

  Future<void> pumpAt(WidgetTester tester, Size size) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: AppShell(
          modules: [allModules.first],
          repository: repository,
          printer: FakeStickerPrinter(),
          enableCamera: false,
          initialIndex: 0,
        ),
      ),
    );
    await tester.pumpAndSettle();
    // Go to Queue (rail when wide, bottom nav when narrow).
    final rail = find.byType(NavigationRail);
    if (rail.evaluate().isNotEmpty) {
      tester.widget<NavigationRail>(rail).onDestinationSelected!(1);
    } else {
      await tester.tap(
        find.descendant(
          of: find.byType(BottomNavigationBar),
          matching: find.text('Queue'),
        ),
      );
    }
    await tester.pumpAndSettle();
  }

  for (final size in const [
    Size(800, 560),
    Size(899, 720),
    Size(900, 560),
    Size(901, 720),
    Size(1024, 720),
    Size(1440, 900),
    Size(1920, 1080),
  ]) {
    testWidgets('queue renders without overflow at $size', (tester) async {
      await pumpAt(tester, size);
      expect(find.text('Showing 1 of 1'), findsOneWidget);
      expect(tester.takeException(), isNull);
      if (size.width >= 900) {
        await tester.tap(find.text('ORD-261129-0001').first);
        await tester.pumpAndSettle();
        expect(find.byType(OrderPage), findsOneWidget);
        expect(tester.takeException(), isNull);
      }
    });
  }

  testWidgets('section switch with verified items asks first; resize '
      'below 900 keeps the pane and its progress', (tester) async {
    await pumpAt(tester, const Size(1280, 720));
    await tester.tap(find.text('ORD-261129-0001').first);
    await tester.pumpAndSettle();
    expect(find.byType(OrderPage), findsOneWidget);

    // Manual mode + tap-verify one item.
    await tester.tap(find.text('Manual'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Test Product'));
    await tester.pumpAndSettle();
    expect(find.text('1/3 verified'), findsOneWidget);

    // Switching section must veto-ask, not silently discard.
    tester
        .widget<NavigationRail>(find.byType(NavigationRail))
        .onDestinationSelected!(0);
    await tester.pumpAndSettle();
    expect(find.text('Leave without packing?'), findsOneWidget);
    await tester.tap(find.text('Stay'));
    await tester.pumpAndSettle();
    expect(find.byType(OrderPage), findsOneWidget);
    expect(find.text('1/3 verified'), findsOneWidget);

    // Resize below the breakpoint: pane survives full-screen.
    tester.view.physicalSize = const Size(800, 700);
    await tester.pumpAndSettle();
    expect(find.byType(OrderPage), findsOneWidget);
    expect(find.text('1/3 verified'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // And back up.
    tester.view.physicalSize = const Size(1280, 720);
    await tester.pumpAndSettle();
    expect(find.byType(OrderPage), findsOneWidget);
    expect(find.text('1/3 verified'), findsOneWidget);
  });
}
