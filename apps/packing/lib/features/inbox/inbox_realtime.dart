/// Inbox realtime client: ONE Socket.IO connection to the tenant
/// gateway `/inbox` namespace (`/api/socket.io` path, websocket
/// only), mirroring the admin client
/// (`apps/admin/src/features/inbox/api.ts`):
///
/// - Fresh 60 s ticket from `POST /api/inbox/realtime-ticket` on
///   every connect/reconnect via the auth callback.
/// - Events: `inbox.message|updated|typing|presence|read|reaction|
///   message-updated|viewer-request|viewer-evicted`, deduped by
///   event id (admin keeps the same 500-id window).
/// - Send: `message:send` with ack (3 s); ANY failure returns null
///   and the caller falls back to HTTP with the same
///   clientMessageId (idempotent server-side, no double-send).
/// - Thread room: `conversation:join` / `conversation:leave`,
///   `typing`, `read`, `presence:heartbeat` emits.
library;

import 'dart:async';

import 'package:socket_io_client/socket_io_client.dart' as io;

import '../../core/utils/logger.dart';
import 'inbox_models.dart';
import 'inbox_repository.dart';

/// One normalized realtime event. Patch fields stay null when the
/// event did not carry them, so a thin event never wipes state.
class InboxRealtimeEvent {
  const InboxRealtimeEvent({
    required this.name,
    this.conversationId,
    this.message,
    this.messageId,
    this.reactions,
    this.body,
    this.deleted,
    this.typing,
    this.readThrough,
    this.actor,
    this.status,
    this.lastError,
  });

  final String name;
  final String? conversationId;
  final InboxMessage? message;
  final String? messageId;
  final List<String>? reactions;
  final String? body;
  final bool? deleted;
  final bool? typing;
  final String? readThrough;

  /// 'admin' | 'visitor' when reported.
  final String? actor;

  /// Delivery status from a thin message-updated patch.
  final InboxMessageStatus? status;
  final String? lastError;
}

const List<String> inboxRealtimeEventNames = <String>[
  'inbox.message',
  'inbox.updated',
  'inbox.typing',
  'inbox.presence',
  'inbox.read',
  'inbox.reaction',
  'inbox.message-updated',
  'inbox.viewer-request',
  'inbox.viewer-evicted',
];

/// Normalize one raw socket payload. Pure; unit-tested. Malformed
/// payloads yield an event with null fields, never a throw.
InboxRealtimeEvent normalizeInboxEvent(String name, Object? payload) {
  final data = payload is Map
      ? payload.map((key, value) => MapEntry('$key', value))
      : const <String, dynamic>{};
  final messageRaw = data['message'];
  final message = messageRaw is Map
      ? messageFromJson(messageRaw.map((k, v) => MapEntry('$k', v)))
      : null;
  List<String>? reactions;
  final reactionsRaw = data['reactions'];
  if (reactionsRaw is List) {
    reactions = <String>[
      for (final entry in reactionsRaw)
        if (entry is Map && entry['emoji'] is String) entry['emoji'] as String,
    ];
  } else if (message != null &&
      messageRaw is Map &&
      messageRaw['reactions'] is List) {
    reactions = message.reactions;
  }
  return InboxRealtimeEvent(
    name: name,
    conversationId: data['conversationId'] is String
        ? data['conversationId'] as String
        : message?.conversationId,
    message: message,
    messageId: data['messageId'] is String
        ? data['messageId'] as String
        : message?.id,
    reactions: reactions,
    body: data['body'] is String ? data['body'] as String : message?.body,
    deleted: data.containsKey('deletedAt')
        ? data['deletedAt'] != null
        : message?.deleted,
    typing: data['typing'] is bool ? data['typing'] as bool : null,
    readThrough: data['readThrough'] is String
        ? data['readThrough'] as String
        : null,
    actor: data['actor'] is String ? data['actor'] as String : null,
    // Thin settle patches (worker QUEUED -> SENT/FAILED) carry
    // status at the top level with no message body; without this
    // the tick waited for the 5s refetch poll.
    status: message?.status ?? _statusFromWire(data['status']),
    lastError:
        message?.lastError ??
        (data['lastError'] is String ? data['lastError'] as String : null),
  );
}

/// Wire status -> tick state, mirroring messageFromJson: only
/// SENT (provider accepted) is a tick, QUEUED stays the clock,
/// unknown stays null so a thin patch never fakes success.
InboxMessageStatus? _statusFromWire(Object? raw) {
  if (raw is! String) return null;
  return switch (raw.toUpperCase()) {
    'SEEN' || 'READ' => InboxMessageStatus.seen,
    'DELIVERED' => InboxMessageStatus.delivered,
    'FAILED' => InboxMessageStatus.failed,
    'SENT' => InboxMessageStatus.sent,
    'QUEUED' => InboxMessageStatus.sending,
    _ => null,
  };
}

/// What the page consumes. [acquire]/[release] are refcounted like
/// the tenant realtime client.
abstract class InboxRealtimeSource {
  Stream<InboxRealtimeEvent> get events;

  /// True while the socket is connected (drives the live dot).
  Stream<bool> get connectionChanges;
  bool get connected;

  void acquire();
  void release();

  /// Reconnect after backgrounding / connectivity regain.
  /// [force] rebuilds the socket (fresh ticket, fresh rooms) —
  /// a socket that still claims connected after a long
  /// background may be half-open and would otherwise sit
  /// "offline" until a frozen ping timer notices.
  void reconnectNow({bool force = false});

  /// Join a thread room (presence/typing/message fan-out).
  void joinConversation(String conversationId);
  void leaveConversation();
  void emitTyping(bool typing);
  void emitRead(String conversationId);
  void heartbeat();

