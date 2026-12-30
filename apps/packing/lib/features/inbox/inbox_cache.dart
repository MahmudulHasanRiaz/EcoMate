/// Perceived-performance warm-up cache (Boss 2026-12-27): the
/// list paints from the last-known rows instantly on open, then
/// the server delta replaces them — skeleton only when truly
/// nothing is cached. Plain JSON file in app support (no new
/// dependency); tenant-scoped by org slug in the filename so
/// switching organization never paints another tenant's chats.
/// Cache is display-only: every action still goes to the server.
library;

import 'dart:convert';
import 'dart:io';

import 'package:path_provider/path_provider.dart';

import 'inbox_models.dart';

abstract final class InboxCache {
  static Future<File?> _file(String orgSlug) async {
    try {
      final dir = await getApplicationSupportDirectory();
      final safe = orgSlug.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
      return File('${dir.path}/inbox_list_$safe.json');
    } catch (_) {
      return null;
    }
  }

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
      tags: <String>[
        if (j['tags'] is List)
          for (final t in j['tags'] as List)
            if (t is String) t,
      ],
    );
  }

  static Future<List<InboxConversation>> loadList(String orgSlug) async {
    final file = await _file(orgSlug);
    if (file == null) return const <InboxConversation>[];
    try {
      if (!await file.exists()) return const <InboxConversation>[];
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! List) return const <InboxConversation>[];
      return decoded
          .map(_rowFromJson)
          .whereType<InboxConversation>()
          .toList(growable: false);
    } catch (_) {
      return const <InboxConversation>[];
    }
  }

  static Future<void> saveList(
    String orgSlug,
    List<InboxConversation> rows,
  ) async {
    final file = await _file(orgSlug);
    if (file == null) return;
    try {
      await file.writeAsString(
        jsonEncode(rows.take(60).map(_rowJson).toList()),
        flush: false,
      );
    } catch (_) {
      // Cache is best-effort; never block the real list on it.
    }
  }
}
