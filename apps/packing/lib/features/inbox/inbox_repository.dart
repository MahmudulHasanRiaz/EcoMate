/// Inbox repository: Rust DTO -> UI model mapping, folder/channel/
/// search -> real query params, and pure delta-merge helpers for
/// WebSocket events (no full-list refetch per message).
///
/// Wire truth (branch, read 2026-12-27):
/// - List: `GET /api/inbox/conversations` query fields from
///   `ListConversationsQuery` (dto.rs); queue values from
///   `parse_queue` (all/unread/unassigned/mine/waiting/open/
///   pending/resolved); channel values MESSENGER/INSTAGRAM/
///   WHATSAPP/TIKTOK/WEBSITE; sort newest/oldest/unread/waiting;
///   response `{data,total,nextCursor,limit}`, rows from
///   `conversation_json()` + `conversation_view` (waitingMinutes,
///   priority urgent/high/normal, accountName).
/// - Thread: `GET .../{id}` returns the conversation view plus
///   `messages` (realtime_message shape, oldest-first),
///   `messageCount`, `customerSummary` (null — not yet ported in
///   Rust, so order stats stay hidden, never faked).
/// - Older: `GET .../{id}/messages?cursor=&limit=` returns
///   `{items,nextCursor}` newest-first; cursor = last message id.
library;

import '../../core/api/inbox_api.dart';
import 'inbox_models.dart';

class InboxSavedReply {
  const InboxSavedReply({
    required this.id,
    required this.title,
    required this.body,
  });

  final String id;
  final String title;
  final String body;
}

class InboxListPage {
  const InboxListPage({
    required this.rows,
    required this.total,
    required this.nextCursor,
  });

  final List<InboxConversation> rows;
  final int total;
  final String? nextCursor;
}

class InboxThreadPage {
  const InboxThreadPage({
    required this.conversation,
    required this.messages,
    required this.messageCount,
  });

  final InboxConversation conversation;

  /// Oldest-first, ready to render.
  final List<InboxMessage> messages;
  final int messageCount;
}

class InboxOlderPage {
  const InboxOlderPage({required this.messages, required this.nextCursor});

  /// Oldest-first slice to prepend.
  final List<InboxMessage> messages;
  final String? nextCursor;
}

/// Folder chip counts from `GET /inbox/overview` queues.
class InboxOverviewCounts {
  const InboxOverviewCounts(this.queues);

  final Map<InboxFolder, int> queues;

  int? countFor(InboxFolder folder) => queues[folder];
}

abstract final class InboxWire {
  static String channelValue(InboxChannel channel) => switch (channel) {
    InboxChannel.messenger => 'MESSENGER',
    InboxChannel.instagram => 'INSTAGRAM',
    InboxChannel.whatsapp => 'WHATSAPP',
    InboxChannel.tiktok => 'TIKTOK',
    InboxChannel.website => 'WEBSITE',
  };

  static InboxChannel channelFrom(String? value) =>
      switch ((value ?? '').toUpperCase()) {
        'INSTAGRAM' => InboxChannel.instagram,
        'WHATSAPP' => InboxChannel.whatsapp,
        'TIKTOK' => InboxChannel.tiktok,
        'WEBSITE' => InboxChannel.website,
        _ => InboxChannel.messenger,
      };

  /// Folder -> `queue=` value. All omits the param (server default
  /// is the all queue); waiting also sorts longest-wait first.
  static Map<String, String> listQuery({
    required InboxFolder folder,
    InboxChannel? channel,
    String search = '',
    String? cursor,
    int limit = 30,
  }) {
    return <String, String>{
      'limit': '$limit',
      'sort': folder == InboxFolder.waiting ? 'waiting' : 'newest',
      if (folder != InboxFolder.all) 'queue': folder.name,
      if (channel != null) 'channel': channelValue(channel),
      if (search.trim().isNotEmpty) 'search': search.trim(),
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
    };
  }
}

class InboxRepository {
  InboxRepository(this.api);

  final InboxApi api;

  Future<InboxOverviewCounts> overview() async {
    final json = await api.overview();
    final queues = _map(json['queues']);
    int? read(String key) => _int(queues[key]);
    return InboxOverviewCounts(<InboxFolder, int>{
      if (read('all') != null) InboxFolder.all: read('all')!,
      if (read('unread') != null) InboxFolder.unread: read('unread')!,
      if (read('mine') != null) InboxFolder.mine: read('mine')!,
      if (read('unassigned') != null)
        InboxFolder.unassigned: read('unassigned')!,
      if (read('waiting') != null) InboxFolder.waiting: read('waiting')!,
    });
  }

