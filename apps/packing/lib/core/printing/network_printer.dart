// Wi-Fi / Ethernet transport for ESC/POS printers: raw TCP to port
// 9100 (configurable). Most network thermal printers listen on 9100 and
// print whatever bytes arrive — no handshake, no protocol.
//
// `dart:io` sockets do not exist on web, so the socket itself lives
// behind a conditional import ([NetworkSocketWriter]): the io
// implementation uses a real [Socket], the web stub reports the
// transport as unsupported. The rest of this file is platform-neutral.

import 'dart:async';
import 'dart:typed_data';

import '../utils/logger.dart';
import 'network_socket_stub.dart'
    if (dart.library.io) 'network_socket_io.dart';
import 'sticker_printer.dart';

class NetworkPrinterTransport extends PrinterTransport {
  NetworkPrinterTransport({NetworkSocketWriter? socketWriter})
      : _socketWriter = socketWriter ?? NetworkSocketWriter();

  static const _logTag = 'NetworkPrinter';

  /// Default raw-print TCP port.
  static const int defaultPort = 9100;

  /// Connection timeout per attempt (the service-level retry wraps this).
  static const Duration connectTimeout = Duration(seconds: 5);

  final NetworkSocketWriter _socketWriter;

  String? _host;
  int _port = defaultPort;

  @override
  bool get isConnected => _socketWriter.isOpen;

  @override
  Future<void> connect(DiscoveredPrinter printer) async {
    if (printer.type != PrinterType.network) {
      throw const PrinterException(
        'Network transport cannot connect to a non-network printer.',
      );
    }
    final (host, port) = parseAddress(printer.address ?? printer.id);
    await disconnect();
    try {
      Logger.debug(_logTag, 'connecting to $host:$port');
      await _socketWriter.open(host, port, timeout: connectTimeout);
      _host = host;
      _port = port;
    } on PrinterException {
      rethrow;
    } on Exception catch (e) {
      throw PrinterException(
        'Could not connect to $host:$port: $e',
        retryable: true,
      );
    }
  }

  /// Splits `ip` or `ip:port` (default port 9100). Throws
  /// [PrinterException] (not retryable) on a malformed address.
  static (String, int) parseAddress(String address) {
    final trimmed = address.trim();
    final parts = trimmed.split(':');
    if (parts.isEmpty || parts.first.isEmpty) {
      throw const PrinterException(
        'Printer address is empty. Enter an IP like 192.168.1.50.',
      );
    }
    final host = parts.first;
    var port = defaultPort;
    if (parts.length > 1) {
      port = int.tryParse(parts[1]) ??
          (throw const PrinterException(
            'Printer port must be a number, e.g. 192.168.1.50:9100.',
          ));
    }
    if (parts.length > 2) {
      throw const PrinterException(
        'Printer address must be an IP like 192.168.1.50 or 192.168.1.50:9100.',
      );
    }
    return (host, port);
  }

  @override
  Future<void> write(Uint8List bytes) async {
    if (!isConnected) {
      throw PrinterException(
        'Network printer is not connected'
        '${_host == null ? '' : ' ($_host:$_port)'}. '
        'Reconnect and try again.',
        retryable: true,
      );
    }
    try {
      await _socketWriter.send(bytes);
    } on PrinterException {
      rethrow;
    } on Exception catch (e) {
      throw PrinterException('Network write failed: $e', retryable: true);
    }
  }

  @override
  Future<void> disconnect() async {
    _host = null;
    await _socketWriter.close();
  }
}
