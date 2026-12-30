/// Background-send support for EcoChat (Boss 2026-12-30: leaving
/// the app showed offline and stopped the send; it must continue
/// like Messenger/Telegram within Android rules).
///
/// Android reality, and what each piece here does about it:
/// - A backgrounded app process can be frozen or killed; Dart
///   timers and the socket stop with it. Nothing may claim
///   "offline" merely because the user switched apps, and a
///   half-open socket must be rebuilt on return instead of
///   waiting for a ping timeout that was frozen too.
/// - A user-initiated send/upload may finish in the background
///   under a short-lived `dataSync` foreground service (started
///   from the foreground send tap, stopped the moment the queue
///   drains — never a permanent connection service, which Android
///   15 caps at 6h/24h and Play policy rejects for chat presence).
/// - If the process still dies, the persisted outbox
///   (inbox_send_outbox.dart) retries on resume / reconnect /
///   connectivity regain / relaunch with the same idempotency key.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import '../../core/utils/logger.dart';

/// What the header live-dot shows. [reconnecting] (amber) is the
/// honest state after returning from background until the socket
/// proves itself again — never a red "offline" flash for merely
/// switching apps.
enum InboxLinkState { live, reconnecting, offline }

/// A disconnect observed while backgrounded is expected (the OS
/// froze/killed the socket); on return we reconnect, so the state
/// is reconnecting. A disconnect while the user is looking at the
/// app is a real offline.
InboxLinkState inboxLinkStateOnDisconnect({required bool appResumed}) =>
    appResumed ? InboxLinkState.offline : InboxLinkState.reconnecting;

enum InboxReconnectAction { none, connect, forceReconnect }

/// On resume: a disconnected socket just connects; a socket that
/// claims connected after a long background may be half-open
/// (server/NAT dropped it while timers were frozen) and must be
/// rebuilt so it re-mints its ticket and re-joins rooms. A short
/// switch away keeps the healthy socket untouched.
InboxReconnectAction inboxReconnectAction({
  required bool connected,
  required Duration backgroundDuration,
}) {
  if (!connected) return InboxReconnectAction.connect;
  if (backgroundDuration >= const Duration(seconds: 20)) {
    return InboxReconnectAction.forceReconnect;
  }
  return InboxReconnectAction.none;
}

/// Short-lived Android dataSync foreground service bridge. Dart
/// calls [start] when a user-initiated send/upload begins (app in
/// foreground — the only moment Android 12+ allows starting one)
/// and [stop] when nothing is pending. No-op off Android and when
/// the native side refuses (quota/background start): the outbox
/// retry on resume is the fallback, never a crash.
abstract final class InboxBackgroundSend {
  static const MethodChannel _channel = MethodChannel(
    'com.ecomate.ecomate_packing/background_send',
  );

  // Desired vs actual, serialized: a fast send could finish (stop)
  // while the platform start was still in flight — the old code
  // then left the service running with a stuck notification, and
  // a stop-then-start could equally lose the start. Every request
  // now only flips [_desired]; one drain loop reconciles the
  // platform state to it, in order.
  static bool _desired = false;
  static bool _running = false;
  static bool _draining = false;
  static String _title = 'Sending message…';

  static bool get _supported =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  /// Synchronous intent, safe to call in the send tap itself —
  /// before any await. Android 12+ only allows starting a
  /// foreground service while the app is foreground; starting it
  /// after persisting/uploading meant a user who tapped send and
  /// immediately left got ForegroundServiceStartNotAllowed and
  /// the send froze with the process (Boss 2026-12-30).
  static void start({required String title}) {
    if (!_supported) return;
    _title = title;
    _desired = true;
    _drain();
  }

  static void stop() {
    if (!_supported) return;
    _desired = false;
    _drain();
  }

  static void _drain() {
    if (_draining) return;
    _draining = true;
    unawaited(() async {
      try {
        while (_desired != _running) {
          if (_desired) {
            try {
              final ok = await _channel.invokeMethod<bool>(
                'start',
                <String, String>{'title': _title},
              );
              _running = ok ?? false;
              // Refused (background start / quota): do not spin;
              // the persisted outbox retries on resume.
              if (!_running) _desired = false;
            } on MissingPluginException {
              _running = false;
              _desired = false;
            } catch (error) {
              Logger.debug('InboxBackgroundSend', 'start refused: $error');
              _running = false;
              _desired = false;
            }
          } else {
            _running = false;
            try {
              await _channel.invokeMethod<void>('stop');
            } catch (_) {
              // Service already gone (timeout/kill).
            }
          }
        }
      } finally {
        _draining = false;
      }
    }());
  }
}