  Future<InboxListPage> listPage({
    required InboxFolder folder,
    InboxChannel? channel,
    String search = '',
    String? cursor,
    int limit = 30,
  }) async {
    final json = await api.conversationsPage(
      InboxWire.listQuery(
        folder: folder,
        channel: channel,
        search: search,
        cursor: cursor,
        limit: limit,
      ),
    );
    final data = json['data'];
    final rows = <InboxConversation>[
      if (data is List)
        for (final row in data)
          if (row is Map) conversationFromJson(_stringMap(row)),
    ];
    return InboxListPage(
      rows: rows,
      total: _int(json['total']) ?? rows.length,
      nextCursor: _string(json['nextCursor']),
    );
  }

  Future<InboxThreadPage> thread(String conversationId) async {
    final json = await api.conversation(conversationId);
    final rawMessages = json['messages'];
    return InboxThreadPage(
      conversation: conversationFromJson(json),
      messages: <InboxMessage>[
        if (rawMessages is List)
          for (final row in rawMessages)
            if (row is Map) messageFromJson(_stringMap(row)),
      ],
      messageCount: _int(json['messageCount']) ?? 0,
    );
  }

  /// One older page; the endpoint is newest-first, so reverse the
  /// slice before prepending.
  Future<InboxOlderPage> olderMessages(
    String conversationId, {
    required String cursor,
    int limit = 50,
  }) async {
    final json = await api.messagesPage(
      conversationId,
      cursor: cursor,
      limit: limit,
    );
    final items = json['items'];
    final messages = <InboxMessage>[
      if (items is List)
        for (final row in items)
          if (row is Map) messageFromJson(_stringMap(row)),
    ];
    return InboxOlderPage(
      messages: messages.reversed.toList(growable: false),
      nextCursor: _string(json['nextCursor']),
    );
  }

  Future<List<InboxSavedReply>> savedReplies(InboxChannel channel) async {
    final rows = await api.savedReplies(
      channel: InboxWire.channelValue(channel),
    );
    return <InboxSavedReply>[
      for (final row in rows)
        if (row is Map)
          InboxSavedReply(
            id: _string(row['id']) ?? '',
            title: _string(row['title']) ?? '',
            body: _string(row['body']) ?? '',
          ),
    ].where((reply) => reply.body.isNotEmpty).toList(growable: false);
  }

  /// All tenant tags as id+name (remove-by-id needs the id).
  Future<List<({String id, String name})>> tags() async {
    final rows = await api.tags();
    return <({String id, String name})>[
      for (final row in rows)
        if (row is Map && _string(row['name']) != null)
          (id: _string(row['id']) ?? '', name: _string(row['name'])!),
    ];
  }
}

// ---- DTO mapping -------------------------------------------------------

InboxConversation conversationFromJson(Map<String, dynamic> json) {
  final status = _string(json['status']) ?? 'OPEN';
  final tagsRaw = json['tags'];
  return InboxConversation(
    id: _string(json['id']) ?? '',
    customerName: _customerName(json),
    channel: InboxWire.channelFrom(_string(json['channel'])),
    preview: _string(json['lastMessagePreview']) ?? '',
    waitingMinutes: _int(json['waitingMinutes']) ?? 0,
    unread: _int(json['unreadCount']) ?? 0,
    assigneeId: _string(json['assignedToUserId']),
    // Rust rows carry no assignee name; only surface one if a
    // future payload provides it.
    assigneeName: _string(json['assigneeName']),
    priority: switch (_string(json['priority'])) {
      'urgent' => InboxPriority.urgent,
      'high' => InboxPriority.high,
      _ => InboxPriority.normal,
    },
    resolved: status == 'RESOLVED',
    status: status,
    accountName: _string(json['accountName']) ?? '',
    customerReadThroughAt: _string(json['customerReadThroughAt']),
    phone: _string(json['customerPhone']) ?? '',
    tags: <String>[
      if (tagsRaw is List)
        for (final tag in tagsRaw)
          if (tag is Map && _string(tag['name']) != null) _string(tag['name'])!,
    ],
  );
}

String _customerName(Map<String, dynamic> json) {
  final named = _string(json['customerName']);
  if (named != null &&
      named.isNotEmpty &&
      !RegExp(
        r'^(customer|unknown|visitor|guest)$',
        caseSensitive: false,
      ).hasMatch(named.trim())) {
    return named;
  }
  final phone = _string(json['customerPhone']);
  if (phone != null && phone.isNotEmpty) return phone;
  return named ?? '';
}

