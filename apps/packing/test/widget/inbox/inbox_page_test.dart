import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

Widget _app({required Size size}) {
  return MaterialApp(
    home: MediaQuery(
      data: MediaQueryData(size: size),
      child: const InboxPage(loadingDuration: Duration.zero),
    ),
  );
}

void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  testWidgets('mobile list shows folders, channels and rows', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    expect(find.text('Inbox'), findsWidgets);
    expect(find.textContaining('All'), findsWidgets);
    // Folder chips scroll horizontally; later folders build on scroll.
    expect(find.textContaining('Unread'), findsWidgets);
    expect(find.text('Ariful Islam'), findsOneWidget);
    expect(find.text('Tanvir Hasan'), findsOneWidget);
  });

  testWidgets('opening a chat shows thread and optimistic send works', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();
    expect(find.textContaining('সাদা পাঞ্জাবিটা'), findsWidgets);

    await tester.enterText(find.byType(TextField).last, 'জি ভাই, আছে');
    await tester.pump();
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
    expect(find.text('জি ভাই, আছে'), findsOneWidget);
    // Optimistic ack timer settles the status.
    await tester.pump(const Duration(milliseconds: 600));
  });

  testWidgets('saved reply shortcut lists replies', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();

    await tester.enterText(find.byType(TextField).last, '/');
    await tester.pump();
    expect(find.text('Saved replies'), findsOneWidget);
  });

  testWidgets('wide layout shows list and empty thread pane', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(1280, 800)));
    await tester.pump();

    expect(find.text('Select a conversation'), findsOneWidget);
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();
    expect(find.textContaining('সাদা পাঞ্জাবিটা'), findsWidgets);
  });

  testWidgets('bangla strings render in Bangla', (tester) async {
    LocaleController.instance.debugSetLanguage(AppLanguage.bn);
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(size: const Size(400, 800)));
    await tester.pump();

    expect(find.text('ইনবক্স'), findsWidgets);
    expect(find.textContaining('অ্যাসাইন হয়নি'), findsWidgets);
  });
}
