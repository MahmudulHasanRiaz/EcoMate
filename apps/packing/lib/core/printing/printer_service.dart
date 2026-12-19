// PrinterService — the single entry point the packing feature uses to
// print. It owns discovery, transport selection, connection state, and
// retries; the transports only move bytes.
//
// Flow: `discover()` (BLE scan) → `connect(printer)` → `printSticker(data)`
// (builds the sticker bytes with [EscPosBuilder] and writes them with
// retry). A failed print always surfaces as a [PrinterException] with a
// reprint action for the UI — never a silent failure, never a raw
// platform exception.
//
// Transports are constructor-injected so tests can substitute fakes.

import 'dart:async';
import 'dart:typed_data';

import '../l10n/locale_controller.dart';
import '../utils/logger.dart';
import 'ble_printer.dart';
import 'classic_printer.dart';
import 'esc_pos.dart';
import 'network_printer.dart';
import 'sticker_printer.dart';

class PrinterService implements StickerPrinter {
  PrinterService({
    PrinterTransport? ble,
    PrinterTransport? network,
    PrinterTransport? classic,
    Duration retryBackoff = const Duration(milliseconds: 300),
  })  : _ble = ble ?? BlePrinterTransport(),
        _network = network ?? NetworkPrinterTransport(),
        _classic = classic ?? ClassicPrinterTransport(),
        _initialBackoff = retryBackoff;

  static const _logTag = 'PrinterService';

  /// Print attempts (first try + retries) for a single `printBytes` call.
  static const int maxAttempts = 3;

  /// Backoff between attempts (doubled after each failure). Injectable
  /// so tests can use a near-zero delay.
  final Duration _initialBackoff;

  final PrinterTransport _ble;
  final PrinterTransport _network;
  final PrinterTransport _classic;

  PrinterTransport? _transport;
  DiscoveredPrinter? _currentPrinter;

  final StreamController<PrinterConnectionState> _stateController =
      StreamController<PrinterConnectionState>.broadcast();

  PrinterConnectionState _state = PrinterConnectionState.disconnected;

  /// Broadcast stream of connection states for the UI.
  Stream<PrinterConnectionState> get connectionState => _stateController.stream;

  PrinterConnectionState get state => _state;

  DiscoveredPrinter? get currentPrinter => _currentPrinter;

  /// True while a transport is connected.
  bool get isConnected =>
      _state == PrinterConnectionState.connected &&
      (_transport?.isConnected ?? false);

  /// Discovers printers: BLE scan via [BlePrinterTransport]. Network
  /// printers are not discoverable (no mDNS in v1 — enter the IP
  /// manually in the settings page). Classic printers are not listed
  /// until the Android native side lands (see [ClassicPrinterTransport]).
  Future<List<DiscoveredPrinter>> discover({
    Duration timeout = const Duration(seconds: 8),
  }) async {
    try {
      return await _ble.scan(timeout: timeout);
    } on PrinterException {
      rethrow;
    } on Object catch (e) {
      throw PrinterException(
        LocaleController.instance.strings.printerDiscoveryFailed('$e'),
        retryable: true,
      );
    }
  }

  /// Connects to [printer], picking the transport by `printer.type`.
  /// Disconnects any existing printer first.
  Future<void> connect(DiscoveredPrinter printer) async {
    await disconnect();
    _setState(PrinterConnectionState.connecting);
    final transport = _transportFor(printer.type);
    try {
      await transport.connect(printer);
      _transport = transport;
      _currentPrinter = printer;
      _setState(PrinterConnectionState.connected);
      Logger.info(_logTag, 'connected to ${printer.name} (${printer.type.name})');
    } on PrinterException catch (e) {
      _setState(PrinterConnectionState.error);
      Logger.error(_logTag, 'connect failed', e);
      rethrow;
    } on Exception catch (e) {
      _setState(PrinterConnectionState.error);
      throw PrinterException(
        LocaleController.instance.strings.couldNotConnectPrinter(printer.name, '$e'),
        retryable: true,
      );
    }
  }

  /// Disconnects the current printer, if any. Never throws.
  Future<void> disconnect() async {
    final transport = _transport;
    _transport = null;
    _currentPrinter = null;
    if (transport != null) {
      await transport.disconnect();
    }
    _setState(PrinterConnectionState.disconnected);
  }

  /// Writes [bytes] to the connected printer, retrying up to
  /// [maxAttempts] times with exponential backoff when the failure is
  /// retryable. A non-retryable failure throws immediately. After the
  /// final failure the service disconnects, so the next print starts
  /// from a clean reconnect.
  Future<void> printBytes(Uint8List bytes) async {
    final transport = _transport;
    if (transport == null || !isConnected) {
      throw PrinterException(LocaleController.instance.strings.noPrinterConnectedPickFirst);
    }
    var backoff = _initialBackoff;
    for (var attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await transport.write(bytes);
        return;
      } on PrinterException catch (e) {
        Logger.error(
          _logTag,
          'print attempt $attempt/$maxAttempts failed',
          e,
        );
        if (!e.retryable || attempt == maxAttempts) {
          await disconnect();
          _setState(PrinterConnectionState.error);
          rethrow;
        }
        await Future<void>.delayed(backoff);
        backoff *= 2;
      }
    }
  }

  /// Builds the sticker for [data] and prints it on the connected
  /// printer. This is the [StickerPrinter] contract the packing feature
  /// programs against.
  @override
  Future<void> printSticker(OrderStickerData data) async {
    final bytes = EscPosBuilder().buildSticker(data);
    await printBytes(bytes);
  }

  /// Builds and prints the test page on the connected printer.
  Future<void> printTestPage() async {
    final bytes = EscPosBuilder().buildTestPrint();
    await printBytes(bytes);
  }

  PrinterTransport _transportFor(PrinterType type) {
    switch (type) {
      case PrinterType.ble:
        return _ble;
      case PrinterType.network:
        return _network;
      case PrinterType.classic:
        return _classic;
    }
  }

  void _setState(PrinterConnectionState next) {
    if (_state == next) {
      return;
    }
    _state = next;
    if (!_stateController.isClosed) {
      _stateController.add(next);
    }
  }

  /// Closes the state stream. Call when the service is disposed (app
  /// shutdown); the service itself is long-lived otherwise.
  Future<void> dispose() async {
    await disconnect();
    await _stateController.close();
  }
}