InboxMessage messageFromJson(Map<String, dynamic> json) {
  final direction = (_string(json['direction']) ?? '').toUpperCase();
  final attachment = _map(json['attachment']);
  final attachmentKind = _string(attachment['kind']);
  final quoted = _map(json['quoted']);
  final reactionsRaw = json['reactions'];
  final createdAt = DateTime.tryParse(_string(json['createdAt']) ?? '');
  final deleted = json['deletedAt'] != null;
  final status = (_string(json['status']) ?? '').toUpperCase();
  return InboxMessage(
    id: _string(json['id']) ?? '',
    conversationId: _string(json['conversationId']) ?? '',
    body: deleted ? '' : (_string(json['body']) ?? ''),
    fromCustomer: direction == 'INBOUND',
    isNote: direction == 'INTERNAL_NOTE',
    timeLabel: createdAt == null ? '' : formatMessageTime(createdAt.toLocal()),
    createdAt: createdAt,
    status: switch (status) {
      'SEEN' || 'READ' => InboxMessageStatus.seen,
      'FAILED' => InboxMessageStatus.failed,
      'QUEUED' || '' => InboxMessageStatus.sending,
      _ => InboxMessageStatus.sent,
    },
    quote: _string(quoted['body']),
    replyToMessageId: _string(json['replyToMessageId']),
    reactions: <String>[
      if (reactionsRaw is List)
        for (final reaction in reactionsRaw)
          if (reaction is Map && _string(reaction['emoji']) != null)
            _string(reaction['emoji'])!,
    ],
    isImage: attachmentKind == 'image' || attachmentKind == 'photo',
    isVoice: attachmentKind == 'voice' || attachmentKind == 'audio',
    voiceSeconds: _int(attachment['durationSeconds']) ?? 0,
    attachmentUrl: _string(attachment['url']),
    attachmentKind: attachmentKind,
    clientMessageId: _string(json['clientMessageId']),
    deleted: deleted,
  );
}

String formatMessageTime(DateTime time) {
  final hour = time.hour % 12 == 0 ? 12 : time.hour % 12;
  final minute = time.minute.toString().padLeft(2, '0');
  final suffix = time.hour < 12 ? 'AM' : 'PM';
  return '$hour:$minute $suffix';
}

// ---- Delta merge (pure; unit-tested) -----------------------------------

/// Apply one realtime/ack message to a thread: replace the same id
/// or the optimistic row it acknowledges (clientMessageId), else
/// append. Never duplicates.
List<InboxMessage> applyMessageDelta(
  List<InboxMessage> messages,
  InboxMessage incoming,
) {
  final index = messages.indexWhere(
    (m) =>
        m.id == incoming.id ||
        (incoming.clientMessageId != null &&
            m.clientMessageId == incoming.clientMessageId),
  );
  if (index == -1) return <InboxMessage>[...messages, incoming];
  final next = List<InboxMessage>.of(messages);
  next[index] = incoming;
  return next;
}

/// Mark outbound messages at/before [readThrough] as seen. The
/// watermark is an ISO time (customerReadThroughAt / inbox.read).
List<InboxMessage> applyReadWatermark(
  List<InboxMessage> messages,
  String? readThrough,
) {
  final at = DateTime.tryParse(readThrough ?? '');
  if (at == null) return messages;
  return <InboxMessage>[
    for (final m in messages)
      if (!m.fromCustomer &&
          !m.isNote &&
          m.status != InboxMessageStatus.failed &&
          m.createdAt != null &&
          !m.createdAt!.isAfter(at))
        m.copyWith(status: InboxMessageStatus.seen)
      else
        m,
  ];
}

/// Patch one message's reactions/body/deleted from a thin event.
List<InboxMessage> applyMessagePatch(
  List<InboxMessage> messages, {
  required String messageId,
  List<String>? reactions,
  String? body,
  bool? deleted,
}) {
  return <InboxMessage>[
    for (final m in messages)
      if (m.id == messageId)
        m.copyWith(
          reactions: reactions ?? m.reactions,
          body: body ?? m.body,
          deleted: deleted ?? m.deleted,
        )
      else
        m,
  ];
}

/// Fold a realtime message into the list row: preview, unread (only
/// when the thread is not open), move to top. Returns null when the
/// conversation is not in the loaded list (caller fetches that one
/// conversation — a single-row fetch, not a list refetch).
List<InboxConversation>? applyListDelta(
  List<InboxConversation> rows, {
  required String conversationId,
  required InboxMessage message,
  required bool threadOpen,
}) {
  final index = rows.indexWhere((c) => c.id == conversationId);
  if (index == -1) return null;
  final current = rows[index];
  final updated = current.copyWith(
    preview: message.body.isNotEmpty ? message.body : current.preview,
    unread: message.fromCustomer && !threadOpen
        ? current.unread + 1
        : current.unread,
    typing: message.fromCustomer ? false : current.typing,
  );
  return <InboxConversation>[
    updated,
    for (var i = 0; i < rows.length; i++)
      if (i != index) rows[i],
  ];
}

// ---- JSON helpers --------------------------------------------------------

Map<String, dynamic> _stringMap(Map<dynamic, dynamic> row) =>
    row.map((key, value) => MapEntry('$key', value));

Map<String, dynamic> _map(Object? value) =>
    value is Map ? _stringMap(value) : const <String, dynamic>{};

String? _string(Object? value) =>
    value is String && value.isNotEmpty ? value : null;

int? _int(Object? value) {
  if (value is int) return value;
  if (value is num) return value.toInt();
  if (value is String) return int.tryParse(value);
  return null;
}
