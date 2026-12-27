import 'dart:async';

import 'package:ecomate_packing/core/api/inbox_api.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:ecomate_packing/features/inbox/inbox_realtime.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _FakeApi implements InboxApi {
  String? sentClientId;
  String? sentBody;
  Map<String, dynamic>? lastPatch;
  Map<String, String>? lastQuery;

  static const _row = <String, dynamic>{
    'id': 'conv-1',
    'channel': 'MESSENGER',
    'status': 'OPEN',
    'customerName': 'Real Customer',
    'customerPhone': '01712345678',
    'lastMessagePreview': 'Dam koto?',
    'unreadCount': 1,
    'assignedToUserId': null,
    'waitingMinutes': 5,
    'priority': 'normal',
    'tags': <dynamic>[],
  };

  @override
  Future<Map<String, dynamic>> overview() async => <String, dynamic>{
    'queues': <String, dynamic>{
      'all': 1,
      'unread': 1,
      'mine': 0,
      'unassigned': 1,
      'waiting': 0,
    },
  };

  @override
  Future<Map<String, dynamic>> conversationsPage(
    Map<String, String> query,
  ) async {
    lastQuery = query;
    return <String, dynamic>{
      'data': <dynamic>[_row],
      'total': 1,
      'nextCursor': null,
      'limit': 30,
    };
  }

  @override
  Future<Map<String, dynamic>> conversation(String id) async =>
      <String, dynamic>{
        ..._row,
        'unreadCount': 0,
        'messageCount': 1,
        'messages': <dynamic>[
          <String, dynamic>{
            'id': 'm1',
            'conversationId': 'conv-1',
            'direction': 'INBOUND',
            'body': 'Dam koto?',
            'status': 'RECEIVED',
            'createdAt': '2026-12-27T10:00:00.000Z',
          },
        ],
      };

  @override
  Future<Map<String, dynamic>> sendMessageHttp({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
  }) async {
    sentBody = body;
    sentClientId = clientMessageId;
    return <String, dynamic>{
      'id': 'm2',
      'conversationId': conversationId,
      'direction': 'OUTBOUND',
      'body': body,
      'status': 'SENT',
      'clientMessageId': clientMessageId,
      'createdAt': '2026-12-27T10:01:00.000Z',
    };
  }

  @override
  Future<Map<String, dynamic>> updateConversation(
    String id,
    Map<String, dynamic> patch,
  ) async {
    lastPatch = patch;
    return <String, dynamic>{'ok': true};
  }

  @override
  Future<List<dynamic>> savedReplies({String? channel}) async => <dynamic>[
    <String, dynamic>{'id': 's1', 'title': 'Hi', 'body': 'Assalamu alaikum'},
  ];

  @override
  Future<void> typing(String conversationId, bool typing) async {}

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('${invocation.memberName}');
}

class _FakeRealtime implements InboxRealtimeSource {
  final StreamController<InboxRealtimeEvent> controller =
      StreamController<InboxRealtimeEvent>.broadcast();
  String? socketClientId;
  String? joined;

  @override
  Stream<InboxRealtimeEvent> get events => controller.stream;

  @override
  Stream<bool> get connectionChanges => const Stream<bool>.empty();

  @override
  bool get connected => true;

  @override
  void acquire() {}

  @override
  void release() {}

  @override
  void joinConversation(String conversationId) => joined = conversationId;

  @override
  void leaveConversation() {}

  @override
  void emitTyping(bool typing) {}

  @override
  void emitRead(String conversationId) {}

  @override
  void heartbeat() {}

  /// Socket leg fails -> page must fall back to HTTP, same key.
  @override
  Future<InboxMessage?> sendMessage({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
  }) async {
    socketClientId = clientMessageId;
    return null;
  }
}

void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
  });

  testWidgets('real mode: list loads, optimistic send falls back to HTTP '
      'with same idempotency key, WS delta appends without refetch', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final api = _FakeApi();
    final realtime = _FakeRealtime();
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: const MediaQueryData(size: Size(400, 800)),
          child: InboxPage(
            repository: InboxRepository(api),
            realtime: realtime,
            myUserId: 'user-me',
            myName: 'Me',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Real Customer'), findsOneWidget);
    expect(find.text('Live'), findsOneWidget);
    expect(api.lastQuery?['limit'], '30');

    await tester.tap(find.text('Real Customer'));
    await tester.pumpAndSettle();
    expect(realtime.joined, 'conv-1');
    expect(find.text('Dam koto?'), findsWidgets);
    // Opening marks read over the real route.
    expect(api.lastPatch, <String, dynamic>{'markRead': true});

    await tester.enterText(find.byType(TextField).last, 'Ji, 850 taka');
    await tester.pump();
    await tester.tap(find.byIcon(Icons.send));
    await tester.pump();
    // Optimistic bubble is on screen immediately.
    expect(find.text('Ji, 850 taka'), findsOneWidget);
    await tester.pumpAndSettle();
    expect(api.sentBody, 'Ji, 850 taka');
    expect(api.sentClientId, isNotNull);
    expect(api.sentClientId, realtime.socketClientId);
    // Ack replaced the optimistic row: still exactly one bubble.
    expect(find.text('Ji, 850 taka'), findsOneWidget);

    // WS delta: inbound message appears, no list refetch needed.
    realtime.controller.add(
      const InboxRealtimeEvent(
        name: 'inbox.message',
        conversationId: 'conv-1',
        message: InboxMessage(
          id: 'm3',
          conversationId: 'conv-1',
          body: 'Order confirm koren',
          fromCustomer: true,
          timeLabel: '',
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Order confirm koren'), findsOneWidget);
  });
}
