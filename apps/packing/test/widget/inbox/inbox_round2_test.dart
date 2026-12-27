import 'package:ecomate_packing/core/api/attendance_api.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/attendance_pill.dart';
import 'package:ecomate_packing/features/inbox/customer_avatar.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeAttendanceApi implements AttendanceApi {
  _FakeAttendanceApi(this.state);
  String state;
  int checkIns = 0;

  Map<String, dynamic> _today() => <String, dynamic>{
    'state': state,
    'workedSeconds': 3661,
    'breakSeconds': 120,
    'appAllowed': true,
    if (state == 'on_break')
      'breakStartedAt': DateTime.now()
          .subtract(const Duration(minutes: 2))
          .toIso8601String(),
  };

  @override
  Future<Map<String, dynamic>> today() async => _today();
  @override
  Future<Map<String, dynamic>> checkIn() async {
    checkIns++;
    state = 'working';
    return _today();
  }

  @override
  Future<Map<String, dynamic>> breakStart() async {
    state = 'on_break';
    return _today();
  }

  @override
  Future<Map<String, dynamic>> breakEnd() async {
    state = 'working';
    return _today();
  }

  @override
  Future<Map<String, dynamic>> checkOut() async {
    state = 'checked_out';
    return _today();
  }
}

Widget _pillApp(AttendanceApi api) => MaterialApp(
  home: Scaffold(
    body: AttendancePill(
      api: api,
      pollInterval: const Duration(days: 1),
      fallback: const Text('Live'),
    ),
  ),
);

void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  group('combined queue toggles -> server params', () {
    test('Mine+Unread composes queue seed + explicit unread', () {
      final q = InboxWire.combinedQuery(
        toggles: const InboxQueueToggles(mine: true, unread: true),
      );
      expect(q['queue'], 'mine');
      expect(q['unread'], 'true');
    });

    test('Waiting+Mine rides queue=waiting + assigned=me', () {
      final q = InboxWire.combinedQuery(
        toggles: const InboxQueueToggles(waiting: true, mine: true),
      );
      expect(q['queue'], 'waiting');
      expect(q['assigned'], 'me');
      expect(q['sort'], 'waiting');
    });

    test('Unassigned+WhatsApp composes with channel', () {
      final q = InboxWire.combinedQuery(
        toggles: const InboxQueueToggles(unassigned: true),
        channel: InboxChannel.whatsapp,
      );
      expect(q['queue'], 'unassigned');
      expect(q['channel'], 'WHATSAPP');
    });

    test('All sends no queue; Mine/Unassigned are exclusive', () {
      expect(
        InboxWire.combinedQuery(toggles: const InboxQueueToggles())['queue'],
        isNull,
      );
      const mine = InboxQueueToggles(mine: true);
      final flipped = mine.copyWith(unassigned: true);
      expect(flipped.mine, isFalse);
      expect(flipped.unassigned, isTrue);
    });
  });

  testWidgets('rapid filter taps open exactly one sheet', (tester) async {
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
    final tune = find.byIcon(Icons.tune);
    expect(tune, findsOneWidget);
    await tester.tap(tune);
    await tester.tap(tune, warnIfMissed: false);
    await tester.tap(tune, warnIfMissed: false);
    await tester.pumpAndSettle();
    expect(find.text('Filters'), findsOneWidget);
    // One close dismisses it fully — no stacked copies behind.
    await tester.tapAt(const Offset(200, 40));
    await tester.pumpAndSettle();
    expect(find.text('Filters'), findsNothing);
  });

  testWidgets('attendance pill renders server states', (tester) async {
    final api = _FakeAttendanceApi('none');
    await tester.pumpWidget(_pillApp(api));
    await tester.pump();
    expect(find.text('Check in'), findsOneWidget);

    await tester.tap(find.text('Check in'));
    await tester.pumpAndSettle();
    expect(find.text('Attendance'), findsOneWidget);
    await tester.tap(find.text('Check in').last);
    await tester.pump();
    await tester.pump();
    expect(api.checkIns, 1);
    await tester.pump(const Duration(milliseconds: 400));
    // Working: server workedSeconds 3661 -> 1:01:01 ticking.
    expect(find.textContaining('1:01:0'), findsOneWidget);
    await tester.pump(const Duration(seconds: 2));
  });

  testWidgets('attendance on-break shows break timer', (tester) async {
    await tester.pumpWidget(_pillApp(_FakeAttendanceApi('on_break')));
    await tester.pump();
    expect(find.textContaining('On break'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
  });

  test('profile pic field parses from candidate keys', () {
    final c = conversationFromJson(<String, dynamic>{
      'id': '1',
      'channel': 'MESSENGER',
      'customerName': 'A',
      'profilePic': 'https://example.com/pic.jpg',
    });
    expect(c.avatarUrl, 'https://example.com/pic.jpg');
    final none = conversationFromJson(<String, dynamic>{
      'id': '2',
      'channel': 'WHATSAPP',
      'customerName': 'B',
    });
    expect(none.avatarUrl, isNull);
  });

  test('generated avatar is deterministic per customer, varied across', () {
    InboxConversation conv(String name, String phone) => InboxConversation(
      id: 'x-$phone',
      customerName: name,
      channel: InboxChannel.whatsapp,
      preview: '',
      waitingMinutes: 0,
      unread: 0,
      phone: phone,
    );
    final a1 = conv('Ariful Islam', '01711111111');
    final a2 = conv('Ariful Islam', '01711111111');
    final b = conv('Tanvir Hasan', '01822222222');
    expect(GeneratedAvatar.hashFor(a1), GeneratedAvatar.hashFor(a2));
    expect(GeneratedAvatar.paletteFor(a1), GeneratedAvatar.paletteFor(a2));
    expect(GeneratedAvatar.hashFor(a1), isNot(GeneratedAvatar.hashFor(b)));
    // FNV-1a reference vector: empty string = offset basis.
    expect(GeneratedAvatar.fnv1a(''), 2166136261);
  });
}
