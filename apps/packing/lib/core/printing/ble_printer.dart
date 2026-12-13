// Bluetooth Low Energy transport for ESC/POS printers.
//
// Works on Android and iOS. Most thermal BLE printers expose the
// vendor service 0xFF00 with writable characteristic 0xFF01; the
// discovery below prefers that pair and falls back to the first writable
// characteristic on the device, because the exact GATT layout varies by
// printer model (verify against the real hardware — ARCHITECTURE.md §9.3).
//
// Bytes are written in 20-byte MTU chunks with a small delay between
// chunks: some printers drop packets when a whole sticker is pushed at
// once, and the default ATT MTU is 23 bytes (20 usable).

import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_blue_plus/flutter_blue_plus.dart';

import '../l10n/locale_controller.dart';
import '../utils/logger.dart';
import 'sticker_printer.dart';

class BlePrinterTransport extends PrinterTransport {
  static const _logTag = 'BlePrinter';
  /// The de-facto printer service/characteristic pair (XPrinter, most
  /// generic 58 mm BLE printers).
  static final Guid printerServiceUuid =
      Guid('0000ff00-0000-1000-8000-00805f9a34fb');
  static final Guid printerCharacteristicUuid =
      Guid('0000ff01-0000-1000-8000-00805f9a34fb');

  /// Bytes per write — the default ATT MTU leaves 20 usable bytes.
  static const int mtuChunkSize = 20;

  /// Delay between chunks so cheap printers keep up.
  static const Duration chunkDelay = Duration(milliseconds: 15);

  BluetoothDevice? _device;
  BluetoothCharacteristic? _writeCharacteristic;

  @override
  bool get isConnected => _device?.isConnected ?? false;

  /// Scans for BLE devices for [timeout] and returns the ones that look
  /// like printers: devices advertising the printer service, or any
  /// device with a non-empty advertised name. Unnamed devices that do not
  /// advertise the printer service are dropped to keep the list usable
  /// in a busy warehouse.
  @override
  Future<List<DiscoveredPrinter>> scan({
    Duration timeout = const Duration(seconds: 8),
  }) async {
    final found = <String, DiscoveredPrinter>{};
    final subscription = FlutterBluePlus.scanResults.listen(
      (results) {
        for (final result in results) {
          final printer = _toDiscoveredPrinter(result);
          if (printer != null) {
            found[printer.id] = printer;
          }
        }
      },
      onError: (Object e) {
        Logger.error(_logTag, 'scan stream error', e);
      },
    );
    try {
      await FlutterBluePlus.startScan(timeout: timeout);
      // startScan returns once scanning has started; the scan stops
      // itself after [timeout]. Wait for that, with a safety margin.
      await FlutterBluePlus.isScanning
          .where((scanning) => !scanning)
          .first
          .timeout(timeout + const Duration(seconds: 5));
    } on TimeoutException {
      Logger.debug(_logTag, 'scan wait timed out; stopping scan');
    } on Object catch (e) {
      // UnsupportedError (no plugin on this platform) is an Error,
      // not an Exception — it must still surface as a printer error,
      // never wedge the settings UI in a scanning state.
      throw PrinterException(
        LocaleController.instance.strings.bluetoothScanFailed('$e'),
        retryable: true,
      );
    } finally {
      await subscription.cancel();
      await FlutterBluePlus.stopScan().catchError((_) {});
    }
    // Printers first: named devices, then the printer-service advertisers.
    final printers = found.values.toList()
      ..sort((a, b) => a.name.compareTo(b.name));
    Logger.debug(_logTag, 'scan found ${printers.length} printer(s)');
    return printers;
  }

  DiscoveredPrinter? _toDiscoveredPrinter(ScanResult result) {
    final id = result.device.remoteId.str;
    final advertisesPrinterService = result.advertisementData.serviceUuids
        .any((uuid) => uuid.toString().toLowerCase() ==
            printerServiceUuid.toString().toLowerCase());
    final name = result.device.platformName.isNotEmpty
        ? result.device.platformName
        : result.device.advName;
    if (!advertisesPrinterService && name.isEmpty) {
      return null;
    }
    return DiscoveredPrinter(
      id: id,
      name: name.isEmpty ? LocaleController.instance.strings.blePrinterName(id) : name,
      type: PrinterType.ble,
      address: id,
    );
  }

