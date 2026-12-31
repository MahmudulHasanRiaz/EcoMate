/// Messenger-grade offline cache (Boss 2027-01-01): everything
/// already loaded paints instantly from disk — conversation
/// list, overview counts, opened threads (messages + media
/// URLs), customer identity — then the server delta replaces
/// it in place. Slow/flaky network never blanks loaded content.
///
/// Storage is the shared Drift/SQLite database
/// (`CachedQueues`, tenant-partitioned by organization id) via
/// the registered [QueueCache]; the pre-SQLite JSON list file
/// is still read once as a migration fallback. Web has no
/// SQLite file: the in-memory cache keeps the session warm and
/// the stale banner stays honest. Cache is display-only:
/// every action still goes to the server, and sign-out/org
/// switch can never paint another tenant (key = org id).
library;

import 'dart:convert';
import 'dart:io';

import 'package:get_it/get_it.dart';
import 'package:path_provider/path_provider.dart';

import '../../core/storage/queue_cache.dart';
import 'inbox_models.dart';
import 'inbox_repository.dart';

abstract final class InboxCache {
  static const String _listKey = 'inbox:list:v2';
  static const String _overviewKey = 'inbox:overview:v2';
  static String _threadKey(String conversationId) =>
      'inbox:thread:v2:$conversationId';
  static String _identityKey(String conversationId) =>
      'inbox:identity:v2:$conversationId';

  /// Thread payloads kept per conversation (newest messages).
  static const int maxCachedMessages = 120;

  static QueueCache? get _store =>
      GetIt.instance.isRegistered<QueueCache>()
          ? GetIt.instance<QueueCache>()
          : null;

  static Future<String?> _read(String orgKey, String key) async {
    if (orgKey.isEmpty) return null;
    try {
      return (await _store?.read(orgKey, key))?.payload;
    } catch (_) {
      return null;
    }
  }

  static Future<void> _write(String orgKey, String key, Object? json) async {
    if (orgKey.isEmpty) return;
    try {
      await _store?.write(orgKey, key, jsonEncode(json));
    } catch (_) {
      // Cache is best-effort; never block the real data on it.
    }
  }

  // ---- Conversation list ---------------------------------------------

  static Map<String, dynamic> _rowJson(InboxConversation c) =>
      <String, dynamic>{
        'id': c.id,
        'customerName': c.customerName,
        'channel': c.channel.name,
        'preview': c.preview,
        'waitingMinutes': c.waitingMinutes,
        'unread': c.unread,
        'assigneeName': c.assigneeName,
        'assigneeId': c.assigneeId,
        'assigneeEmail': c.assigneeEmail,
        'assigneeImageUrl': c.assigneeImageUrl,
        'messagingWindow': c.messagingWindow,
        'lastInboundAt': c.lastInboundAt?.toIso8601String(),
        'priority': c.priority.name,
        'resolved': c.resolved,
        'status': c.status,
        'accountName': c.accountName,
        'lastMessageAt': c.lastMessageAt?.toIso8601String(),
        'entityName': c.entityName,
        'entityUsername': c.entityUsername,
        'entityPhone': c.entityPhone,
        'phone': c.phone,
        'avatarUrl': c.avatarUrl,
        'customerProfilePictureUrl': c.customerProfilePictureUrl,
        'customerAvatarSeed': c.customerAvatarSeed,
        'customerReadThroughAt': c.customerReadThroughAt,
        'customerId': c.customerId,
        'tags': c.tags,
      };

