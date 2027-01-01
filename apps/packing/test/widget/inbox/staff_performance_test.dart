import 'package:ecomate_packing/core/api/inbox_api.dart';
import 'package:ecomate_packing/features/inbox/inbox_access.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/staff_performance_page.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _FakeApi extends Fake implements InboxApi {
  String? lastFrom;
  String? lastTo;

  @override
  Future<Map<String, dynamic>> staffPerformance({
    required String from,
    required String to,
  }) async {
    lastFrom = from;
    lastTo = to;
    return <String, dynamic>{
      'range': <String, dynamic>{'from': from, 'to': to},
      'team': <String, dynamic>{
        'handled': 12,
        'replies': 30,
        'resolved': 9,
        'medianFirstReplySeconds': 720,
        'medianHandlingSeconds': 7800,
        'waitingNow': 2,
        'longestWaitingSeconds': 5400,
        'waitingUnassigned': 1,
        'avgReplySeconds': 900,
        'fastestReplySeconds': 60,
        'slowestReplySeconds': 3600,
        'replySamples': 20,
        'p90FirstReplySeconds': 1800,
        'firstReplySamples': 11,
        'medianReplySeconds': 600,
        'p90ReplySeconds': 2700,
        'medianWaitingSeconds': 1200,
        'p90WaitingSeconds': 3000,
        'slaBreachPct': 12.5,
        'resolutionSlaBreachPct': 0.0,
      },
      'config': <String, dynamic>{
        'timezone': 'Asia/Dhaka',
        'weeklyHours': <String, dynamic>{
          'mon': <String>['09:00', '21:00'],
        },
        'idleTimeoutHours': 6,
        'slaFirstReplyMinutes': 60,
        'slaResolutionMinutes': 1440,
      },
      'staff': <dynamic>[
        <String, dynamic>{
          'userId': 'user-a',
          'name': 'Ayesha',
          'handled': 8,
          'replies': 20,
          'resolved': 6,
          'medianFirstReplySeconds': 600,
          'medianHandlingSeconds': 7200,
          'waitingNow': 1,
          'avgReplySeconds': 840,
          'fastestReplySeconds': 60,
          'slowestReplySeconds': 3600,
          'replySamples': 15,
          'p90FirstReplySeconds': 1500,
          'medianReplySeconds': 540,
          'p90ReplySeconds': 2400,
          'slaBreachPct': 10.0,
        },
      ],
    };
  }

  @override
  Future<Map<String, dynamic>> staffPerformanceConversations({
    required String userId,
    required String from,
    required String to,
    String? cursor,
  }) async => <String, dynamic>{
    'rows': <dynamic>[
      <String, dynamic>{
        'id': 'c1',
        'customerName': 'Rahim',
        'channel': 'MESSENGER',
        'status': 'RESOLVED',
        'firstReplySeconds': 600,
        'handlingSeconds': 7200,
      },
    ],
    'nextCursor': null,
  };
}

void main() {
  group('staffPerfRange — Dhaka calendar', () {
    // 2026-12-30 20:00 UTC = 2026-12-31 02:00 Dhaka.
    final now = DateTime.utc(2026, 12, 30, 20);

    test('today is the Dhaka day, not the UTC day', () {
      expect(staffPerfRange(StaffPerfPreset.today, now: now), (
        from: '2026-12-31',
        to: '2026-12-31',
      ));
    });

    test('7d / 30d / month inclusive', () {
      expect(
        staffPerfRange(StaffPerfPreset.days7, now: now).from,
        '2026-12-25',
      );
      expect(
        staffPerfRange(StaffPerfPreset.days30, now: now).from,
        '2026-12-02',
      );
      expect(
        staffPerfRange(StaffPerfPreset.month, now: now).from,
        '2026-12-01',
      );
    });
  });

  group('staffPerfDuration', () {
    test('humanises, never raw minutes', () {
      expect(staffPerfDuration(null), '—');
      expect(staffPerfDuration(45), '45s');
      expect(staffPerfDuration(720), '12m');
      expect(staffPerfDuration(7800), '2h 10m');
      expect(staffPerfDuration(97200), '1d 3h');
    });
  });

  group('inboxCanViewStaffPerformance', () {
    test('every staff with view_inbox; team only owner/admin', () {
      expect(
        inboxCanViewStaffPerformance(<String>{'view_inbox'}, 'owner'),
        isTrue,
      );
      expect(
        inboxCanViewStaffPerformance(<String>{'view_inbox'}, 'admin'),
        isTrue,
      );
      // Own analytics in own inbox (Boss 2027-01-01).
      expect(
        inboxCanViewStaffPerformance(<String>{'view_inbox'}, 'employee'),
        isTrue,
      );
      expect(
        inboxCanViewStaffPerformance(<String>{'view_inbox'}, 'cashier'),
        isTrue,
      );
      expect(
        inboxCanViewStaffPerformance(<String>{'view_inbox'}, 'customer'),
        isFalse,
      );
      expect(inboxCanViewStaffPerformance(<String>{}, 'owner'), isFalse);
      expect(inboxCanViewStaffPerformance(null, 'owner'), isFalse);
      expect(inboxCanViewTeamPerformance('owner'), isTrue);
      expect(inboxCanViewTeamPerformance('admin'), isTrue);
      expect(inboxCanViewTeamPerformance('employee'), isFalse);
    });
  });

  testWidgets('page shows team strip + staff, tap expands drilldown', (
    tester,
  ) async {
    final api = _FakeApi();
    await tester.pumpWidget(MaterialApp(home: StaffPerformancePage(api: api)));
    await tester.pumpAndSettle();

    expect(find.text('Staff performance'), findsOneWidget);
    expect(find.text('12'), findsOneWidget);
    expect(find.text('12m'), findsOneWidget);
    expect(find.text('2h 10m'), findsOneWidget);
    expect(find.text('Ayesha'), findsOneWidget);
    expect(find.text('Average reply'), findsOneWidget);
    expect(find.text('Fastest reply'), findsOneWidget);
    expect(find.text('Slowest reply'), findsOneWidget);
    expect(find.text('15m'), findsOneWidget);
    expect(find.text('1m'), findsOneWidget);
    expect(find.text('1h'), findsOneWidget);
    expect(find.textContaining('P90 30m'), findsWidgets);
    expect(find.textContaining('Median 10m'), findsWidgets);
    expect(find.textContaining('SLA breach'), findsWidgets);
    expect(find.textContaining('12.5%'), findsWidgets);
    expect(find.textContaining('09:00'), findsWidgets);
    expect(api.lastFrom, isNotNull);

    await tester.tap(find.text('Ayesha'));
    await tester.pumpAndSettle();
    expect(find.text('Rahim'), findsOneWidget);
  });

  testWidgets('avg badge + profile response section are visual numbers', (
    tester,
  ) async {
    const stats = InboxResponseStats(
      count: 4,
      averageMs: 900000,
      fastestMs: 60000,
      slowestMs: 3600000,
      firstMs: 600000,
    );
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[
              ResponseAvgBadge(stats: stats),
              ResponseExperienceSection(stats: stats),
            ],
          ),
        ),
      ),
    );
    // Badge avg + section avg both show the number, no text wall.
    expect(find.text('15m'), findsNWidgets(2));
    expect(find.text('10m'), findsOneWidget);
    expect(find.text('1h'), findsOneWidget);
    expect(find.text('Response experience'), findsOneWidget);
  });
}
