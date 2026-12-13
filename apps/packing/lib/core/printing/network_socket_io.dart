// Raw TCP socket for the network printer transport (io platforms:
// Android, iOS, macOS, Windows, Linux).
//
// Keep this file free of Flutter imports; it is selected by the
// conditional import in `network_printer.dart`.

import 'dart:async';
import 'dart:io';

import 'sticker_printer.dart';

/// Minimal socket wrapper the network transport programs against. The
/// web stub implements the same API by reporting "unsupported".
class NetworkSocketWriter {
  Socket? _socket;

  bool get isOpen => _socket != null;

  Future<void> open(String host, int port, {required Duration timeout}) async {
    try {
      _socket = await Socket.connect(host, port, timeout: timeout);
      // Disable Nagle so small ESC/POS writes are not delayed.
      _socket?.setOption(SocketOption.tcpNoDelay, true);
      // Detect printer power-off / cable-pull / idle close so
      // isOpen never claims a dead connection is live.
      _socket?.listen(
        (_) {},
        onError: (Object _) => _socket = null,
        onDone: () => _socket = null,
        cancelOnError: true,
      );
    } on SocketException catch (e) {
      throw PrinterException(
        'Could not reach $host:$port (${e.message}). '
        'Check the printer is on and on the same network.',
        retryable: true,
      );
    } on Exception catch (e) {
      throw PrinterException('Could not reach $host:$port: $e',
          retryable: true);
    }
  }

  Future<void> send(List<int> bytes) async {
    final socket = _socket;
    if (socket == null) {
      throw const PrinterException(
        'Network printer is not connected.',
        retryable: true,
      );
    }
    try {
      socket.add(bytes);
      await socket.flush().timeout(const Duration(seconds: 10));
    } on TimeoutException {
      await close();
      throw const PrinterException(
        'Network printer did not accept the print in time. '
        'Check it is on and reconnect.',
        retryable: true,
      );
    } on SocketException catch (e) {
      await close();
      throw PrinterException('Network write failed: ${e.message}',
          retryable: true);
    }
  }

  Future<void> close() async {
    final socket = _socket;
    _socket = null;
    if (socket == null) {
      return;
    }
    try {
      await socket.close();
    } on Exception {
      // Best effort: a half-open socket must never break disconnect.
      try {
        socket.destroy();
      } on Exception {
        // Ignore.
      }
    }
  }
}
