// Online/offline status from connectivity_plus.
//
// The stream reports whether the device has *a* network route (Wi-Fi /
// mobile / ethernet) — it does not prove the tenant backend is reachable.
// The outbox treats "offline" as "do not attempt a sync yet"; a failed
// send while "online" is still retried through the outbox.

import 'dart:async';

import 'package:connectivity_plus/connectivity_plus.dart';

import 'logger.dart';

class ConnectivityService {
  ConnectivityService({Connectivity? connectivity})
      : _connectivity = connectivity ?? Connectivity();

  final Connectivity _connectivity;

  /// Emits true whenever the device has any non-none connectivity, false
  /// when it has none. Starts with the current status.
  Stream<bool> get online async* {
    yield await isOnline;
    yield* _connectivity.onConnectivityChanged.map(_isOnlineResult);
  }

  /// Current status, one shot.
  Future<bool> get isOnline async {
    try {
      final results = await _connectivity.checkConnectivity();
      return _isOnlineResult(results);
    } on Exception catch (e) {
      // If the platform channel is unavailable (e.g. a test host), assume
      // online so a sync attempt — not a silent skip — decides.
      Logger.error('Connectivity', 'checkConnectivity failed', e);
      return true;
    }
  }

  static bool _isOnlineResult(List<ConnectivityResult> results) =>
      results.any((r) => r != ConnectivityResult.none);
}
