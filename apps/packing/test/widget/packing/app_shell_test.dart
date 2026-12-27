/// AppShell tests: the bottom nav comes from the registry's packing
/// sections (Home / Queue / My Hold / Done / More) and each tab shows
/// its page.
library;

import 'package:ecomate_packing/app/app_shell.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/core/utils/app_version.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/presentation/order_page.dart';
import 'package:flutter/services.dart';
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

  Future<void> pumpShell(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: AppShell(
          modules: [allModules.first],
          repository: repository,
          printer: FakeStickerPrinter(),
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Finder navLabel(String label) => find.descendant(
    of: find.byType(BottomNavigationBar),
    matching: find.text(label),
  );

  testWidgets('shell nav is Home / Queue / My Hold / Done / More', (
    tester,
  ) async {
    await pumpShell(tester);

    expect(navLabel('Home'), findsOneWidget);
    expect(navLabel('Queue'), findsOneWidget);
    expect(navLabel('My Hold'), findsOneWidget);
    expect(navLabel('Done'), findsOneWidget);
    expect(navLabel('More'), findsOneWidget);
    // Home is the first tab: scan entry + only the packing module
    // tile (single-module app registers no Orders/POS).
    expect(find.text('Scan sticker'), findsOneWidget);
    await tester.scrollUntilVisible(find.text('Packing'), 200);
    expect(find.text('Packing'), findsOneWidget);
    expect(find.text('Orders'), findsNothing);
    expect(find.text('POS'), findsNothing);
  });

  testWidgets('Queue tab shows the queue list', (tester) async {
    await pumpShell(tester);
    await tester.tap(navLabel('Queue'));
    await tester.pumpAndSettle();

    expect(find.text('Showing 2 of 2'), findsOneWidget);
    expect(find.text('ORD-261129-0001'), findsOneWidget);
  });

  testWidgets('My Hold tab shows held orders only', (tester) async {
    await pumpShell(tester);
    await tester.tap(navLabel('My Hold'));
    await tester.pumpAndSettle();

    expect(find.text('ORD-261128-0008'), findsOneWidget);
    expect(find.text('ORD-261128-0009'), findsNothing);
  });

  testWidgets('Done tab shows packed orders only', (tester) async {
    await pumpShell(tester);
    await tester.tap(navLabel('Done'));
    await tester.pumpAndSettle();

    expect(find.text('ORD-261128-0009'), findsOneWidget);
    expect(find.text('ORD-261128-0008'), findsNothing);
  });

  testWidgets('More tab shows help and the build label', (tester) async {
    await pumpShell(tester);
    await tester.tap(navLabel('More'));
    await tester.pumpAndSettle();

    expect(find.text('Help'), findsOneWidget);
    expect(find.textContaining(AppVersion.label), findsOneWidget);
  });
  testWidgets('empty module list shows no-access, no module content', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: AppShell(modules: [], appName: 'EcoMate POS'),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('No access'), findsOneWidget);
    expect(find.text('Switch organization'), findsOneWidget);
    expect(find.text('Scan sticker'), findsNothing);
    expect(find.byType(BottomNavigationBar), findsNothing);
  });

  group('desktop shell (wide window ≥ 900px)', () {
    Future<void> pumpWideShell(WidgetTester tester) async {
      tester.view.physicalSize = const Size(1400, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      await pumpShell(tester);
    }

    testWidgets('wide window shows the rail and no bottom nav', (tester) async {
      await pumpWideShell(tester);

      expect(find.byType(NavigationRail), findsOneWidget);
      expect(find.byType(BottomNavigationBar), findsNothing);
      // Same registry sections drive the rail.
      final rail = tester.widget<NavigationRail>(find.byType(NavigationRail));
      expect(rail.destinations.length, packingSections.length);
      // 'Queue' also appears in the Home page summary — scope to the rail.
      expect(
        find.descendant(
          of: find.byType(NavigationRail),
          matching: find.text('Queue'),
        ),
        findsOneWidget,
      );
    });

    testWidgets('queue section renders master-detail; opening an order '
        'fills the detail pane without a route push', (tester) async {
      await pumpWideShell(tester);

      final rail = tester.widget<NavigationRail>(find.byType(NavigationRail));
      rail.onDestinationSelected!(1); // Queue
      await tester.pumpAndSettle();

      expect(find.text('Showing 2 of 2'), findsOneWidget);
      expect(find.byKey(const ValueKey('queue-detail-empty')), findsOneWidget);

      // Tap the first order card → detail pane shows the order page
      // (displayId appears in both the list card and the pane title).
      await tester.tap(find.text('ORD-261129-0001').first);
      await tester.pumpAndSettle();

      expect(find.text('ORD-261129-0001'), findsNWidgets(2));
      expect(find.byType(OrderPage), findsOneWidget);

      // Close the pane → back to the empty detail hint, still no push.
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(find.byType(OrderPage), findsNothing);
      expect(find.byKey(const ValueKey('queue-detail-empty')), findsOneWidget);
    });

    testWidgets('Ctrl+1 jumps to Home, Ctrl+2 to Queue', (tester) async {
      await pumpWideShell(tester);

      await tester.sendKeyDownEvent(LogicalKeyboardKey.control);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.digit2);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.digit2);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.control);
      await tester.pumpAndSettle();

      expect(find.text('Showing 2 of 2'), findsOneWidget);

      await tester.sendKeyDownEvent(LogicalKeyboardKey.control);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.digit1);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.digit1);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.control);
      await tester.pumpAndSettle();

      expect(find.text('Scan sticker'), findsOneWidget);
    });

    testWidgets('narrowing the window mid-session falls back to the '
        'bottom nav', (tester) async {
      await pumpWideShell(tester);

      tester.view.physicalSize = const Size(600, 900);
      await tester.pumpAndSettle();

      expect(find.byType(NavigationRail), findsNothing);
      expect(find.byType(BottomNavigationBar), findsOneWidget);
    });
  });

  testWidgets('standalone inbox module has no bottom nav', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final inbox = allModules.firstWhere((m) => m.id == 'inbox');
    await tester.pumpWidget(
      MaterialApp(
        home: AppShell(
          modules: [inbox],
          repository: repository,
          printer: FakeStickerPrinter(),
          enableCamera: false,
        ),
      ),
    );
    await tester.pump();
    expect(find.byType(BottomNavigationBar), findsNothing);
    await tester.pump(const Duration(milliseconds: 700));
  });
}
