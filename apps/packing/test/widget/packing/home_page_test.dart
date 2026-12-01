/// Home hub tests: stats, Scan sticker entry, printer status, queue
/// summary, and the module tiles (Packing live, Orders + POS upcoming).
library;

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
      MaterialApp(home: HomePage(repository: repository, enableCamera: false)),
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
    // Modules: Packing is live, Orders + POS are upcoming slots.
    // (Below the fold in the test viewport — scroll them into view.)
    await tester.scrollUntilVisible(find.text('POS'), 200);
    expect(find.text('Packing'), findsOneWidget);
    expect(find.text('Orders'), findsOneWidget);
    expect(find.text('POS'), findsOneWidget);
    expect(find.text('Upcoming'), findsWidgets);
    expect(find.text('Live'), findsOneWidget);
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
