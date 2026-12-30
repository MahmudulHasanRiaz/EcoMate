/// Durable EcoChat send outbox (Boss 2026-12-30: leaving the app
/// showed offline and the send stopped).
///
/// Root cause it fixes: an inbox send lived only in memory — the
/// optimistic bubble plus one socket/HTTP race. Backgrounding the
/// app froze/killed the process, the race timed out or never
/// completed, and nothing retried on return. Messenger/Telegram
/// never lose a tapped send: it is persisted first, then delivered
/// with retries until the server acks.
///
/// Every send (text, note, attachment, voice/photo upload) is
/// written here BEFORE the first attempt, keyed by the same
/// clientMessageId the server dedupes on, so any retry — after
/// backgrounding, process death, reconnect or relaunch — is
/// idempotent and can never double-send. Upload bytes are copied
/// into app support so a voice/photo survives process death too.
/// Entries are org-scoped: switching organization never sends one
/// tenant's message under another tenant's session. An entry is
/// deleted only on server ack (or a terminal rejection the user
/// sees as a failed bubble).
library;

import 'dart:convert';
import 'dart:io';

import 'package:path_provider/path_provider.dart';

import '../../core/api/api_exceptions.dart';
import '../../core/utils/logger.dart';

/// One not-yet-acked send. [attachment] is the already-uploaded
/// attachment JSON; when null and [uploadFilePath] is set, the
/// upload leg still has to run before the send leg.
class PendingInboxSend {
  const PendingInboxSend({
    required this.orgKey,
    required this.conversationId,
    required this.clientMessageId,
    required this.body,
    this.internalNote = false,
    this.replyToMessageId,
    this.attachment,
    this.uploadFilePath,
    this.uploadFilename,
    this.uploadMimeType,
    this.uploadDurationSeconds,
    required this.createdAtMs,
    this.attempts = 0,
  });

  final String orgKey;
  final String conversationId;
  final String clientMessageId;
  final String body;
  final bool internalNote;
  final String? replyToMessageId;
  final Map<String, dynamic>? attachment;
  final String? uploadFilePath;
  final String? uploadFilename;
  final String? uploadMimeType;
  final int? uploadDurationSeconds;
  final int createdAtMs;
  final int attempts;

  bool get needsUpload => attachment == null && uploadFilePath != null;

  PendingInboxSend copyWith({
    Map<String, dynamic>? attachment,
    int? attempts,
  }) => PendingInboxSend(
    orgKey: orgKey,
    conversationId: conversationId,
    clientMessageId: clientMessageId,
    body: body,
    internalNote: internalNote,
    replyToMessageId: replyToMessageId,
    attachment: attachment ?? this.attachment,
    uploadFilePath: uploadFilePath,
    uploadFilename: uploadFilename,
    uploadMimeType: uploadMimeType,
    uploadDurationSeconds: uploadDurationSeconds,
    createdAtMs: createdAtMs,
    attempts: attempts ?? this.attempts,
  );

  Map<String, dynamic> toJson() => <String, dynamic>{
    'orgKey': orgKey,
    'conversationId': conversationId,
    'clientMessageId': clientMessageId,
    'body': body,
    'internalNote': internalNote,
    'replyToMessageId': ?replyToMessageId,
    'attachment': ?attachment,
    'uploadFilePath': ?uploadFilePath,
    'uploadFilename': ?uploadFilename,
    'uploadMimeType': ?uploadMimeType,
    'uploadDurationSeconds': ?uploadDurationSeconds,
    'createdAtMs': createdAtMs,
    'attempts': attempts,
  };

  static PendingInboxSend? fromJson(Map<String, dynamic> json) {
    String? str(String key) => json[key] is String ? json[key] as String : null;
    final orgKey = str('orgKey');
    final conversationId = str('conversationId');
    final clientMessageId = str('clientMessageId');
    if (orgKey == null ||
        orgKey.isEmpty ||
        conversationId == null ||
        conversationId.isEmpty ||
        clientMessageId == null ||
        clientMessageId.isEmpty) {
      return null;
    }
    final attachmentRaw = json['attachment'];
    return PendingInboxSend(
      orgKey: orgKey,
      conversationId: conversationId,
      clientMessageId: clientMessageId,
      body: str('body') ?? '',
      internalNote: json['internalNote'] == true,
      replyToMessageId: str('replyToMessageId'),
      attachment: attachmentRaw is Map
          ? attachmentRaw.map((k, v) => MapEntry('$k', v))
          : null,
      uploadFilePath: str('uploadFilePath'),
      uploadFilename: str('uploadFilename'),
      uploadMimeType: str('uploadMimeType'),
      uploadDurationSeconds: json['uploadDurationSeconds'] is num
          ? (json['uploadDurationSeconds'] as num).toInt()
          : null,
      createdAtMs: json['createdAtMs'] is num
          ? (json['createdAtMs'] as num).toInt()
          : 0,
      attempts: json['attempts'] is num ? (json['attempts'] as num).toInt() : 0,
    );
  }
}

/// Retryable = the server may not have received it, or asked us to
/// slow down: offline/timeout, 408, 429, any 5xx, and unknown
/// transport errors. Terminal = the server judged the message
/// itself (400/403/404/409/422): retrying the identical payload
/// would fail identically, so the bubble shows failed + tap-retry.
/// 401 is retryable-but-parked by the caller backoff: after
/// re-login the same idempotent send can still land.
bool isRetryableInboxSendError(Object error) {
  if (error is OfflineException || error is ServerException) return true;
  if (error is ApiException) {
    final code = error.statusCode;
    if (error.isTimeout) return true;
    if (code == null) return true;
    return code == 401 || code == 408 || code == 429 || code >= 500;
  }
  // Socket/format/unknown transport failures: assume not received.
  return true;
}

