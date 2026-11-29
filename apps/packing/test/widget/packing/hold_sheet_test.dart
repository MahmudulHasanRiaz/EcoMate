import 'package:ecomate_packing/features/packing/presentation/hold_sheet.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('Confirm Hold requires a reason', (tester) async {
    HoldSubmission? result;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => ElevatedButton(
              onPressed: () async {
                result = await showHoldSheet(
                  context,
                  displayId: 'ORD-261129-0001',
                );
              },
              child: const Text('Open hold'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open hold'));
    await tester.pumpAndSettle();

    // All six reasons render in the 2-column grid.
    for (final reason in [
      'Product Missing',
      'Stock Issue',
      'Damaged Product',
      'Waiting for Approval',
      'Customer Request',
      'Other',
    ]) {
      expect(find.text(reason), findsOneWidget);
    }

    // Disabled until a reason is chosen.
    final confirm = tester.widget<ElevatedButton>(
      find.widgetWithText(ElevatedButton, 'Confirm Hold'),
    );
    expect(confirm.onPressed, isNull);

    await tester.tap(find.text('Stock Issue'));
    await tester.pump();

    final enabled = tester.widget<ElevatedButton>(
      find.widgetWithText(ElevatedButton, 'Confirm Hold'),
    );
    expect(enabled.onPressed, isNotNull);

    await tester.ensureVisible(find.byType(TextField));
    await tester.enterText(
      find.byType(TextField),
      'Box was torn',
    );
    await tester.ensureVisible(find.text('Confirm Hold'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Confirm Hold'));
    await tester.pumpAndSettle();

    expect(result?.reason, 'Stock Issue');
    expect(result?.notes, 'Box was torn');
  });

  testWidgets('dismissing the sheet returns null', (tester) async {
    HoldSubmission? result = const HoldSubmission(reason: 'Other');
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => ElevatedButton(
              onPressed: () async {
                result = await showHoldSheet(
                  context,
                  displayId: 'ORD-261129-0001',
                );
              },
              child: const Text('Open hold'),
            ),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Open hold'));
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(Icons.close));
    await tester.pumpAndSettle();
    expect(result, isNull);
  });
}
