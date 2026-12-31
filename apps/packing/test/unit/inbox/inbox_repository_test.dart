import 'package:ecomate_packing/core/api/inbox_api.dart';
import 'package:ecomate_packing/features/inbox/inbox_models.dart';
import 'package:ecomate_packing/features/inbox/inbox_realtime.dart';
import 'package:ecomate_packing/features/inbox/inbox_repository.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeInboxApi implements InboxApi {
  @override
  Future<Map<String, dynamic>> me() async => <String, dynamic>{
    'id': 'profile-1',
    'firstName': 'Boss',
    'email': 'boss@example.com',
  };
  @override
  Future<Map<String, dynamic>> customerIdentity(String conversationId) async =>
      <String, dynamic>{};
  @override
  Future<Map<String, dynamic>> linkCustomer(
    String conversationId,
    Map<String, dynamic> body,
  ) async => <String, dynamic>{};
  @override
  Future<Map<String, dynamic>> unlinkCustomer(String conversationId) async =>
      <String, dynamic>{};
  @override
  Future<Map<String, dynamic>> customerSearch(
    String query, {
    required String excludeConversationId,
  }) async => <String, dynamic>{};
  Map<String, String>? lastQuery;
  String? lastSendClientId;
  bool failSend = false;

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
    Map<String, dynamic>? attachment,
    List<String>? catalogProductIds,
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
  phase3Tests();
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

    test('status precedence: server SENT heals local FAILED, '
        'FAILED never downgrades SEEN', () {
      final failed = _msg(
        'm1',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.failed,
      );
      final sent = _msg(
        'm1',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.sent,
      );
      expect(
        applyMessageDelta(<InboxMessage>[failed], sent).single.status,
        InboxMessageStatus.sent,
      );
      final seen = _msg(
        'm1',
        fromCustomer: false,
        status: InboxMessageStatus.seen,
      );
      expect(
        applyMessagePatch(
          <InboxMessage>[seen],
          messageId: 'm1',
          status: InboxMessageStatus.failed,
        ).single.status,
        InboxMessageStatus.seen,
      );
      // Stale SENT patch never downgrades DELIVERED.
      final delivered = _msg(
        'm1',
        fromCustomer: false,
        status: InboxMessageStatus.delivered,
      );
      expect(
        applyMessagePatch(
          <InboxMessage>[delivered],
          messageId: 'm1',
          status: InboxMessageStatus.sent,
        ).single.status,
        InboxMessageStatus.delivered,
      );
    });

    test('patch with no matching row returns identical list '
        '(caller heals by refetch)', () {
      final thread = <InboxMessage>[
        _msg(
          'optimistic:app-1',
          fromCustomer: false,
          clientMessageId: 'app-1',
          status: InboxMessageStatus.sending,
        ),
      ];
      final patched = applyMessagePatch(
        thread,
        messageId: 'server-1',
        status: InboxMessageStatus.sent,
      );
      expect(identical(patched, thread), isTrue);
    });

    test('dedupe collapses same clientMessageId, keeps furthest '
        'settled copy', () {
      final queued = _msg(
        'm1',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.sending,
      );
      final failed = _msg(
        'm2',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.failed,
      );
      final other = _msg('m3');
      final deduped = dedupeThreadMessages(<InboxMessage>[
        queued,
        failed,
        other,
      ]);
      expect(deduped, hasLength(2));
      expect(deduped.first.status, InboxMessageStatus.failed);
      expect(deduped.last.id, 'm3');
    });

    test('echo duplicate collapses pending staff + sent echo', () {
      final t0 = DateTime.utc(2027, 1, 1, 0, 56);
      final staff = _msg(
        'm1',
        body: '1',
        fromCustomer: false,
        clientMessageId: 'app-1',
        status: InboxMessageStatus.sending,
        createdAt: t0,
      );
      final echo = _msg(
        'm2',
        body: '1',
        fromCustomer: false,
        status: InboxMessageStatus.sent,
        createdAt: t0.add(const Duration(seconds: 2)),
      );
      final deduped = dedupeThreadMessages(<InboxMessage>[staff, echo]);
      expect(deduped, hasLength(1));
      expect(deduped.single.status, InboxMessageStatus.sent);
      // Two genuine staff sends of "1" never collapse.
      final again = _msg(
        'm3',
        body: '1',
        fromCustomer: false,
        clientMessageId: 'app-2',
        status: InboxMessageStatus.sent,
        createdAt: t0.add(const Duration(seconds: 3)),
      );
      expect(dedupeThreadMessages(<InboxMessage>[staff, again]), hasLength(2));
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

    test('worker settle thin patch carries top-level status', () {
      // QUEUED -> SENT/FAILED from the send worker: no message
      // body, status + lastError at the top level. The tick must
      // clear from this event, not the 5s refetch poll.
      final sent = normalizeInboxEvent(
        'inbox.message-updated',
        <String, dynamic>{
          'conversationId': 'conv-1',
          'messageId': 'm1',
          'status': 'SENT',
          'externalMessageId': 'mid.1',
        },
      );
      expect(sent.message, isNull);
      expect(sent.messageId, 'm1');
      expect(sent.status, InboxMessageStatus.sent);

      final failed = normalizeInboxEvent(
        'inbox.message-updated',
        <String, dynamic>{
          'conversationId': 'conv-1',
          'messageId': 'm1',
          'status': 'FAILED',
          'lastError': 'provider refused',
        },
      );
      expect(failed.status, InboxMessageStatus.failed);
      expect(failed.lastError, 'provider refused');

      // Unknown status never fakes a tick.
      final unknown = normalizeInboxEvent(
        'inbox.message-updated',
        <String, dynamic>{'messageId': 'm1', 'status': 'WHATEVER'},
      );
      expect(unknown.status, isNull);
    });
  });
}

