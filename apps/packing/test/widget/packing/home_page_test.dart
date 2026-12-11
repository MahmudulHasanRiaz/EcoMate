/// Home hub tests: stats, Scan sticker entry, printer status, queue
/// summary, and only the allowed module tiles (shell-filtered).
library;

import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/home_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

void main() {
  late FakePackingRepository repository;

  setUp(() {
    repository = FakePackingRepository();
    repository.queueResult = QueueResult(orders: [sampleOrder()], total: 1);
    repository.statsResult = const PackingStats(packed: 3, held: 1, pending: 1);
  });

  Future<void> pumpPage(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: HomePage(
          repository: repository,
          modules: [allModules.first],
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('Home shows stats, scan entry and module tiles', (tester) async {
    await pumpPage(tester);

    expect(find.text('3'), findsOneWidget);
    expect(find.text('1'), findsWidgets);
    expect(find.text('Scan sticker'), findsOneWidget);
    expect(find.text('No printer connected'), findsOneWidget);
    expect(find.text('Queue (1)'), findsOneWidget);
    expect(find.text('ORD-261129-0001'), findsOneWidget);
    // Modules: only the allowed packing tile; Orders/POS are not
    // registered in the packing app. (Below the fold — scroll.)
    await tester.scrollUntilVisible(find.text('Packing'), 200);
    expect(find.text('Packing'), findsOneWidget);
    expect(find.text('Orders'), findsNothing);
    expect(find.text('POS'), findsNothing);
  });

  testWidgets('Scan sticker opens the sticker scanner', (tester) async {
    await pumpPage(tester);
    await tester.tap(find.text('Scan sticker'));
    await tester.pumpAndSettle();

    expect(
      find.textContaining('Scan a sticker to open its order'),
      findsOneWidget,
    );
  });

  testWidgets('queue summary tap opens the order', (tester) async {
    await pumpPage(tester);
    await tester.tap(find.text('ORD-261129-0001'));
    await tester.pumpAndSettle();

    expect(find.text('Pack'), findsOneWidget);
    expect(repository.openOrderCalls, 1);
  });
}
