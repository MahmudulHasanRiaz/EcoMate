import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:ecomate_packing/features/inbox/inbox_searchable_dropdown.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  testWidgets('round7 dropdown: type to filter, tap to select', (tester) async {
    String? picked;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: InboxSearchableDropdown(
            searchHint: 'Search…',
            selectedValue: 'all',
            options: const <InboxDropdownOption>[
              InboxDropdownOption(value: 'all', label: 'All channels'),
              InboxDropdownOption(
                value: 'account:entity:1',
                label: 'Panjabi Club',
                subtitle: 'Messenger',
                searchText: 'Panjabi Club MESSENGER',
              ),
              InboxDropdownOption(
                value: 'account:entity:2',
                label: 'ZAMMAM',
                subtitle: 'Instagram',
                searchText: 'ZAMMAM INSTAGRAM',
              ),
            ],
            onSelected: (v) => picked = v,
          ),
        ),
      ),
    );
    // Closed: only the selected label, no search box.
    expect(find.text('All channels'), findsOneWidget);
    expect(find.byKey(const ValueKey<String>('dropdown-search')), findsNothing);

    await tester.tap(find.byKey(const ValueKey<String>('dropdown-field')));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const ValueKey<String>('dropdown-search')),
      'zammam',
    );
    await tester.pumpAndSettle();
    expect(find.text('ZAMMAM'), findsOneWidget);
    expect(find.text('Panjabi Club'), findsNothing);

    await tester.tap(
      find.byKey(const ValueKey<String>('dropdown-option-account:entity:2')),
    );
    await tester.pumpAndSettle();
    expect(picked, 'account:entity:2');
    // Collapsed again after select.
    expect(find.byKey(const ValueKey<String>('dropdown-search')), findsNothing);
  });

  testWidgets('round7 composer: options grouped one side, mic clean', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      const MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(size: Size(400, 800)),
          child: InboxPage(loadingDuration: Duration.zero),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.text('Ariful Islam'));
    await tester.pumpAndSettle();

    final group = find.byKey(const ValueKey<String>('composer-options'));
    expect(group, findsOneWidget);
    // Saved-reply + attach live inside the one grouped pill…
    expect(
      find.descendant(of: group, matching: find.byIcon(Icons.bolt_outlined)),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: group,
        matching: find.byIcon(Icons.add_circle_outline),
      ),
      findsOneWidget,
    );
    // …small: the mobile group (2 options, no emoji) is compact.
    expect(tester.getSize(group).width, lessThan(90));
    // Mic is outside the group, alone on the clean side.
    expect(
      find.descendant(
        of: group,
        matching: find.byIcon(Icons.mic_none_outlined),
      ),
      findsNothing,
    );
    expect(find.byKey(const ValueKey<String>('mic')), findsOneWidget);
    // Group is left of the text field, mic right of it.
    final groupRight = tester.getTopRight(group).dx;
    final micLeft = tester
        .getTopLeft(find.byKey(const ValueKey<String>('mic')))
        .dx;
    expect(groupRight, lessThan(micLeft));
  });
}
