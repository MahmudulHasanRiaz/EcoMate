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
///   `messageCount`, `customerSummary` (order-history summary:
///   count/byStatus/successRatio/recentOrders+dispatches,
///   phones/addresses/names; absent = hidden, never faked).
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
  const InboxOverviewCounts(this.queues, {this.byChannel = const {}});

  final Map<InboxFolder, int> queues;

  /// All-status totals per channel (`byChannel`): which platform
  /// pills are worth showing (only when >1 platform present).
  final Map<InboxChannel, int> byChannel;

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
    Map<String, String> extra = const <String, String>{},
  }) {
    return <String, String>{
      'limit': '$limit',
      'sort': folder == InboxFolder.waiting ? 'waiting' : 'newest',
      if (folder != InboxFolder.all) 'queue': folder.name,
      if (channel != null) 'channel': channelValue(channel),
      if (search.trim().isNotEmpty) 'search': search.trim(),
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
      // Web-admin filter parity: status/assigned/tag/activityFrom/
      // activityTo/customerState/orderState/unread/connectionId/
      // salesChannelEntityId/sort — server-side only, never faked
      // client filtering over a partial page.
      ...extra,
    };
  }

  /// Combined work-queue toggles -> server params (census
  /// 2026-12-27, handlers_ops.rs): `queue` is a single enum that
  /// SEEDS assigned/unread/status; explicit `assigned`/`unread`
  /// applied after override the seed, everything ANDs in SQL.
  /// So: Waiting rides `queue=waiting` (OPEN/PENDING + awaiting human reply,
  /// sort waiting) with assignee explicit; Mine/Unassigned ride
  /// their queue (OPEN/PENDING) with `unread=true` explicit;
  /// Unread alone is `queue=unread`. Mine+Unread,
  /// Unassigned+platform, Waiting+Mine all compose server-side —
  /// never client-filtering a partial page.
  static Map<String, String> combinedQuery({
    required InboxQueueToggles toggles,
    InboxChannel? channel,
    String search = '',
    String? cursor,
    int limit = 30,
    Map<String, String> extra = const <String, String>{},
  }) {
    return <String, String>{
      'limit': '$limit',
      'sort': toggles.waiting ? 'waiting' : 'newest',
      if (toggles.waiting)
        'queue': 'waiting'
      else if (toggles.mine)
        'queue': 'mine'
      else if (toggles.unassigned)
        'queue': 'unassigned'
      else if (toggles.unread)
        'queue': 'unread',
      // Explicit params override the queue seed server-side.
      if (toggles.waiting && toggles.mine) 'assigned': 'me',
      if (toggles.waiting && toggles.unassigned) 'assigned': 'unassigned',
      if (toggles.unread && !toggles.waiting) 'unread': 'true',
      if (channel != null) 'channel': channelValue(channel),
      if (search.trim().isNotEmpty) 'search': search.trim(),
      if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
      ...extra,
    };
  }
}

class InboxRepository {
  InboxRepository(this.api);

  final InboxApi api;

  /// Tenant profile identity for Mine/assign. The session user id
  /// is the central Better Auth id; assignees are profile ids —
  /// mixing them split Mine from the photo rows (Boss 2026-12-30).
  Future<({String id, String? name, String? email, String? imageUrl})?>
  myProfile() async {
    try {
      final json = await api.me();
      final user = _map(json['user']).isNotEmpty ? _map(json['user']) : json;
      final id = _string(user['id']);
      if (id == null || id.isEmpty) return null;
      final name = <String?>[
        _string(user['firstName']),
        _string(user['lastName']),
      ].whereType<String>().where((s) => s.isNotEmpty).join(' ');
      return (
        id: id,
        name: name.isEmpty ? _string(user['name']) : name,
        email: _string(user['email']),
        imageUrl: _string(user['profilePictureUrl']) ?? _string(user['image']),
      );
    } catch (_) {
      return null;
    }
  }