/// Backoff between automatic attempts while the app process is
/// alive (foreground or short-lived dataSync foreground service).
/// Capped — after the schedule the entry stays persisted and the
/// next resume / reconnect / connectivity regain / relaunch
/// retries it, instead of a battery-burning permanent loop.
Duration inboxSendBackoff(int attempt) {
  const schedule = <int>[2, 5, 10, 20, 40, 60];
  final index = attempt < 0
      ? 0
      : attempt >= schedule.length
      ? schedule.length - 1
      : attempt;
  return Duration(seconds: schedule[index]);
}

/// Automatic attempts per activation (send tap / resume /
/// reconnect). After this many, wait for the next activation.
const int inboxSendMaxAutoAttempts = 6;

/// File-backed store: one JSON file per org in app support,
/// written atomically (tmp + rename) so process death mid-write
/// cannot corrupt the queue.
class InboxSendOutbox {
  InboxSendOutbox({Future<Directory> Function()? directoryProvider})
    : _directoryProvider = directoryProvider ?? getApplicationSupportDirectory;

  final Future<Directory> Function() _directoryProvider;

  // Serialises read-modify-write cycles inside this process.
  Future<void> _chain = Future<void>.value();

  Future<T> _locked<T>(Future<T> Function() body) {
    final run = _chain.then((_) => body());
    _chain = run.then((_) {}, onError: (_) {});
    return run;
  }

  Future<File> _file(String orgKey) async {
    final dir = await _directoryProvider();
    final safe = orgKey.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
    return File('${dir.path}/inbox_outbox_$safe.json');
  }

  Future<List<PendingInboxSend>> load(String orgKey) async {
    if (orgKey.isEmpty) return const <PendingInboxSend>[];
    try {
      final file = await _file(orgKey);
      if (!await file.exists()) return const <PendingInboxSend>[];
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! List) return const <PendingInboxSend>[];
      final rows = decoded
          .whereType<Map>()
          .map(
            (row) =>
                PendingInboxSend.fromJson(row.map((k, v) => MapEntry('$k', v))),
          )
          .whereType<PendingInboxSend>()
          .where((entry) => entry.orgKey == orgKey)
          .toList();
      // Oldest first; file order breaks createdAt ties so a
      // replaced entry keeps its place in the send order.
      final indexed = rows.asMap().entries.toList()
        ..sort((a, b) {
          final byTime = a.value.createdAtMs.compareTo(b.value.createdAtMs);
          return byTime != 0 ? byTime : a.key.compareTo(b.key);
        });
      return indexed.map((e) => e.value).toList();
    } catch (error) {
      Logger.error('InboxOutbox', 'load failed', error);
      return const <PendingInboxSend>[];
    }
  }

  Future<void> _save(String orgKey, List<PendingInboxSend> rows) async {
    final file = await _file(orgKey);
    final tmp = File('${file.path}.tmp');
    await tmp.writeAsString(
      jsonEncode(rows.map((row) => row.toJson()).toList()),
      flush: true,
    );
    await tmp.rename(file.path);
  }

  /// Insert or replace by clientMessageId (attempts/attachment
  /// updates ride the same row).
  Future<void> upsert(PendingInboxSend entry) => _locked(() async {
    if (entry.orgKey.isEmpty) return;
    try {
      final rows = await load(entry.orgKey);
      final index = rows.indexWhere(
        (row) => row.clientMessageId == entry.clientMessageId,
      );
      final next = List<PendingInboxSend>.of(rows);
      if (index >= 0) {
        next[index] = entry; // replace in place: send order kept
      } else {
        next.add(entry);
      }
      await _save(entry.orgKey, next);
    } catch (error) {
      Logger.error('InboxOutbox', 'upsert failed', error);
    }
  });

  Future<void> remove(String orgKey, String clientMessageId) =>
      _locked(() async {
        if (orgKey.isEmpty) return;
        try {
          final rows = await load(orgKey);
          await _save(orgKey, <PendingInboxSend>[
            for (final row in rows)
              if (row.clientMessageId != clientMessageId) row,
          ]);
        } catch (error) {
          Logger.error('InboxOutbox', 'remove failed', error);
        }
      });

  /// Copy upload bytes into app support so they survive process
  /// death. Returns the stored path, or null when storage failed
  /// (caller still attempts the upload from memory).
  Future<String?> saveUploadBytes(
    String clientMessageId,
    String filename,
    List<int> bytes,
  ) async {
    try {
      final dir = await _directoryProvider();
      final mediaDir = Directory('${dir.path}/inbox_outbox_media');
      await mediaDir.create(recursive: true);
      final safeName = filename.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
      final file = File('${mediaDir.path}/$clientMessageId-$safeName');
      await file.writeAsBytes(bytes, flush: true);
      return file.path;
    } catch (error) {
      Logger.error('InboxOutbox', 'save upload bytes failed', error);
      return null;
    }
  }

  Future<void> deleteUploadFile(String? path) async {
    if (path == null || path.isEmpty) return;
    try {
      final file = File(path);
      if (await file.exists()) await file.delete();
    } catch (_) {
      // Best-effort cleanup; a leftover file is harmless.
    }
  }
}
