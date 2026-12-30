import 'dart:async';

import 'package:ecomate_packing/core/api/inbox_api.dart';
import 'package:ecomate_packing/core/l10n/app_strings.dart';
import 'package:ecomate_packing/core/l10n/locale_controller.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_page.dart';
import 'package:ecomate_packing/features/inbox/inbox_realtime.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _FakeApi implements InboxApi {
  String? sentClientId;
  String? sentBody;
  Map<String, dynamic>? createdOrder;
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
  Future<List<dynamic>> channels() async => const <dynamic>[];

  @override
  Future<List<dynamic>> channelEntities() async => const <dynamic>[];

  @override
  Future<List<dynamic>> staffCandidates() async => const <dynamic>[];
  @override
  Future<Map<String, dynamic>> staffPerformance({
    required String from,
    required String to,
  }) async => <String, dynamic>{};
  @override
  Future<Map<String, dynamic>> staffPerformanceConversations({
    required String userId,
    required String from,
    required String to,
    String? cursor,
  }) async => <String, dynamic>{};

  @override
  Future<String> tenantOrigin() async => 'https://shop.faah.net';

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
    Map<String, dynamic>? attachment,
    List<String>? catalogProductIds,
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
  Future<List<dynamic>> products({
    String search = '',
    int perPage = 20,
  }) async => <dynamic>[
    <String, dynamic>{
      'id': 'p1',
      'name': 'Panjabi',
      'salePrice': 999,
      'variants': <dynamic>[],
    },
  ];

  @override
  Future<Map<String, dynamic>> createOrder(Map<String, dynamic> body) async {
    createdOrder = body;
    return <String, dynamic>{'id': 'o1', 'displayId': 'ORD-1'};
  }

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
    Map<String, dynamic>? attachment,
  }) async {
    socketClientId = clientMessageId;
    return null;
  }
}

void main() {
  setUp(() {
    LocaleController.instance.debugSetLanguage(AppLanguage.en);
    // Attach sheet: photos permission granted, empty gallery —
    // without these the sheet spinner never settles in tests.
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(
      const MethodChannel('com.ecomate.ecomate_packing/permissions'),
      (call) async => 'granted',
    );
    messenger.setMockMethodCallHandler(
      const MethodChannel('com.fluttercandies/photo_manager'),
      (call) async => <dynamic>[],
    );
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
    // Standalone Live pill is gone; header user widget (avatar +
    // live dot) replaces it.
    expect(find.text('Live'), findsNothing);
    expect(find.byType(CircleAvatar), findsWidgets);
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

  testWidgets('Phase 3: attach sheet has no catalog in real mode; '
      'create order posts real body', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final api = _FakeApi();
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: const MediaQueryData(size: Size(400, 800)),
          child: InboxPage(
            repository: InboxRepository(api),
            realtime: _FakeRealtime(),
            myUserId: 'user-me',
            myName: 'Me',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('Real Customer'));
    await tester.pumpAndSettle();

    await tester.tap(find.byIcon(Icons.add_circle_outline));
    await tester.pumpAndSettle();
    expect(find.text('Gallery'), findsOneWidget);
    expect(find.text('File'), findsOneWidget);
    // Catalog snapshot is not stored by Rust yet: hidden, not fake.
    expect(find.text('Catalog product'), findsNothing);

    await tester.tap(find.text('Create order'));
    await tester.pumpAndSettle();
    expect(find.text('Panjabi'), findsOneWidget);
    await tester.tap(find.text('Panjabi'));
    await tester.pumpAndSettle();
    // Submit button is the dialog action (last Create order).
    await tester.tap(find.text('Create order').last);
    await tester.pumpAndSettle();
    expect(api.createdOrder, isNotNull);
    expect(api.createdOrder!['channel'], 'MESSAGING');
    expect(api.createdOrder!['sourceSlug'], 'facebook');
    expect(api.createdOrder!['guestPhone'], '01712345678');
    expect(find.text('Order ORD-1 created.'), findsOneWidget);
  });
}
