/// ScanView tests: camera-off state, camera-blocked panel, and the
/// manual fallback routing (no real camera in tests).
library;

import 'package:ecomate_packing/features/packing/presentation/scan_view.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<void> pumpView(
    WidgetTester tester, {
    required bool orderOpen,
    bool enableCamera = false,
    bool cameraDenied = false,
    required Future<void> Function(String code) onOrder,
    required Future<void> Function(String code) onProduct,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: ScanView(
            orderOpen: orderOpen,
            onOrder: onOrder,
            onProduct: onProduct,
            enableCamera: enableCamera,
            cameraDenied: cameraDenied,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('camera off shows the manual path', (tester) async {
    var ordered = '';
    await pumpView(
      tester,
      orderOpen: false,
      onOrder: (code) async => ordered = code,
      onProduct: (_) async {},
    );

    expect(find.text('Camera off — type the code below'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'ORD-261129-0001');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();
    expect(ordered, 'ORD-261129-0001');
  });

  testWidgets('manual product scan routes to onProduct', (tester) async {
    var scanned = '';
    await pumpView(
      tester,
      orderOpen: true,
      onOrder: (_) async {},
      onProduct: (code) async => scanned = code,
    );

    await tester.enterText(find.byType(TextField), 'SKU-A');
    await tester.tap(find.text('Scan'));
    await tester.pumpAndSettle();
    expect(scanned, 'SKU-A');
  });

  testWidgets('camera denied panel explains how to enable it', (tester) async {
    await pumpView(
      tester,
      orderOpen: false,
      enableCamera: true,
      cameraDenied: true,
      onOrder: (_) async {},
      onProduct: (_) async {},
    );

    expect(find.text('Camera blocked'), findsOneWidget);
    expect(find.textContaining('Allow camera access'), findsOneWidget);
    // The manual fallback stays available below the panel.
    expect(find.byType(TextField), findsOneWidget);
  });
}
