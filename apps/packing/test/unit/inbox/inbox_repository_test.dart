import 'package:ecomate_packing/core/api/inbox_api.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_realtime.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeInboxApi implements InboxApi {
  Map<String, String>? lastQuery;
  String? lastSendClientId;
  bool failSend = false;

  @override
  Future<Map<String, dynamic>> conversationsPage(
    Map<String, String> query,
  ) async {
    lastQuery = query;
    return <String, dynamic>{
      'data': <dynamic>[
        <String, dynamic>{
          'id': 'conv-1',
          'channel': 'WHATSAPP',
          'status': 'OPEN',
          'customerName': 'Customer',
          'customerPhone': '01712345678',
          'lastMessagePreview': 'Dam koto?',
          'unreadCount': 2,
          'assignedToUserId': null,
          'waitingMinutes': 65,
          'priority': 'urgent',
          'accountName': 'ZAMMAM',
          'tags': <dynamic>[
            <String, dynamic>{'id': 't1', 'name': 'VIP'},
          ],
        },
      ],
      'total': 1,
      'nextCursor': 'cursor-2',
      'limit': 30,
    };
  }

  @override
  Future<Map<String, dynamic>> sendMessageHttp({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
  }) async {
    lastSendClientId = clientMessageId;
    if (failSend) throw Exception('offline');
    return <String, dynamic>{
      'id': 'msg-9',
      'conversationId': conversationId,
      'direction': internalNote ? 'INTERNAL_NOTE' : 'OUTBOUND',
      'body': body,
      'status': 'SENT',
      'clientMessageId': clientMessageId,
      'createdAt': '2026-12-27T10:00:00.000Z',
    };
  }

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('${invocation.memberName}');
}

InboxMessage _msg(
  String id, {
  String body = 'hi',
  bool fromCustomer = true,
  String? clientMessageId,
  InboxMessageStatus status = InboxMessageStatus.sent,
  DateTime? createdAt,
}) => InboxMessage(
  id: id,
  conversationId: 'conv-1',
  body: body,
  fromCustomer: fromCustomer,
  timeLabel: '',
  status: status,
  clientMessageId: clientMessageId,
  createdAt: createdAt,
);