void phase3Tests() {
  group('Phase 3 work tools mapping', () {
    test('product price fallback + variants', () {
      final product = productFromJson(<String, dynamic>{
        'id': 'p1',
        'name': 'Panjabi',
        'basePrice': '1200',
        'salePrice': 999,
        'variants': <dynamic>[
          <String, dynamic>{'id': 'v1', 'name': 'M', 'price': 999},
          <String, dynamic>{'id': 'v2', 'sku': 'PNJ-L', 'salePrice': 1099},
        ],
      });
      expect(product.price, 999);
      expect(product.variants.length, 2);
      expect(product.variants[1].name, 'PNJ-L');
      expect(product.variants[1].price, 1099);
    });

    test('upload response normalises document->file, mime fallback kind', () {
      final doc = attachmentFromUpload(
        <String, dynamic>{
          'kind': 'document',
          'url': 'https://x/f.pdf',
          'filename': 'f.pdf',
          'size': 10,
          'mimeType': 'application/pdf',
        },
        fallbackMimeType: 'application/pdf',
        fallbackName: 'f.pdf',
        fallbackSize: 10,
      );
      expect(doc?.kind, 'file');
      final voice = attachmentFromUpload(
        <String, dynamic>{'url': 'https://x/v.m4a'},
        fallbackMimeType: 'audio/x-m4a',
        fallbackName: 'voice.m4a',
        fallbackSize: 5,
        fallbackDurationSeconds: 7,
      );
      expect(voice?.kind, 'voice');
      expect(voice?.durationSeconds, 7);
      expect(
        attachmentFromUpload(
          const <String, dynamic>{},
          fallbackMimeType: 'image/png',
          fallbackName: 'a.png',
          fallbackSize: 1,
        ),
        isNull,
      );
    });

    test('create order body: messenger attribution, omits empty fields', () {
      const conversation = InboxConversation(
        id: 'c1',
        customerName: 'Real Customer',
        channel: InboxChannel.messenger,
        preview: '',
        waitingMinutes: 0,
        unread: 0,
        accountName: 'ZAMMAM',
        phone: '01712345678',
      );
      final body = createOrderBody(
        conversation: conversation,
        lines: const <InboxOrderLine>[
          InboxOrderLine(
            productId: 'p1',
            variantId: 'v1',
            name: 'Panjabi (M)',
            quantity: 2,
            price: 999,
          ),
        ],
        name: 'Real Customer',
        phone: '01712345678',
        shippingCharge: 60,
      );
      expect(body['channel'], 'MESSAGING');
      expect(body['sourceSlug'], 'facebook');
      expect(body['channelEntity'], 'ZAMMAM');
      expect(body['paymentOptionType'], 'CASH_ON_DELIVERY');
      expect(body.containsKey('shippingAddress'), isFalse);
      expect((body['items'] as List).single['variantId'], 'v1');
    });

    test('create order body: website channel has no sourceSlug', () {
      const conversation = InboxConversation(
        id: 'c2',
        customerName: 'Visitor',
        channel: InboxChannel.website,
        preview: '',
        waitingMinutes: 0,
        unread: 0,
      );
      final body = createOrderBody(
        conversation: conversation,
        lines: const <InboxOrderLine>[
          InboxOrderLine(productId: 'p1', name: 'X', quantity: 1, price: 10),
        ],
        name: '',
        phone: '',
        address: 'Dhaka',
      );
      expect(body['channel'], 'WEBSITE');
      expect(body.containsKey('sourceSlug'), isFalse);
      expect(body.containsKey('guestName'), isFalse);
      expect(body['shippingAddress'], <String, dynamic>{'address': 'Dhaka'});
    });

    test('message catalog + attachment fields map', () {
      final message = messageFromJson(<String, dynamic>{
        'id': 'm1',
        'conversationId': 'c1',
        'direction': 'OUTBOUND',
        'body': '',
        'status': 'SENT',
        'attachment': <String, dynamic>{
          'kind': 'file',
          'url': 'https://x/f.pdf',
          'name': 'invoice.pdf',
          'mimeType': 'application/pdf',
          'sizeBytes': 123,
        },
        'catalog': <String, dynamic>{
          'products': <dynamic>[
            <String, dynamic>{
              'productId': 'p1',
              'name': 'Panjabi',
              'price': 999,
              'variantName': 'M',
            },
          ],
        },
      });
      expect(message.isFile, isTrue);
      expect(message.attachmentName, 'invoice.pdf');
      expect(message.catalogProducts.single.name, 'Panjabi');
      expect(message.catalogProducts.single.price, 999);
    });

    test('assignee identity + messaging window map', () {
      final row = conversationFromJson(<String, dynamic>{
        'id': 'c1',
        'channel': 'INSTAGRAM',
        'status': 'OPEN',
        'customerName': 'Customer',
        'assignedToUserId': 'profile-1',
        'assigneeName': 'Boss',
        'assigneeEmail': 'boss@example.com',
        'assigneeImageUrl': 'https://x/boss.png',
        'messagingWindow': 'human_agent',
        'lastInboundAt': '2026-12-28T10:00:00Z',
      });
      expect(row.assigneeId, 'profile-1');
      expect(row.assigneeName, 'Boss');
      expect(row.assigneeImageUrl, 'https://x/boss.png');
      expect(row.messagingWindow, 'human_agent');
      expect(row.windowBlocked, isFalse);
      expect(row.copyWith(assigneeEmail: 'a@b.c').assigneeEmail, 'a@b.c');
    });

    test('mime guess for picked files', () {
      expect(mimeForFilename('a.JPG'), 'image/jpeg');
      expect(mimeForFilename('voice.m4a'), 'audio/mp4');
      expect(mimeForFilename('x.unknown'), 'application/octet-stream');
    });
  });
}
