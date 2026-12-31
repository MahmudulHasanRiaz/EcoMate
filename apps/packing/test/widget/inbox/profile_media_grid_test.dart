import 'package:ecomate_packing/features/inbox/inbox_media.dart';
import 'package:ecomate_packing/features/inbox/inbox_media_widgets.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  testWidgets('profile grid: 10 media -> 6 small tiles, 3 cols x 2 rows',
      (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final items = <InboxMediaItem>[
      for (var i = 0; i < 10; i++)
        InboxMediaItem(
          messageId: 'm$i',
          attachment: InboxAttachment(kind: 'video', url: 'v$i.mp4'),
          fromCustomer: true,
        ),
    ];
    int? tapped;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Padding(
            padding: const EdgeInsets.all(16),
            child: ProfileMediaGrid(
              items: items,
              origin: null,
              onTap: (i) => tapped = i,
            ),
          ),
        ),
      ),
    );
    final grid = tester.widget<GridView>(find.byType(GridView));
    final delegate =
        grid.gridDelegate as SliverGridDelegateWithFixedCrossAxisCount;
    expect(delegate.crossAxisCount, 3);
    // 6 tiles only (2 rows), each ~1/3 width, never one huge tile.
    expect(find.byIcon(Icons.play_circle_outline), findsNWidgets(6));
    final tile = tester.getSize(find.byType(ClipRRect).first);
    expect(tile.width, lessThan(130));
    expect(tile.width, tile.height);
    // First tile = newest -> viewer index of last item.
    await tester.tap(find.byType(ClipRRect).first);
    expect(tapped, 9);
  });

  testWidgets('skeleton paints while thumbnail is not cached',
      (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: SizedBox(
            width: 120,
            height: 120,
            child: CachedMediaThumb(url: 'https://invalid.example/x.jpg'),
          ),
        ),
      ),
    );
    expect(find.byType(MediaThumbSkeleton), findsOneWidget);
    // Let the failed fetch settle into the network fallback
    // (which errors to the broken tile) without pending timers.
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 25));
  });
}