void main() {
  group('query mapping (real Rust params)', () {
    test('folder/channel/search/cursor map to queue/channel/search', () {
      final query = InboxWire.listQuery(
        folder: InboxFolder.unassigned,
        channel: InboxChannel.instagram,
        search: '  rahim ',
        cursor: 'abc',
      );
      expect(query, <String, String>{
        'limit': '30',
        'sort': 'newest',
        'queue': 'unassigned',
        'channel': 'INSTAGRAM',
        'search': 'rahim',
        'cursor': 'abc',
      });
    });

    test('all folder omits queue; waiting sorts by waiting', () {
      expect(
        InboxWire.listQuery(folder: InboxFolder.all),
        isNot(contains('queue')),
      );
      final waiting = InboxWire.listQuery(folder: InboxFolder.waiting);
      expect(waiting['queue'], 'waiting');
      expect(waiting['sort'], 'waiting');
      expect(InboxWire.listQuery(folder: InboxFolder.mine)['queue'], 'mine');
    });
  });

  group('DTO mapping', () {
    test(
      'conversation row maps channel/priority/tags/phone fallback',
      () async {
        final api = _FakeInboxApi();
        final page = await InboxRepository(
          api,
        ).listPage(folder: InboxFolder.unread, channel: InboxChannel.whatsapp);
        expect(api.lastQuery?['queue'], 'unread');
        expect(api.lastQuery?['channel'], 'WHATSAPP');
        expect(page.nextCursor, 'cursor-2');
        final row = page.rows.single;
        expect(row.channel, InboxChannel.whatsapp);
        expect(row.customerName, '01712345678'); // placeholder -> phone
        expect(row.priority, InboxPriority.urgent);
        expect(row.waitingMinutes, 65);
        expect(row.tags, <String>['VIP']);
        expect(row.accountName, 'ZAMMAM');
        expect(row.assigneeId, isNull);
      },
    );

    test('message maps direction/status/quote/reactions/attachment', () {
      final message = messageFromJson(<String, dynamic>{
        'id': 'm1',
        'conversationId': 'conv-1',
        'direction': 'OUTBOUND',
        'body': 'Ji ache',
        'status': 'READ',
        'clientMessageId': 'app-1',
        'replyToMessageId': 'm0',
        'quoted': <String, dynamic>{'body': 'Dam koto?'},
        'reactions': <dynamic>[
          <String, dynamic>{'emoji': '❤️', 'actorType': 'customer'},
        ],
        'attachment': <String, dynamic>{
          'kind': 'image',
          'url': 'https://example.com/a.jpg',
        },
        'createdAt': '2026-12-27T10:00:00.000Z',
      });
      expect(message.fromCustomer, isFalse);
      expect(message.status, InboxMessageStatus.seen);
      expect(message.quote, 'Dam koto?');
      expect(message.reactions, <String>['❤️']);
      expect(message.isImage, isTrue);
      expect(message.attachmentUrl, 'https://example.com/a.jpg');

      final failed = messageFromJson(<String, dynamic>{
        'id': 'm2',
        'conversationId': 'conv-1',
        'direction': 'INTERNAL_NOTE',
        'body': 'note',
        'status': 'FAILED',
      });
      expect(failed.isNote, isTrue);
      expect(failed.status, InboxMessageStatus.failed);
    });
  });

  group('delta merge', () {
    test('ack replaces optimistic row by clientMessageId, no duplicate', () {
      final optimistic = _msg(
        'optimistic:app-1',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.sending,
      );
      final ack = _msg('msg-9', fromCustomer: false, clientMessageId: 'app-1');
      final next = applyMessageDelta(<InboxMessage>[optimistic], ack);
      expect(next, hasLength(1));
      expect(next.single.id, 'msg-9');
      // Same server copy again (WS echo) still one row.
      expect(applyMessageDelta(next, ack), hasLength(1));
    });

    test('new inbound appends; read watermark marks outbound seen', () {
      final sent = _msg(
        'm1',
        fromCustomer: false,
        createdAt: DateTime.utc(2026, 12, 27, 10),
      );
      final inbound = _msg('m2');
      var thread = applyMessageDelta(<InboxMessage>[sent], inbound);
      expect(thread.map((m) => m.id), <String>['m1', 'm2']);
      thread = applyReadWatermark(thread, '2026-12-27T10:05:00.000Z');
      expect(thread.first.status, InboxMessageStatus.seen);
      expect(thread.last.status, InboxMessageStatus.sent);
    });

    test('reaction patch touches only its message', () {
      final thread = applyMessagePatch(
        <InboxMessage>[_msg('m1'), _msg('m2')],
        messageId: 'm2',
        reactions: const <String>['👍'],
      );
      expect(thread.first.reactions, isEmpty);
      expect(thread.last.reactions, <String>['👍']);
    });

    test('list delta moves row to top and counts unread when closed', () {
      const a = InboxConversation(
        id: 'a',
        customerName: 'A',
        channel: InboxChannel.messenger,
        preview: 'old',
        waitingMinutes: 0,
        unread: 0,
      );
      const b = InboxConversation(
        id: 'b',
        customerName: 'B',
        channel: InboxChannel.messenger,
        preview: 'old',
        waitingMinutes: 0,
        unread: 1,
      );
      final next = applyListDelta(
        const <InboxConversation>[a, b],
        conversationId: 'b',
        message: _msg('m9', body: 'new text'),
        threadOpen: false,
      )!;
      expect(next.first.id, 'b');
      expect(next.first.preview, 'new text');
      expect(next.first.unread, 2);
      expect(
        applyListDelta(
          const <InboxConversation>[a],
          conversationId: 'missing',
          message: _msg('m9'),
          threadOpen: false,
        ),
        isNull,
      );
    });
  });

  group('realtime event normalization', () {
    test('inbox.message carries message + conversationId', () {
      final event = normalizeInboxEvent('inbox.message', <String, dynamic>{
        'id': 'evt-1',
        'conversationId': 'conv-1',
        'message': <String, dynamic>{
          'id': 'm1',
          'conversationId': 'conv-1',
          'direction': 'INBOUND',
          'body': 'Hello',
          'status': 'RECEIVED',
        },
      });
      expect(event.conversationId, 'conv-1');
      expect(event.message?.body, 'Hello');
      expect(event.message?.fromCustomer, isTrue);
    });

    test('typing/read/reaction thin events keep patch fields', () {
      final typing = normalizeInboxEvent('inbox.typing', <String, dynamic>{
        'conversationId': 'conv-1',
        'actor': 'visitor',
        'typing': true,
      });
      expect(typing.typing, isTrue);
      expect(typing.actor, 'visitor');

      final reaction = normalizeInboxEvent('inbox.reaction', <String, dynamic>{
        'conversationId': 'conv-1',
        'messageId': 'm1',
        'reactions': <dynamic>[
          <String, dynamic>{'emoji': '😂'},
        ],
      });
      expect(reaction.messageId, 'm1');
      expect(reaction.reactions, <String>['😂']);
      expect(reaction.body, isNull); // thin event never wipes body
    });

    test('malformed payload never throws', () {
      final event = normalizeInboxEvent('inbox.updated', 'garbage');
      expect(event.conversationId, isNull);
      expect(event.message, isNull);
    });
  });
}
