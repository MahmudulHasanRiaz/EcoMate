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

  static bool _running = false;

  static bool get _supported =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  static Future<void> start({required String title}) async {
    if (!_supported || _running) return;
    try {
      final ok = await _channel.invokeMethod<bool>('start', <String, String>{
        'title': title,
      });
      _running = ok ?? false;
    } on MissingPluginException {
      _running = false;
    } catch (error) {
      Logger.debug('InboxBackgroundSend', 'start refused: $error');
      _running = false;
    }
  }

  static Future<void> stop() async {
    if (!_supported || !_running) return;
    _running = false;
    try {
      await _channel.invokeMethod<void>('stop');
    } catch (_) {
      // Service already gone (timeout/kill) — nothing to stop.
    }
  }
}