  Future<InboxOverviewCounts> overview() async {
    final json = await api.overview();
    final queues = _map(json['queues']);
    int? read(String key) => _int(queues[key]);
    final channels = _map(json['byChannel']);
    return InboxOverviewCounts(
      <InboxFolder, int>{
        if (read('all') != null) InboxFolder.all: read('all')!,
        if (read('unread') != null) InboxFolder.unread: read('unread')!,
        if (read('mine') != null) InboxFolder.mine: read('mine')!,
        if (read('unassigned') != null)
          InboxFolder.unassigned: read('unassigned')!,
        if (read('waiting') != null) InboxFolder.waiting: read('waiting')!,
      },
      byChannel: <InboxChannel, int>{
        for (final channel in InboxChannel.values)
          if (_int(channels[InboxWire.channelValue(channel)]) != null)
            channel: _int(channels[InboxWire.channelValue(channel)])!,
      },
    );
  }

  Future<InboxListPage> listPage({
    required InboxFolder folder,
    InboxChannel? channel,
    String search = '',
    String? cursor,
    int limit = 30,
    Map<String, String> extra = const <String, String>{},
  }) async {
    final json = await api.conversationsPage(
      InboxWire.listQuery(
        folder: folder,
        channel: channel,
        search: search,
        cursor: cursor,
        limit: limit,
        extra: extra,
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

  Future<InboxListPage> listPageToggles({
    required InboxQueueToggles toggles,
    InboxChannel? channel,
    String search = '',
    String? cursor,
    int limit = 30,
    Map<String, String> extra = const <String, String>{},
  }) async {
    final json = await api.conversationsPage(
      InboxWire.combinedQuery(
        toggles: toggles,
        channel: channel,
        search: search,
        cursor: cursor,
        limit: limit,
        extra: extra,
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

  /// Product picker lookup (`GET /products`), admin price fallback
  /// order: salePrice -> effectivePrice -> basePrice -> price.
  Future<List<InboxProduct>> products({
    String search = '',
    int perPage = 20,
  }) async {
    final rows = await api.products(search: search, perPage: perPage);
    return <InboxProduct>[
      for (final row in rows)
        if (row is Map) productFromJson(_stringMap(row)),
    ].where((product) => product.id.isNotEmpty).toList(growable: false);
  }

  /// Courier delivery history by phone (admin card parity).
  /// Empty list = no courier reported history for the number.
  Future<List<InboxCourierHistory>> courierHistory(String phone) async {
    if (phone.trim().isEmpty) return const <InboxCourierHistory>[];
    final json = await api.courierCustomerHistory(phone.trim());
    return courierHistoryFromJson(json);
  }

  /// Account/Page/website filter options (web parity): entities
  /// first (`salesChannelEntityId`), then unlinked connections
  /// (`connectionId`). Labels are server names, never invented.
  Future<List<({String id, bool isEntity, String label, String channel})>>
  accountOptions() async {
    final options =
        <({String id, bool isEntity, String label, String channel})>[];
    try {
      for (final row in await api.channelEntities()) {
        if (row is! Map) continue;
        final json = _stringMap(row);
        final id = _string(json['id']) ?? '';
        final name = _string(json['name']) ?? '';
        if (id.isEmpty || name.isEmpty) continue;
        options.add((
          id: id,
          isEntity: true,
          label: name,
          channel:
              _string(json['inboxChannel']) ?? _string(json['platform']) ?? '',
        ));
      }
    } catch (_) {
      // Options degrade to connections only; list still works.
    }
    try {
      for (final row in await api.channels()) {
        if (row is! Map) continue;
        final json = _stringMap(row);
        final connectionId = _string(json['connectionId']) ?? '';
        if (connectionId.isEmpty) continue;
        if ((_string(json['salesChannelEntityId']) ?? '').isNotEmpty) {
          continue;
        }
        options.add((
          id: connectionId,
          isEntity: false,
          label:
              _string(json['displayName']) ??
              _string(json['externalAccountId']) ??
              'Account',
          channel: _string(json['channel']) ?? '',
        ));
      }
    } catch (_) {}
    return options;
  }

  /// Staff assignee options (Rust stub [] today — honest empty).
  Future<List<({String id, String name, String? email, String? imageUrl})>>
  staffOptions() async {
    try {
      return <({String id, String name, String? email, String? imageUrl})>[
        for (final row in await api.staffCandidates())
          if (row is Map &&
              (_string(_stringMap(row)['id']) ??
                      _string(_stringMap(row)['userId']) ??
                      '')
                  .isNotEmpty)
            (
              id:
                  _string(_stringMap(row)['id']) ??
                  _string(_stringMap(row)['userId'])!,
              name: _string(_stringMap(row)['name']) ?? 'Unknown',
              email: _string(_stringMap(row)['email']),
              imageUrl:
                  _string(_stringMap(row)['image']) ??
                  _string(_stringMap(row)['avatarUrl']) ??
                  _string(_stringMap(row)['imageUrl']),
            ),
      ];
    } catch (_) {
      return const <
        ({String id, String name, String? email, String? imageUrl})
      >[];
    }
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
    assigneeName:
        _string(json['assigneeName']) ??
        _string(_map(json['assignedTo'])['name']),
    assigneeEmail:
        _string(json['assigneeEmail']) ??
        _string(_map(json['assignedTo'])['email']),
    assigneeImageUrl:
        _string(json['assigneeImageUrl']) ??
        _string(json['assigneeAvatarUrl']) ??
        _string(_map(json['assignedTo'])['image']) ??
        _string(_map(json['assignedTo'])['avatarUrl']),
    priority: switch (_string(json['priority'])) {
      'urgent' => InboxPriority.urgent,
      'high' => InboxPriority.high,
      _ => InboxPriority.normal,
    },
    resolved: status == 'RESOLVED',
    status: status,
    accountName: _string(json['accountName']) ?? '',
    customerReadThroughAt: _string(json['customerReadThroughAt']),
    lastMessageAt: DateTime.tryParse(
      _string(json['lastMessageAt']) ?? _string(json['updatedAt']) ?? '',
    ),
    entityName: _string(json['salesChannelEntityName']) ?? '',
    entityUsername: _string(json['salesChannelEntityUsername']) ?? '',
    entityPhone: _string(json['salesChannelEntityPhone']) ?? '',
    // Real profile picture, first present key wins. Backend lane
    // is landing profile_pic storage (Messenger/Instagram/TikTok/
    // Live Chat); UI shows it the moment the field arrives.
    customerProfilePictureUrl: _string(json['customerProfilePictureUrl']),
    customerAvatarSeed: _string(json['customerAvatarSeed']),
    avatarUrl:
        _string(json['customerProfilePictureUrl']) ??
        _string(json['customerAvatarUrl']) ??
        _string(json['avatarUrl']) ??
        _string(json['profilePicUrl']) ??
        _string(json['profilePic']) ??
        _string(json['customerPhotoUrl']) ??
        _string(json['photoUrl']),
    phone:
        _string(json['customerPhone']) ??
        _string(_map(_map(json['customerSummary'])['customer'])['phone']) ??
        '',
    customerId: _string(_map(_map(json['customerSummary'])['customer'])['id']),
    summary: customerSummaryFromJson(_map(json['customerSummary'])),
    responseStats: _responseStatsFromJson(_map(json['responseTime'])),
    messagingWindow: _string(json['messagingWindow']) ?? 'none',
    lastInboundAt: DateTime.tryParse(_string(json['lastInboundAt']) ?? ''),
    tags: <String>[
      if (tagsRaw is List)
        for (final tag in tagsRaw)
          if (tag is Map && _string(tag['name']) != null) _string(tag['name'])!,
    ],
  );
}

InboxResponseStats? _responseStatsFromJson(Map<String, dynamic> json) {
  final count = _int(json['count']);
  final averageMs = _int(json['averageMs']);
  if (count == null || averageMs == null) return null;
  return InboxResponseStats(
    count: count,
    averageMs: averageMs,
    fastestMs: _int(json['fastestMs']) ?? averageMs,
    slowestMs: _int(json['slowestMs']) ?? averageMs,
    firstMs: _int(json['firstMs']) ?? averageMs,
    pendingMs: _int(json['pendingMs']),
  );
}

String _customerName(Map<String, dynamic> json) {
  bool generic(String? v) =>
      v == null ||
      v.trim().isEmpty ||
      RegExp(
        r'^(customer|unknown( customer)?|visitor|guest)$',
        caseSensitive: false,
      ).hasMatch(v.trim());
  final named = _string(json['customerName']);
  if (!generic(named)) return named!;
  // Linked customer profile name heals a generic platform row.
  final linked = _string(_map(_map(json['customerSummary'])['customer'])['name']);
  if (!generic(linked)) return linked!;
  final phone = _string(json['customerPhone']);
  if (phone != null && phone.isNotEmpty) return phone;
  return named ?? '';
}

InboxMessage messageFromJson(Map<String, dynamic> json) {
  final direction = (_string(json['direction']) ?? '').toUpperCase();
  // Rich content: top-level on realtime, inside metadata on REST
  // (web normalizeMessage parity) — reading only top-level made
  // voice duration 0s and dropped REST attachments.
  final metadata = _map(json['metadata']);
  final attachment = _map(json['attachment'] ?? metadata['attachment']);
  final attachmentKind = _string(attachment['kind']);
  // ALL attachments (Lane C): singular `attachment` merged with
  // plural `attachments[]` when a channel sends several on one
  // message; deduped by kind+url so the singular copy of the
  // first plural entry never renders twice.
  final attachments = messageAttachments(json, metadata);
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
    // Truthful (web parity): QUEUED = provider has NOT accepted
    // yet -> sending clock, never a tick. Only SENT (or a provider
    // id) is sent; DELIVERED/READ get their own states. Unknown
    // status stays sending, never fake success (Boss round-5).
    status: switch (status) {
      'SEEN' || 'READ' => InboxMessageStatus.seen,
      'DELIVERED' => InboxMessageStatus.delivered,
      'FAILED' => InboxMessageStatus.failed,
      'SENT' => InboxMessageStatus.sent,
      _ =>
        (_string(json['externalMessageId']) ??
                    _string(metadata['externalMessageId'])) !=
                null
            ? InboxMessageStatus.sent
            : InboxMessageStatus.sending,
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
    attachmentName: _string(attachment['name']),
    attachmentMimeType: _string(attachment['mimeType']),
    attachmentSizeBytes: _int(attachment['sizeBytes']),
    catalogProducts: _catalogProducts(json),
    clientMessageId:
        _string(json['clientMessageId']) ??
        _string(metadata['clientMessageId']),
    deleted: deleted,
    lastError: _string(json['lastError']) ?? _string(metadata['lastError']),
    attachments: attachments,
  );
}

/// Every attachment on a wire message: `attachments[]` (top-level
/// or metadata) plus the singular `attachment`, deduped by
/// kind+url, order preserved. Entries without a URL are dropped
/// (nothing renderable); unknown kinds are KEPT so the bubble can
/// show a labelled row instead of silently losing the content.
List<InboxAttachment> messageAttachments(
  Map<String, dynamic> json,
  Map<String, dynamic> metadata,
) {
  final seen = <String>{};
  final out = <InboxAttachment>[];
  void add(Map<String, dynamic> raw) {
    final url = _string(raw['url']) ?? _string(raw['mediaUrl']);
    if (url == null || url.isEmpty) return;
    final stickerId = _string(raw['stickerId']);
    final kind = stickerId != null
        ? 'sticker'
        : _string(raw['kind']) ?? _string(raw['type']) ?? 'file';
    // One like once: singular/plural copies may differ in kind
    // (image vs sticker) — dedupe by stickerId, else by URL.
    if (!seen.add(stickerId != null ? 'sticker:$stickerId' : url)) return;
    out.add(
      InboxAttachment(
        kind: kind,
        url: url,
        name: _string(raw['name']) ?? _string(raw['filename']),
        mimeType: _string(raw['mimeType']) ?? _string(raw['mime']),
        sizeBytes: _int(raw['sizeBytes']) ?? _int(raw['size']),
        durationSeconds: _int(raw['durationSeconds']) ?? _int(raw['duration']),
        mediaId: _string(raw['mediaId']),
        stickerId: stickerId,
      ),
    );
  }

  final plural = json['attachments'] ?? metadata['attachments'];
  if (plural is List) {
    for (final entry in plural) {
      if (entry is Map) add(_map(entry));
    }
  }
  add(_map(json['attachment'] ?? metadata['attachment']));
  return out;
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
  bool matches(InboxMessage m) =>
      m.id == incoming.id ||
      (incoming.clientMessageId != null &&
          m.clientMessageId == incoming.clientMessageId);
  final index = messages.indexWhere(matches);
  if (index == -1) return <InboxMessage>[...messages, incoming];
  // Collapse EVERY matching row, not just the first: socket+HTTP
  // races can leave two optimistic/server copies, and replacing
  // only one kept a duplicate bubble forever.
  final next = <InboxMessage>[
    for (var i = 0; i < messages.length; i++)
      if (i == index || !matches(messages[i])) messages[i],
  ];
  final keptIndex = next.indexWhere(matches);
  // Status precedence: a stale QUEUED copy must never shadow a
  // settled state, and a local FAILED (90s stuck guess) must
  // never shadow a later server SENT/DELIVERED/SEEN — failed
  // ranks below sent, so server truth heals it, while a FAILED
  // patch still replaces sending and never downgrades
  // delivered/seen.
  int rank(InboxMessageStatus s) => switch (s) {
    InboxMessageStatus.sending => 0,
    InboxMessageStatus.failed => 1,
    InboxMessageStatus.sent => 2,
    InboxMessageStatus.delivered => 3,
    InboxMessageStatus.seen => 4,
  };
  // Status precedence is judged against the furthest-settled
  // copy among all matches, so collapsing never downgrades.
  var existing = messages[index];
  for (final m in messages) {
    if (matches(m) && rank(m.status) > rank(existing.status)) existing = m;
  }
  next[keptIndex] = rank(incoming.status) >= rank(existing.status)
      ? incoming
      : incoming.copyWith(
          status: existing.status,
          lastError: existing.lastError,
        );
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
          (m.status == InboxMessageStatus.sent ||
              m.status == InboxMessageStatus.delivered) &&
          m.createdAt != null &&
          !m.createdAt!.isAfter(at))
        m.copyWith(status: InboxMessageStatus.seen)
      else
        m,
  ];
}

/// Patch one message's reactions/body/deleted/status from a
/// thin event. Status is forward-only (same precedence as
/// [applyMessageDelta]): a stale SENT patch never downgrades
/// DELIVERED/SEEN, a FAILED patch never downgrades them either.
/// Returns the SAME list instance when no row matches (settle
/// patch beat the send ack, optimistic row still has its local
/// id) so the caller can heal with a thread refetch instead of
/// silently dropping the tick update.
List<InboxMessage> applyMessagePatch(
  List<InboxMessage> messages, {
  required String messageId,
  List<String>? reactions,
  String? body,
  bool? deleted,
  InboxMessageStatus? status,
  String? lastError,
}) {
  if (!messages.any((m) => m.id == messageId)) return messages;
  int rank(InboxMessageStatus s) => switch (s) {
    InboxMessageStatus.sending => 0,
    InboxMessageStatus.failed => 1,
    InboxMessageStatus.sent => 2,
    InboxMessageStatus.delivered => 3,
    InboxMessageStatus.seen => 4,
  };
  return <InboxMessage>[
    for (final m in messages)
      if (m.id == messageId)
        m.copyWith(
          reactions: reactions ?? m.reactions,
          body: body ?? m.body,
          deleted: deleted ?? m.deleted,
          status: status != null && rank(status) >= rank(m.status)
              ? status
              : m.status,
          lastError: status != null && rank(status) >= rank(m.status)
              ? lastError
              : m.lastError,
        )
      else
        m,
  ];
}

/// Collapse duplicate rows for one clientMessageId (socket+HTTP
/// race duplicates created before the server lock): keep the
/// furthest-settled copy, preserve first-seen order.
List<InboxMessage> dedupeThreadMessages(List<InboxMessage> messages) {
  int rank(InboxMessageStatus s) => switch (s) {
    InboxMessageStatus.sending => 0,
    InboxMessageStatus.failed => 1,
    InboxMessageStatus.sent => 2,
    InboxMessageStatus.delivered => 3,
    InboxMessageStatus.seen => 4,
  };
  final out = <InboxMessage>[];
  final indexByKey = <String, int>{};
  for (final m in messages) {
    // Match on BOTH keys: a server row (id + cmid), its optimistic
    // copy (local id + cmid) and a cmid-less server copy (id only)
    // are one message — keying on only one left duplicates.
    final keys = <String>[
      if (m.clientMessageId != null && m.clientMessageId!.isNotEmpty)
        'cmid:${m.clientMessageId}',
      if (m.id.isNotEmpty) 'id:${m.id}',
    ];
    if (keys.isEmpty) {
      out.add(m);
      continue;
    }
    int? index;
    for (final key in keys) {
      index = indexByKey[key];
      if (index != null) break;
    }
    if (index == null) {
      index = out.length;
      out.add(m);
    } else if (rank(m.status) > rank(out[index].status)) {
      out[index] = m;
    }
    for (final key in keys) {
      indexByKey[key] = index;
    }
  }
  // Echo duplicate (Boss 2027-01-01 sent "1" once, pending Retry
  // + sent showed): staff copy (clientMessageId) + provider echo
  // copy (no client id), same body/kind within 3 min = one
  // message, keep furthest-settled. Two staff sends never merge.
  final result = <InboxMessage>[];
  for (final m in out) {
    final dupIndex = result.indexWhere((e) {
      if (m.fromCustomer || e.fromCustomer || m.isNote || e.isNote) {
        return false;
      }
      final staff = m.clientMessageId != null ? m : e;
      final echo = staff == m ? e : m;
      if (staff.clientMessageId == null || echo.clientMessageId != null) {
        return false;
      }
      if (m.body.trim() != e.body.trim()) return false;
      String kindOf(InboxMessage x) =>
          x.effectiveAttachments.firstOrNull?.normalizedKind ?? '';
      if (kindOf(m) != kindOf(e)) return false;
      final a = m.createdAt, b = e.createdAt;
      return a != null &&
          b != null &&
          a.difference(b).abs() <= const Duration(minutes: 3);
    });
    if (dupIndex == -1) {
      result.add(m);
    } else if (rank(m.status) > rank(result[dupIndex].status)) {
      result[dupIndex] = m.copyWith(status: m.status);
      // Keep staff identity (clientMessageId) on the winner.
      if (result[dupIndex].clientMessageId == null &&
          m.clientMessageId != null) {
        result[dupIndex] = m;
      }
    }
  }
  return result;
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
      if (i != index && rows[i].id != conversationId) rows[i],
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

List<InboxCatalogProduct> _catalogProducts(Map<String, dynamic> json) {
  final catalog = _map(json['catalog']);
  final products = catalog['products'];
  if (products is! List) return const <InboxCatalogProduct>[];
  return <InboxCatalogProduct>[
    for (final row in products)
      if (row is Map)
        InboxCatalogProduct(
          productId: _string(row['productId']) ?? '',
          name: _string(row['name']) ?? 'Product',
          price: _num(row['price']) ?? 0,
          variantName: _string(row['variantName']),
          imageUrl: _string(row['imageUrl']),
        ),
  ];
}

num? _num(Object? value) {
  if (value is num) return value;
  if (value is String) return num.tryParse(value);
  return null;
}

/// `GET /products` row -> picker option (admin product-search.ts).
InboxProduct productFromJson(Map<String, dynamic> json) {
  num priceOf(Map<dynamic, dynamic> row) =>
      _num(row['salePrice']) ??
      _num(row['effectivePrice']) ??
      _num(row['basePrice']) ??
      _num(row['price']) ??
      0;
  final variantsRaw = json['variants'];
  return InboxProduct(
    id: _string(json['id']) ?? '',
    name: _string(json['name']) ?? '',
    price: priceOf(json),
    sku: _string(json['sku']),
    barcode: _string(json['barcode']),
    variants: <InboxProductVariant>[
      if (variantsRaw is List)
        for (final row in variantsRaw)
          if (row is Map && _string(row['id']) != null)
            InboxProductVariant(
              id: _string(row['id'])!,
              name: _string(row['name']) ?? _string(row['sku']) ?? '',
              price: _num(row['salePrice']) ?? _num(row['price']) ?? 0,
              sku: _string(row['sku']),
            ),
    ],
  );
}

/// Staff-upload response -> attachment to send (admin
/// uploadInboxMedia normalisation: document -> file, kind fallback
/// from mime). Null when the response carries no URL.
InboxAttachment? attachmentFromUpload(
  Map<String, dynamic> json, {
  required String fallbackMimeType,
  required String fallbackName,
  required int fallbackSize,
  int? fallbackDurationSeconds,
}) {
  final url = _string(json['url']);
  if (url == null) return null;
  final mimeType = _string(json['mimeType']) ?? fallbackMimeType;
  final rawKind = _string(json['kind']);
  final kind = rawKind == 'document'
      ? 'file'
      : (rawKind ??
            (mimeType.startsWith('video/')
                ? 'video'
                : mimeType.startsWith('audio/')
                ? 'voice'
                : mimeType == 'application/pdf'
                ? 'file'
                : 'image'));
  return InboxAttachment(
    kind: kind,
    url: url,
    mimeType: mimeType,
    sizeBytes: _int(json['size']) ?? fallbackSize,
    durationSeconds: _int(json['durationSeconds']) ?? fallbackDurationSeconds,
    name: _string(json['filename']) ?? fallbackName,
    mediaId: _string(json['mediaId']),
  );
}

/// Backend customerSummary -> profile model. Null when the payload
/// carries no summary (list rows, unlinked customer).
InboxCustomerSummary? customerSummaryFromJson(Map<String, dynamic> json) {
  if (json.isEmpty) return null;
  final byStatusRaw = _map(json['byStatus']);
  final recentRaw = json['recentOrders'];
  final phonesRaw = json['phones'];
  final addressesRaw = json['addresses'];
  final namesRaw = json['names'];
  return InboxCustomerSummary(
    totalOrders: _int(json['totalOrders']),
    byStatus: <String, int>{
      for (final entry in byStatusRaw.entries)
        if ((_int(entry.value) ?? 0) > 0) entry.key: _int(entry.value)!,
    },
    successRatio: _num(json['successRatio'])?.toDouble(),
    totalSpent: _num(json['totalSpent']),
    address: _string(json['address']),
    phones: <String>[
      if (phonesRaw is List)
        for (final row in phonesRaw)
          if (row is Map && _string(row['phone']) != null)
            _string(row['phone'])!
          else if (row is String && row.isNotEmpty)
            row,
    ],
    addresses: <InboxSavedAddress>[
      if (addressesRaw is List)
        for (final row in addressesRaw)
          if (row is Map &&
              _string(row['id']) != null &&
              _string(row['addressLine']) != null)
            InboxSavedAddress(
              id: _string(row['id'])!,
              addressLine: _string(row['addressLine'])!,
              fullName: _string(row['fullName']),
              phone: _string(row['phone']),
              isDefault: row['isDefault'] == true,
            ),
    ],
    names: <String>[
      if (namesRaw is List)
        for (final row in namesRaw)
          if (row is String && row.trim().isNotEmpty) row.trim(),
    ],
    recentOrders: <InboxRecentOrder>[
      if (recentRaw is List)
        for (final row in recentRaw)
          if (row is Map && _string(row['id']) != null)
            InboxRecentOrder(
              id: _string(row['id'])!,
              label: _string(row['displayId']) ?? '#${_string(row['id'])}',
              status: _string(row['status']),
              total: _num(row['total']),
              createdAt: DateTime.tryParse(_string(row['createdAt']) ?? ''),
              dispatches: <InboxOrderDispatch>[
                if (row['dispatches'] is List)
                  for (final d in row['dispatches'] as List)
                    if (d is Map && _string(d['id']) != null)
                      InboxOrderDispatch(
                        id: _string(d['id'])!,
                        courier: _string(d['courier']) ?? '',
                        trackingCode: _string(d['trackingCode']),
                        trackingUrl: _string(d['trackingUrl']),
                        status: _string(d['status']),
                        courierStatus: _string(d['courierStatus']),
                        createdAt: DateTime.tryParse(
                          _string(d['createdAt']) ?? '',
                        ),
                      ),
              ],
            ),
    ],
  );
}

/// `{steadfast: {report: {...}|null, ...}, ...}` -> rows with data.
List<InboxCourierHistory> courierHistoryFromJson(Map<String, dynamic> json) {
  final rows = <InboxCourierHistory>[];
  for (final entry in json.entries) {
    final report = _map(_map(entry.value)['report']);
    if (report.isEmpty) continue;
    rows.add(
      InboxCourierHistory(
        courier: entry.key,
        success: _int(report['success']) ?? 0,
        cancel: _int(report['cancel']) ?? 0,
        total: _int(report['total']) ?? 0,
        successRatio: _num(report['successRatio'])?.toDouble(),
      ),
    );
  }
  rows.sort((a, b) => a.courier.compareTo(b.courier));
  return rows;
}

/// `POST /orders` body from a conversation (admin CreateOrderDialog
/// exact shape: channel WEBSITE vs MESSAGING, sourceSlug per
/// channel, COD, office note attribution). Nothing invented:
/// empty name/phone/address fields are omitted, never faked.
Map<String, dynamic> createOrderBody({
  required InboxConversation conversation,
  required List<InboxOrderLine> lines,
  required String name,
  required String phone,
  String address = '',
  String? addressId,
  bool deliverToOther = false,
  String recipientName = '',
  String recipientPhone = '',
  String recipientAddress = '',
  String? recipientAddressId,
  String? idempotencyKey,
  num shippingCharge = 0,
}) {
  final channel = InboxWire.channelValue(conversation.channel);
  final sourceSlug = switch (conversation.channel) {
    InboxChannel.messenger => 'facebook',
    InboxChannel.instagram => 'instagram',
    InboxChannel.whatsapp => 'whatsapp',
    InboxChannel.tiktok => 'tiktok',
    InboxChannel.website => null,
  };
  final entityName = conversation.accountName;
  // Delivery to someone else: customer stays the order identity,
  // recipient rides in shippingAddress (saved as an additional
  // address server-side, never linked as the customer's phone).
  final shipName = deliverToOther ? recipientName : name;
  final shipPhone = deliverToOther ? recipientPhone : phone;
  final shipAddress = deliverToOther ? recipientAddress : address;
  final shipAddressId = deliverToOther ? recipientAddressId : addressId;
  return <String, dynamic>{
    'idempotencyKey': ?idempotencyKey,
    if (conversation.customerId != null && conversation.customerId!.isNotEmpty)
      'customerId': conversation.customerId,
    'items': <Map<String, dynamic>>[
      for (final line in lines)
        <String, dynamic>{
          'productId': line.productId,
          'variantId': ?line.variantId,
          'quantity': line.quantity,
          'price': line.price,
        },
    ],
    'shippingCharge': shippingCharge,
    'discount': 0,
    'discountType': 'flat',
    'channel': conversation.channel == InboxChannel.website
        ? 'WEBSITE'
        : 'MESSAGING',
    if (entityName.isNotEmpty) 'channelEntity': entityName,
    'sourceSlug': ?sourceSlug,
    if (name.trim().isNotEmpty) 'guestName': name.trim(),
    if (phone.trim().isNotEmpty) 'guestPhone': phone.trim(),
    if (shipAddress.trim().isNotEmpty)
      'shippingAddress': <String, dynamic>{
        'address': shipAddress.trim(),
        if (shipName.trim().isNotEmpty) 'fullName': shipName.trim(),
        if (shipPhone.trim().isNotEmpty) 'phone': shipPhone.trim(),
        'addressId': ?shipAddressId,
      },
    'paymentOptionType': 'CASH_ON_DELIVERY',
    'officeNotes':
        'Created from Unified Inbox ($channel'
        '${entityName.isNotEmpty ? ' · $entityName' : ''})',
  };
}

/// Client-side mime guess for picked files (server allow-list +
/// magic bytes are the real gate; this only labels the part).
String mimeForFilename(String filename) {
  final ext = filename.toLowerCase().split('.').last;
  return switch (ext) {
    'jpg' || 'jpeg' => 'image/jpeg',
    'png' => 'image/png',
    'webp' => 'image/webp',
    'gif' => 'image/gif',
    'avif' => 'image/avif',
    'mp4' => 'video/mp4',
    'webm' => 'video/webm',
    'mov' => 'video/quicktime',
    'm4a' => 'audio/mp4',
    'mp3' => 'audio/mpeg',
    'ogg' => 'audio/ogg',
    'wav' => 'audio/wav',
    'pdf' => 'application/pdf',
    'doc' => 'application/msword',
    'docx' =>
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls' => 'application/vnd.ms-excel',
    'xlsx' =>
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt' => 'application/vnd.ms-powerpoint',
    'pptx' => 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'txt' => 'text/plain',
    'csv' => 'text/csv',
    _ => 'application/octet-stream',
  };
}
