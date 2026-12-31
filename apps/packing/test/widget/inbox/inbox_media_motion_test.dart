import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_media.dart';
import 'package:ecomate_packing/features/inbox/inbox_media_widgets.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_motion.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

InboxMediaItem item(int i, {bool video = false}) => InboxMediaItem(
  messageId: 'm$i',
  attachment: InboxAttachment(
    kind: video ? 'video' : 'image',
    url: 'https://example.invalid/$i.jpg',
    durationSeconds: video ? 65 : null,
  ),
  fromCustomer: true,
  timeLabel: '1:0$i PM',
);

Widget wrap(Widget child, {bool disableAnimations = false}) => MaterialApp(
  home: MediaQuery(
    data: MediaQueryData(disableAnimations: disableAnimations),
    child: Scaffold(body: child),
  ),
);

void main() {
  setUp(() => LocaleController.instance.debugSetLanguage(AppLanguage.en));

  testWidgets('collage: 5 photos = 5 tiles, tap reports index', (tester) async {
    int? tapped;
    await tester.pumpWidget(
      wrap(
        InboxMediaCollage(
          items: <InboxMediaItem>[for (var i = 0; i < 5; i++) item(i)],
          onTap: (i) => tapped = i,
        ),
      ),
    );
    // Tiles are disk-cached thumbs (skeleton first frame), not
    // raw Image.network (Boss 2027-01-01 offline cache).
    expect(find.byType(CachedMediaThumb), findsNWidgets(5));
    await tester.tap(find.byType(CachedMediaThumb).at(3));
    expect(tapped, 3);
  });

  testWidgets('collage: 14 photos = 9 tiles + "+5" overlay, video badge', (
    tester,
  ) async {
    await tester.pumpWidget(
      wrap(
        InboxMediaCollage(
          items: <InboxMediaItem>[
            item(0, video: true),
            for (var i = 1; i < 14; i++) item(i),
          ],
          onTap: (_) {},
        ),
      ),
    );
    expect(find.text('+5'), findsOneWidget);
    expect(find.byIcon(Icons.play_arrow), findsOneWidget);
    expect(find.text('1:05'), findsOneWidget);
    // 8 image tiles (1 video tile is an icon tile).
    expect(find.byType(CachedMediaThumb), findsNWidgets(8));
  });

  testWidgets('viewer: swipe walks chat media, counter updates', (
    tester,
  ) async {
    await tester.pumpWidget(
      wrap(
        InboxMediaViewer(
          items: <InboxMediaItem>[item(0), item(1), item(2)],
          initialIndex: 0,
        ),
      ),
    );
    expect(find.text('1 / 3'), findsOneWidget);
    await tester.fling(find.byType(PageView), const Offset(-400, 0), 800);
    await tester.pumpAndSettle();
    expect(find.text('2 / 3'), findsOneWidget);
  });

  testWidgets('gallery: 300 media builds lazily (visible rows only)', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      wrap(
        SizedBox(
          height: 700,
          child: InboxMediaGallery(
            items: <InboxMediaItem>[for (var i = 0; i < 300; i++) item(i)],
          ),
        ),
      ),
    );
    final built = find.byType(CachedMediaThumb).evaluate().length;
    // Host structural proof: 3 cols x ~6 rows + 600px cache,
    // nowhere near 300. (Not a device fps claim.)
    // ignore: avoid_print
    print('gallery 300 items -> $built tiles built');
    expect(built, lessThan(60));
    expect(find.text('Media'), findsOneWidget);
    expect(find.text('300'), findsOneWidget);
  });

  testWidgets('gallery: empty state honest', (tester) async {
    await tester.pumpWidget(
      wrap(const SizedBox(height: 300, child: InboxMediaGallery(items: []))),
    );
    expect(find.text('No photos or videos yet'), findsOneWidget);
  });

  group('motion kit numbers', () {
    test('durations all <300ms, press scale 0.97', () {
      for (final d in <Duration>[
        InboxMotion.messageEnter,
        InboxMotion.press,
        InboxMotion.sheet,
        InboxMotion.sheetReverse,
        InboxMotion.composerMorph,
        InboxMotion.viewerEnter,
        InboxMotion.rowState,
      ]) {
        expect(d.inMilliseconds, lessThan(300));
        expect(d.inMilliseconds, greaterThan(0));
      }
      expect(InboxMotion.pressScale, 0.97);
      expect(InboxMotion.messageEnter.inMilliseconds, 220);
      expect(InboxMotion.sheet.inMilliseconds, 280);
    });

    testWidgets('MessageEnter animates then settles; static when off', (
      tester,
    ) async {
      await tester.pumpWidget(
        wrap(
          const MessageEnter(
            animate: true,
            fromCustomer: true,
            child: Text('hello'),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 110));
      final mid = tester.widget<Opacity>(find.byType(Opacity)).opacity;
      expect(mid, greaterThan(0));
      expect(mid, lessThan(1));
      await tester.pumpAndSettle();
      expect(tester.widget<Opacity>(find.byType(Opacity)).opacity, 1);
    });

    testWidgets('reduced motion: no enter animation at all', (tester) async {
      await tester.pumpWidget(
        wrap(
          const MessageEnter(
            animate: true,
            fromCustomer: false,
            child: Text('hello'),
          ),
          disableAnimations: true,
        ),
      );
      expect(find.byType(TweenAnimationBuilder<double>), findsNothing);
      expect(find.text('hello'), findsOneWidget);
    });

    testWidgets('PressScale shrinks while held, restores on release', (
      tester,
    ) async {
      await tester.pumpWidget(
        wrap(
          PressScale(
            onTap: () {},
            child: const SizedBox(width: 100, height: 40, child: Text('x')),
          ),
        ),
      );
      final gesture = await tester.startGesture(
        tester.getCenter(find.text('x')),
      );
      await tester.pump(const Duration(milliseconds: 200));
      expect(
        tester.widget<AnimatedScale>(find.byType(AnimatedScale)).scale,
        0.97,
      );
      await gesture.up();
      await tester.pump(const Duration(milliseconds: 200));
      expect(tester.widget<AnimatedScale>(find.byType(AnimatedScale)).scale, 1);
    });

    testWidgets('ComposerMorph swaps mic/send (Lane B wires it)', (
      tester,
    ) async {
      Widget morph(bool send) => wrap(
        ComposerMorph(
          showSend: send,
          mic: const Icon(Icons.mic),
          send: const Icon(Icons.send),
        ),
      );
      await tester.pumpWidget(morph(false));
      expect(find.byIcon(Icons.mic), findsOneWidget);
      await tester.pumpWidget(morph(true));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.send), findsOneWidget);
      expect(find.byIcon(Icons.mic), findsNothing);
    });
  });
}