  @override
  Future<void> connect(DiscoveredPrinter printer) async {
    if (printer.type != PrinterType.ble) {
      throw PrinterException(LocaleController.instance.strings.bleTransportMismatch);
    }
    await disconnect();
    final device = BluetoothDevice.fromId(printer.address ?? printer.id);
    try {
      Logger.debug(_logTag, 'connecting to ${printer.id}');
      await device.connect(timeout: const Duration(seconds: 15));
      _device = device;
      _writeCharacteristic = await _findWritableCharacteristic(device);
      Logger.debug(
        _logTag,
        'connected; writable characteristic '
        '${_writeCharacteristic!.uuid}',
      );
    } on PrinterException {
      await _safeDisconnect(device);
      rethrow;
    } on Exception catch (e) {
      await _safeDisconnect(device);
      throw PrinterException(
        LocaleController.instance.strings.couldNotConnectPrinter(printer.name, '$e'),
        retryable: true,
      );
    }
  }

  Future<BluetoothCharacteristic> _findWritableCharacteristic(
    BluetoothDevice device,
  ) async {
    late final List<BluetoothService> services;
    try {
      services = await device.discoverServices();
    } on Exception catch (e) {
      throw PrinterException(
        LocaleController.instance.strings.couldNotReadPrinterServices('$e'),
        retryable: true,
      );
    }
    // 1. The standard printer pair.
    for (final service in services) {
      if (service.uuid.toString().toLowerCase() ==
          printerServiceUuid.toString().toLowerCase()) {
        for (final characteristic in service.characteristics) {
          if (characteristic.uuid.toString().toLowerCase() ==
                  printerCharacteristicUuid.toString().toLowerCase() &&
              (characteristic.properties.write ||
                  characteristic.properties.writeWithoutResponse)) {
            return characteristic;
          }
        }
      }
    }
    // 2. Any writable characteristic, preferring one that needs a response.
    BluetoothCharacteristic? withoutResponse;
    for (final service in services) {
      for (final characteristic in service.characteristics) {
        if (characteristic.properties.write) {
          return characteristic;
        }
        if (characteristic.properties.writeWithoutResponse) {
          withoutResponse ??= characteristic;
        }
      }
    }
    if (withoutResponse != null) {
      return withoutResponse;
    }
    throw PrinterException(LocaleController.instance.strings.printerNoWritableCharacteristic);
  }

  @override
  Future<void> write(Uint8List bytes) async {
    final characteristic = _writeCharacteristic;
    final device = _device;
    if (characteristic == null || device == null || !device.isConnected) {
      throw PrinterException(
        LocaleController.instance.strings.blePrinterNotConnected,
        retryable: true,
      );
    }
    final withoutResponse =
        !characteristic.properties.write &&
            characteristic.properties.writeWithoutResponse;
    try {
      for (var offset = 0; offset < bytes.length; offset += mtuChunkSize) {
        final end = (offset + mtuChunkSize).clamp(0, bytes.length);
        final chunk = bytes.sublist(offset, end);
        await characteristic.write(
          chunk,
          withoutResponse: withoutResponse,
          timeout: 15,
        );
        if (end < bytes.length) {
          await Future<void>.delayed(chunkDelay);
        }
      }
    } on Exception catch (e) {
      throw PrinterException(LocaleController.instance.strings.bleWriteFailed('$e'), retryable: true);
    }
  }

  @override
  Future<void> disconnect() async {
    final device = _device;
    _device = null;
    _writeCharacteristic = null;
    await _safeDisconnect(device);
  }

  Future<void> _safeDisconnect(BluetoothDevice? device) async {
    if (device == null) {
      return;
    }
    try {
      await device.disconnect();
    } on Exception catch (e) {
      Logger.error(_logTag, 'disconnect failed (ignored)', e);
    }
  }
}
