/// Tenant realtime client (WS-first, ADR-010): ONE authenticated
/// Socket.IO connection to the tenant gateway (`/tenant` namespace,
/// `/api/socket.io` path, websocket-only), replacing the packing
/// queue's 15 s poll.
///
/// Contract (backend packet 1, mirroring the admin slice):
/// - `POST /api/realtime/ticket` (staff session) mints a 60 s ticket;
///   a FRESH ticket is minted on every connect/reconnect through
///   Socket.IO's auth callback — no long-lived credential in a URL.
/// - The server joins the topic rooms signed into the ticket
///   (`packing` needs `manage_packing`) and pushes
///   `tenant.invalidate` envelopes `{ id, tenantId, topic, type,
///   data, at }`. Payloads are invalidations only; REST stays
///   authoritative, so the queue refetches over HTTP.
/// - Sockets are force-disconnected after 15 min
///   (`tenant.reauth`); Socket.IO reconnects and mints a new ticket.
///
/// Heal rule: EVERY (re)connect emits one invalidation, so anything
/// missed while disconnected (or between the page's first load and
/// the socket connecting) is healed by a refetch. If the gateway is
/// not deployed yet / unreachable, ticket minting or the handshake
/// fails, Socket.IO backs off, and the page's slow safety poll keeps
/// the queue fresh — nothing breaks.
library;

import 'dart:async';

import 'package:socket_io_client/socket_io_client.dart' as io;

import '../utils/logger.dart';

/// Topics whose invalidation must refresh the packing queue.
/// `packing` is the queue's own topic; `orders` is included because
/// the queue is order-derived (a newly confirmed order enters it) —
/// same mapping the admin slice uses (orders -> packing queue).
const Set<String> packingRelevantTopics = {'packing', 'orders'};

/// True when a `tenant.invalidate` envelope concerns the packing
/// queue. Anything malformed is ignored, never thrown: a foreign or
/// future payload shape must not crash the queue screen.
bool isPackingInvalidation(Object? payload) {
  if (payload is! Map) return false;
  final topic = payload['topic'];
  return topic is String && packingRelevantTopics.contains(topic);
}

/// Socket.IO URL for the tenant namespace on [origin]
/// (e.g. `https://shop.faah.net` -> `https://shop.faah.net/tenant`).
String tenantSocketUrl(String origin) =>
    '${origin.replaceAll(RegExp(r'/+$'), '')}/tenant';

/// What the queue page consumes. [acquire]/[release] are refcounted:
/// several mounted pages (queue + history tabs, desktop pane) share
/// one socket, and the last release tears it down.
abstract class TenantRealtimeSource {
  /// Emits once per packing-relevant invalidation and once per
  /// (re)connect (the reconnect+refetch heal).
  Stream<void> get packingInvalidations;

  void acquire();
  void release();
}

class TenantRealtimeClient implements TenantRealtimeSource {
  TenantRealtimeClient({
    required this.originProvider,
    required this.ticketFetcher,
  });

  /// Tenant origin for the active organization
  /// (e.g. `https://shop.faah.net`), resolved per connect so an
  /// organization switch is picked up on the next acquire.
  final Future<String> Function() originProvider;

  /// Mints a fresh 60 s ticket via `POST /api/realtime/ticket`.
  /// Called on every connect/reconnect attempt.
  final Future<String> Function() ticketFetcher;

  final StreamController<void> _invalidations =
      StreamController<void>.broadcast();
  io.Socket? _socket;
  String? _socketOrigin;
  int _users = 0;

  /// Bumped on teardown so a slow origin lookup from a previous
  /// acquire cannot resurrect a released socket.
  int _generation = 0;

  @override
  Stream<void> get packingInvalidations => _invalidations.stream;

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
  }

  Future<void> _connect(int generation) async {
    final String origin;
    try {
      origin = await originProvider();
    } catch (error) {
      // No active organization yet / session gone: stay quiet, the
      // safety poll covers the queue; next acquire retries.
      Logger.debug('TenantRealtime', 'origin unavailable: $error');
      return;
    }
    if (generation != _generation || _users == 0) return;
    if (_socket != null && _socketOrigin == origin) return;
    _socket?.dispose();

    final socket = io.io(
      tenantSocketUrl(origin),
      io.OptionBuilder()
          .setPath('/api/socket.io')
          // Websocket ONLY: the gateway rejects Engine.IO polling.
          .setTransports(['websocket'])
          // Fresh ticket per (re)connect; an empty ticket fails the
          // handshake and Socket.IO backs off (gateway not deployed
          // yet, session expired, offline).
          .setAuthFn((callback) {
            unawaited(() async {
              try {
                callback({'ticket': await ticketFetcher()});
              } catch (error) {
                Logger.debug('TenantRealtime', 'ticket mint failed: $error');
                callback({'ticket': ''});
              }
            }());
          })
          // Native clients send no Origin by default; pin it to the
          // tenant origin so the gateway's same-host check passes
          // exactly as it does for the admin browser client.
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
      Logger.debug('TenantRealtime', 'connected ($origin/tenant)');
      // Heal: refetch once per (re)connect — covers events missed
      // while disconnected and the load->connect gap on first mount.
      _invalidations.add(null);
    });
    socket.on('tenant.invalidate', (payload) {
      if (isPackingInvalidation(payload)) _invalidations.add(null);
    });
    socket.on('tenant.reauth', (_) {
      // 15 min session cap: server disconnects next; the automatic
      // reconnect mints a fresh ticket and the connect heal refetches.
      Logger.debug('TenantRealtime', 'reauth requested by server');
    });
    socket.on('connect_error', (error) {
      Logger.debug('TenantRealtime', 'connect_error: $error');
    });
    socket.on('disconnect', (reason) {
      Logger.debug('TenantRealtime', 'disconnected: $reason');
    });
    socket.connect();
  }
}