  /// Socket send with ack. Null on ANY failure (down, timeout,
  /// error ack) — caller falls back to HTTP, same idempotency key.
  Future<InboxMessage?> sendMessage({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
    Map<String, dynamic>? attachment,
  });
}

class InboxRealtimeClient implements InboxRealtimeSource {
  InboxRealtimeClient({
    required this.originProvider,
    required this.ticketFetcher,
  });

  final Future<String> Function() originProvider;
  final Future<String> Function() ticketFetcher;

  final StreamController<InboxRealtimeEvent> _events =
      StreamController<InboxRealtimeEvent>.broadcast();
  final StreamController<bool> _connection = StreamController<bool>.broadcast();
  final Set<String> _seenEventIds = <String>{};
  io.Socket? _socket;
  String? _socketOrigin;
  int _users = 0;
  int _generation = 0;
  bool _connected = false;

  @override
  Stream<InboxRealtimeEvent> get events => _events.stream;

  @override
  Stream<bool> get connectionChanges => _connection.stream;

  @override
  bool get connected => _connected;

  @override
  void acquire() {
    _users++;
    if (_users == 1) unawaited(_connect(_generation));
  }

  @override
  void release() {
    if (_users == 0) return;
    _users--;
    if (_users > 0) return;
    _generation++;
    _socket?.dispose();
    _socket = null;
    _socketOrigin = null;
    _setConnected(false);
  }

  @override
  void reconnectNow({bool force = false}) {
    if (_users == 0) return;
    final socket = _socket;
    if (socket == null) {
      unawaited(_connect(_generation));
      return;
    }
    if (force) {
      _generation++;
      socket.dispose();
      _socket = null;
      _socketOrigin = null;
      _setConnected(false);
      unawaited(_connect(_generation));
      return;
    }
    if (!_connected) socket.connect();
  }

  void _setConnected(bool value) {
    if (_connected == value) return;
    _connected = value;
    _connection.add(value);
  }

  Future<void> _connect(int generation) async {
    final String origin;
    try {
      origin = await originProvider();
    } catch (error) {
      Logger.debug('InboxRealtime', 'origin unavailable: $error');
      return;
    }
    if (generation != _generation || _users == 0) return;
    if (_socket != null && _socketOrigin == origin) return;
    _socket?.dispose();

    final socket = io.io(
      '${origin.replaceAll(RegExp(r'/+$'), '')}/inbox',
      io.OptionBuilder()
          .setPath('/api/socket.io')
          .setTransports(['websocket'])
          .setAuthFn((callback) {
            unawaited(() async {
              try {
                callback({'ticket': await ticketFetcher()});
              } catch (error) {
                Logger.debug('InboxRealtime', 'ticket mint failed: $error');
                callback({'ticket': ''});
              }
            }());
          })
          .setExtraHeaders({'Origin': origin})
          .enableForceNew()
          .enableReconnection()
          .setReconnectionDelay(500)
          .setReconnectionDelayMax(5000)
          .setRandomizationFactor(0.5)
          .setTimeout(10000)
          .disableAutoConnect()
          .build(),
    );
    _socket = socket;
    _socketOrigin = origin;

    socket.on('connect', (_) {
      Logger.debug('InboxRealtime', 'connected ($origin/inbox)');
      _setConnected(true);
    });
    socket.on('disconnect', (_) => _setConnected(false));
    socket.on('connect_error', (_) => _setConnected(false));
    for (final name in inboxRealtimeEventNames) {
      socket.on(name, (payload) {
        if (payload is Map && payload['id'] is String) {
          // Key by event name too: the same id on a different
          // event (message vs read vs reaction) is a different
          // event, not a duplicate — id-only dedupe dropped it.
          final id = '$name:${payload['id']}';
          if (_seenEventIds.contains(id)) return;
          _seenEventIds.add(id);
          if (_seenEventIds.length > 500) {
            _seenEventIds.remove(_seenEventIds.first);
          }
        }
        _events.add(normalizeInboxEvent(name, payload));
      });
    }
    socket.connect();
  }

  @override
  void joinConversation(String conversationId) {
    _socket?.emit('conversation:join', {'conversationId': conversationId});
  }

  @override
  void leaveConversation() => _socket?.emit('conversation:leave');

  @override
  void emitTyping(bool typing) => _socket?.emit('typing', {'typing': typing});

  @override
  void emitRead(String conversationId) =>
      _socket?.emit('read', {'conversationId': conversationId});

  @override
  void heartbeat() => _socket?.emit('presence:heartbeat');

  @override
  Future<InboxMessage?> sendMessage({
    required String conversationId,
    required String body,
    required bool internalNote,
    required String clientMessageId,
    String? replyToMessageId,
    Map<String, dynamic>? attachment,
  }) async {
    final socket = _socket;
    if (socket == null || !_connected) return null;
    final completer = Completer<InboxMessage?>();
    final timer = Timer(const Duration(seconds: 3), () {
      if (!completer.isCompleted) completer.complete(null);
    });
    try {
      socket.emitWithAck(
        'message:send',
        <String, dynamic>{
          'conversationId': conversationId,
          'body': body,
          'kind': internalNote ? 'note' : 'reply',
          'clientMessageId': clientMessageId,
          'replyToMessageId': ?replyToMessageId,
          'attachment': ?attachment,
        },
        ack: (dynamic ack) {
          if (completer.isCompleted) return;
          if (ack is Map && ack['ok'] == true && ack['message'] is Map) {
            completer.complete(
              messageFromJson(
                (ack['message'] as Map).map((k, v) => MapEntry('$k', v)),
              ),
            );
          } else {
            completer.complete(null);
          }
        },
      );
    } catch (_) {
      if (!completer.isCompleted) completer.complete(null);
    }
    final result = await completer.future;
    timer.cancel();
    return result;
  }
}