  static InboxConversation? _rowFromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.map((k, v) => MapEntry('$k', v));
    String str(String k) => j[k] is String ? j[k] as String : '';
    int integer(String k) => j[k] is num ? (j[k] as num).toInt() : 0;
    if (str('id').isEmpty) return null;
    return InboxConversation(
      id: str('id'),
      customerName: str('customerName'),
      channel: InboxChannel.values.firstWhere(
        (c) => c.name == str('channel'),
        orElse: () => InboxChannel.messenger,
      ),
      preview: str('preview'),
      waitingMinutes: integer('waitingMinutes'),
      unread: integer('unread'),
      assigneeName: j['assigneeName'] as String?,
      assigneeId: j['assigneeId'] as String?,
      assigneeEmail: j['assigneeEmail'] as String?,
      assigneeImageUrl: j['assigneeImageUrl'] as String?,
      messagingWindow: str('messagingWindow').isEmpty
          ? 'none'
          : str('messagingWindow'),
      lastInboundAt: DateTime.tryParse(str('lastInboundAt')),
      priority: InboxPriority.values.firstWhere(
        (p) => p.name == str('priority'),
        orElse: () => InboxPriority.normal,
      ),
      resolved: j['resolved'] == true,
      status: str('status').isEmpty ? 'OPEN' : str('status'),
      accountName: str('accountName'),
      lastMessageAt: DateTime.tryParse(str('lastMessageAt')),
      entityName: str('entityName'),
      entityUsername: str('entityUsername'),
      entityPhone: str('entityPhone'),
      phone: str('phone'),
      avatarUrl: j['avatarUrl'] as String?,
      customerProfilePictureUrl: j['customerProfilePictureUrl'] as String?,
      customerAvatarSeed: j['customerAvatarSeed'] as String?,
      customerReadThroughAt: j['customerReadThroughAt'] as String?,
      customerId: j['customerId'] as String?,
      tags: <String>[
        if (j['tags'] is List)
          for (final t in j['tags'] as List)
            if (t is String) t,
      ],
    );
  }

  static List<InboxConversation> _rowsFrom(Object? decoded) =>
      decoded is List
          ? decoded
                .map(_rowFromJson)
                .whereType<InboxConversation>()
                .toList(growable: false)
          : const <InboxConversation>[];

  /// [orgKey] = organization id (SQLite partition);
  /// [orgSlug] only for the legacy JSON-file fallback read.
  static Future<List<InboxConversation>> loadList(
    String orgKey, {
    String orgSlug = '',
  }) async {
    final payload = await _read(orgKey, _listKey);
    if (payload != null) {
      try {
        final rows = _rowsFrom(jsonDecode(payload));
        if (rows.isNotEmpty) return rows;
      } catch (_) {}
    }
    // One-time migration: pre-SQLite builds cached the list as
    // a JSON file named by slug.
    if (orgSlug.isEmpty) return const <InboxConversation>[];
    try {
      final dir = await getApplicationSupportDirectory();
      final safe = orgSlug.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
      final file = File('${dir.path}/inbox_list_$safe.json');
      if (!await file.exists()) return const <InboxConversation>[];
      return _rowsFrom(jsonDecode(await file.readAsString()));
    } catch (_) {
      return const <InboxConversation>[];
    }
  }

  static Future<void> saveList(
    String orgKey,
    List<InboxConversation> rows,
  ) => _write(
    orgKey,
    _listKey,
    rows.take(120).map(_rowJson).toList(growable: false),
  );

  // ---- Overview counts -------------------------------------------------

  static Future<InboxOverviewCounts?> loadOverview(String orgKey) async {
    final payload = await _read(orgKey, _overviewKey);
    if (payload == null) return null;
    try {
      final j = jsonDecode(payload);
      if (j is! Map) return null;
      final queues = <InboxFolder, int>{};
      final rawQueues = j['queues'];
      if (rawQueues is Map) {
        for (final folder in InboxFolder.values) {
          final value = rawQueues[folder.name];
          if (value is num) queues[folder] = value.toInt();
        }
      }
      final byChannel = <InboxChannel, int>{};
      final rawChannels = j['byChannel'];
      if (rawChannels is Map) {
        for (final channel in InboxChannel.values) {
          final value = rawChannels[channel.name];
          if (value is num) byChannel[channel] = value.toInt();
        }
      }
      return queues.isEmpty
          ? null
          : InboxOverviewCounts(queues, byChannel: byChannel);
    } catch (_) {
      return null;
    }
  }

  static Future<void> saveOverview(
    String orgKey,
    InboxOverviewCounts counts,
  ) => _write(orgKey, _overviewKey, <String, dynamic>{
    'queues': <String, int>{
      for (final e in counts.queues.entries) e.key.name: e.value,
    },
    'byChannel': <String, int>{
      for (final e in counts.byChannel.entries) e.key.name: e.value,
    },
  });

  // ---- Threads -----------------------------------------------------------

  static Map<String, dynamic> _messageJson(InboxMessage m) =>
      <String, dynamic>{
        'id': m.id,
        'conversationId': m.conversationId,
        'body': m.body,
        'fromCustomer': m.fromCustomer,
        'timeLabel': m.timeLabel,
        'status': m.status.name,
        'quote': m.quote,
        'reactions': m.reactions,
        'isVoice': m.isVoice,
        'voiceSeconds': m.voiceSeconds,
        'isImage': m.isImage,
        'clientMessageId': m.clientMessageId,
        'createdAt': m.createdAt?.toIso8601String(),
        'isNote': m.isNote,
        'attachmentUrl': m.attachmentUrl,
        'attachmentKind': m.attachmentKind,
        'deleted': m.deleted,
        'replyToMessageId': m.replyToMessageId,
        'attachmentName': m.attachmentName,
        'attachmentMimeType': m.attachmentMimeType,
        'attachmentSizeBytes': m.attachmentSizeBytes,
        'lastError': m.lastError,
        'attachments': m.attachments.map((a) => a.toJson()).toList(),
        'catalogProducts': <Map<String, dynamic>>[
          for (final p in m.catalogProducts)
            <String, dynamic>{
              'productId': p.productId,
              'name': p.name,
              'price': p.price,
              'variantName': p.variantName,
              'imageUrl': p.imageUrl,
            },
        ],
      };

  static InboxMessage? _messageFromJson(Object? raw) {
    if (raw is! Map) return null;
    final j = raw.map((k, v) => MapEntry('$k', v));
    String str(String k) => j[k] is String ? j[k] as String : '';
    if (str('id').isEmpty || str('conversationId').isEmpty) return null;
    return InboxMessage(
      id: str('id'),
      conversationId: str('conversationId'),
      body: str('body'),
      fromCustomer: j['fromCustomer'] == true,
      timeLabel: str('timeLabel'),
      status: InboxMessageStatus.values.firstWhere(
        (s) => s.name == str('status'),
        orElse: () => InboxMessageStatus.sent,
      ),
      quote: j['quote'] as String?,
      reactions: <String>[
        if (j['reactions'] is List)
          for (final r in j['reactions'] as List)
            if (r is String) r,
      ],
      isVoice: j['isVoice'] == true,
      voiceSeconds: j['voiceSeconds'] is num
          ? (j['voiceSeconds'] as num).toInt()
          : 0,
      isImage: j['isImage'] == true,
      clientMessageId: j['clientMessageId'] as String?,
      createdAt: DateTime.tryParse(str('createdAt')),
      isNote: j['isNote'] == true,
      attachmentUrl: j['attachmentUrl'] as String?,
      attachmentKind: j['attachmentKind'] as String?,
      deleted: j['deleted'] == true,
      replyToMessageId: j['replyToMessageId'] as String?,
      attachmentName: j['attachmentName'] as String?,
      attachmentMimeType: j['attachmentMimeType'] as String?,
      attachmentSizeBytes: j['attachmentSizeBytes'] is num
          ? (j['attachmentSizeBytes'] as num).toInt()
          : null,
      lastError: j['lastError'] as String?,
      attachments: <InboxAttachment>[
        if (j['attachments'] is List)
          for (final a in j['attachments'] as List)
            if (a is Map)
              InboxAttachment(
                kind: '${a['kind'] ?? 'file'}',
                url: '${a['url'] ?? ''}',
                mimeType: a['mimeType'] as String?,
                sizeBytes: a['sizeBytes'] is num
                    ? (a['sizeBytes'] as num).toInt()
                    : null,
                durationSeconds: a['durationSeconds'] is num
                    ? (a['durationSeconds'] as num).toInt()
                    : null,
                name: a['name'] as String?,
                mediaId: a['mediaId'] as String?,
                stickerId: a['stickerId'] as String?,
              ),
      ],
      catalogProducts: <InboxCatalogProduct>[
        if (j['catalogProducts'] is List)
          for (final p in j['catalogProducts'] as List)
            if (p is Map)
              InboxCatalogProduct(
                productId: '${p['productId'] ?? ''}',
                name: '${p['name'] ?? ''}',
                price: p['price'] is num ? p['price'] as num : 0,
                variantName: p['variantName'] as String?,
                imageUrl: p['imageUrl'] as String?,
              ),
      ],
    );
  }

  /// Pure encode/decode pair (unit-tested): newest
  /// [maxCachedMessages] messages, order preserved.
  static String encodeThread(List<InboxMessage> messages) {
    final tail = messages.length <= maxCachedMessages
        ? messages
        : messages.sublist(messages.length - maxCachedMessages);
    return jsonEncode(tail.map(_messageJson).toList(growable: false));
  }

  static List<InboxMessage> decodeThread(String payload) {
    try {
      final decoded = jsonDecode(payload);
      if (decoded is! List) return const <InboxMessage>[];
      return decoded
          .map(_messageFromJson)
          .whereType<InboxMessage>()
          .toList(growable: false);
    } catch (_) {
      return const <InboxMessage>[];
    }
  }

  static Future<List<InboxMessage>> loadThread(
    String orgKey,
    String conversationId,
  ) async {
    final payload = await _read(orgKey, _threadKey(conversationId));
    return payload == null
        ? const <InboxMessage>[]
        : decodeThread(payload);
  }

  static Future<void> saveThread(
    String orgKey,
    String conversationId,
    List<InboxMessage> messages,
  ) async {
    if (orgKey.isEmpty || messages.isEmpty) return;
    try {
      await _store?.write(
        orgKey,
        _threadKey(conversationId),
        encodeThread(messages),
      );
    } catch (_) {}
  }

  // ---- Customer identity (profile panel) -------------------------------

  static Future<Map<String, dynamic>?> loadIdentity(
    String orgKey,
    String conversationId,
  ) async {
    final payload = await _read(orgKey, _identityKey(conversationId));
    if (payload == null) return null;
    try {
      final decoded = jsonDecode(payload);
      return decoded is Map
          ? decoded.map((k, v) => MapEntry('$k', v))
          : null;
    } catch (_) {
      return null;
    }
  }

  static Future<void> saveIdentity(
    String orgKey,
    String conversationId,
    Map<String, dynamic> json,
  ) => _write(orgKey, _identityKey(conversationId), json);
}
