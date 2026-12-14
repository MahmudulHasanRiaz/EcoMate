/// Build 11: Home/My Hold open into the desktop pane, customer
/// address in the order pane, arrow-key queue nav, EN/BN dual
/// language (instant switch, BN rendering, no overflow at key sizes).
library;

import 'package:ecomate_packing/app/app_shell.dart';
import 'package:ecomate_packing/app/desktop_close_guard.dart';
import 'package:ecomate_packing/app/module_registry.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/core/storage/outbox_store.dart';
import 'package:ecomate_packing/features/packing/data/packing_sync.dart';
import 'package:ecomate_packing/features/packing/presentation/help_page.dart';
import 'package:ecomate_packing/features/packing/presentation/order_page.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_packing.dart';

void main() {
  late FakePackingRepository repository;

  QueueItem orderWithAddress() => QueueItem(
    id: 'order-1',
    displayId: 'ORD-261129-0001',
    customerName: 'Test Customer',
    customerPhone: '01700000000',
    items: [sampleProduct(quantity: 2)],
    totalItems: 2,
    statusName: 'Confirmed',
    statusColor: '#3B82F6',
    createdAt: '2026-11-29T09:00:00.000Z',
    address: 'House 12, Road 5, Dhanmondi, Dhaka',
  );

  setUp(() {
    repository = FakePackingRepository();
    repository.queueResult = QueueResult(
      orders: [
        orderWithAddress(),
        sampleOrder(id: 'order-2', displayId: 'ORD-261129-0002'),
      ],
      total: 2,
    );
    repository.statsResult = const PackingStats(packed: 3, held: 1, pending: 2);
    repository.historyResult = const [
      HistoryEntry(
        id: 'order-1',
        displayId: 'ORD-261129-0001',
        statusName: 'Packing Hold',
        statusColor: '#D97706',
        packerName: 'Rahim',
        updatedAt: '2026-11-29T09:00:00.000Z',
      ),
    ];
  });

  tearDown(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  /// Mirrors App: StringsScope rebuilt on language change.
  Widget harness(Widget home) {
    return MaterialApp(
      builder: (context, child) => ListenableBuilder(
        listenable: LocaleController.instance,
        builder: (context, _) => StringsScope(
          strings: LocaleController.instance.strings,
          child: child ?? const SizedBox.shrink(),
        ),
      ),
      home: home,
    );
  }

  Future<void> pumpShell(WidgetTester tester, Size size) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      harness(
        AppShell(
          modules: [allModules.first],
          repository: repository,
          printer: FakeStickerPrinter(),
          enableCamera: false,
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> goToSection(WidgetTester tester, int index) async {
    final rail = find.byType(NavigationRail);
    if (rail.evaluate().isNotEmpty) {
      tester.widget<NavigationRail>(rail).onDestinationSelected!(index);
    } else {
      await tester.tap(
        find.descendant(
          of: find.byType(BottomNavigationBar),
          matching: find.byType(Text).at(index),
        ),
      );
    }
    await tester.pumpAndSettle();
  }

  testWidgets('wide: Home order opens in pane, address shown', (tester) async {
    await pumpShell(tester, const Size(1280, 800));
    // Home queue summary row (first order).
    await tester.tap(find.text('ORD-261129-0001').first);
    await tester.pumpAndSettle();

    expect(find.byType(OrderPage), findsOneWidget);
    // Still in the shell (rail visible) — not a full-screen route.
    expect(find.byType(NavigationRail), findsOneWidget);
    expect(
      find.text('House 12, Road 5, Dhanmondi, Dhaka'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('wide: My Hold order opens in pane', (tester) async {
    await pumpShell(tester, const Size(1280, 800));
    await goToSection(tester, 2); // My Hold
    await tester.tap(find.text('ORD-261129-0001').first);
    await tester.pumpAndSettle();

    expect(find.byType(OrderPage), findsOneWidget);
    expect(find.byType(NavigationRail), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('narrow: Home order still pushes full-screen', (tester) async {
    await pumpShell(tester, const Size(390, 800));
    await tester.tap(find.text('ORD-261129-0001').first);
    await tester.pumpAndSettle();

    expect(find.byType(OrderPage), findsOneWidget);
    expect(find.byType(BottomNavigationBar), findsNothing);
  });

  testWidgets('arrow keys move highlight, Enter opens in pane', (
    tester,
  ) async {
    await pumpShell(tester, const Size(1280, 800));
    await goToSection(tester, 1); // Queue

    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();

    // Second order opened in the pane.
    expect(find.byType(OrderPage), findsOneWidget);
    final page = tester.widget<OrderPage>(find.byType(OrderPage));
    expect(page.order.displayId, 'ORD-261129-0002');
    expect(page.embedded, isTrue);
  });

  testWidgets('arrow keys do not fight the search field', (tester) async {
    await pumpShell(tester, const Size(1280, 800));
    await goToSection(tester, 1); // Queue

    await tester.tap(find.byType(TextField).first);
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();

    expect(find.byType(OrderPage), findsNothing);
  });

  testWidgets('Bangla renders queue + nav, switch is instant', (
    tester,
  ) async {
    await pumpShell(tester, const Size(1280, 800));
    await goToSection(tester, 4); // More
    expect(find.text('Language'), findsOneWidget);

    await tester.tap(find.text('বাংলা'));
    await tester.pumpAndSettle();
    expect(find.text('ভাষা'), findsOneWidget);
    expect(find.text('প্রিন্টার সেটিংস'), findsNothing); // no printer wired

    await goToSection(tester, 1); // Queue (কিউ)
    expect(find.textContaining('দেখানো হচ্ছে'), findsOneWidget);
    expect(find.text('কিউ'), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Help page is fully Bangla in BN, fully English in EN', (
    tester,
  ) async {
    LocaleController.instance.debugSetLanguage(AppLanguage.bn);
    await tester.pumpWidget(harness(const HelpPage()));
    await tester.pumpAndSettle();
    expect(find.text('সাহায্য — প্রিন্টিং'), findsOneWidget);
    expect(find.textContaining('Help — Printing'), findsNothing);

    LocaleController.instance.debugSetLanguage(AppLanguage.en);
    await tester.pumpAndSettle();
    expect(find.text('Help — Printing'), findsOneWidget);
  });

  for (final size in const [Size(800, 560), Size(900, 560), Size(360, 640)]) {
    testWidgets('BN shell no overflow at $size', (tester) async {
      LocaleController.instance.debugSetLanguage(AppLanguage.bn);
      final prevOnError = FlutterError.onError;
      FlutterError.onError = (details) {
        // ignore: avoid_print
        print('ONERROR: ${details.exception} ctx=${details.context}');
        final collector = details.informationCollector;
        if (collector != null) {
          for (final node in collector()) {
            // ignore: avoid_print
            print('ONERROR_NODE: ${node.toStringDeep()}');
          }
        }
        prevOnError?.call(details);
      };
      addTearDown(() => FlutterError.onError = prevOnError);
      await pumpShell(tester, size);
      // TEMP DIAGNOSTIC (CI runs 40-45): print full overflow details.
      void check(String stage) {
        final e = tester.takeException();
        if (e != null) {
          // ignore: avoid_print
          print('OVERFLOW_DIAG $stage: $e');
          if (e is FlutterError) {
            for (final d in e.diagnostics) {
              // ignore: avoid_print
              print('DIAG_NODE: ${d.toStringDeep()}');
            }
          }
        }
        expect(e, isNull);
      }

      check('home');
      // Tap nav labels directly (rail at 900, bottom bar below).
      await tester.tap(find.text('কিউ').last);
      await tester.pumpAndSettle();
      check('queue');
      await tester.tap(find.text('আরও').last);
      await tester.pumpAndSettle();
      check('more');
    });
  }

  testWidgets('close guard dialog warns with pending sync', (tester) async {
    final navigatorKey = GlobalKey<NavigatorState>();
    final sync = PackingSyncService(
      outbox: OutboxStore.memory(),
      api: _NeverApi(),
      tenantIdProvider: () async => 'tenant-1',
    );
    addTearDown(sync.dispose);
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navigatorKey,
        home: const Scaffold(body: Text('home')),
      ),
    );
    final guard = DesktopCloseGuard(
      syncService: sync,
      navigatorKey: navigatorKey,
    );
    // No pending work: closes silently.
    expect(await guard.confirmClose(), isTrue);

    // Pending row appears: dialog, Keep app open → false.
    await sync.enqueue(
      kind: PackingMutationKind.pack,
      orderId: 'order-1',
      payload: const <String, dynamic>{},
    );
    final future = guard.confirmClose();
    await tester.pumpAndSettle();
    expect(find.text('Close with work pending sync?'), findsOneWidget);
    expect(find.textContaining('saved on this device'), findsOneWidget);
    await tester.tap(find.text('Keep app open'));
    await tester.pumpAndSettle();
    expect(await future, isFalse);
  });
}

class _NeverApi implements PackingApi {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('unused');
}

