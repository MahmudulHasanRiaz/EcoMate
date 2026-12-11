// Android Bluetooth Classic (SPP) transport for ESC/POS printers.
//
// PLATFORM LIMIT — read first: iOS cannot reach generic Bluetooth
// Classic (SPP) printers at all. Apple only allows BLE printers or
// MFi-certified printers via the manufacturer's SDK / ExternalAccessory.
// No app can work around this, in any framework. On iOS (and web) this
// transport therefore reports "not supported" instead of attempting a
// connection — it never crashes, and the settings page explains why
// Classic printers are not listed there.
//
// ANDROID NATIVE SIDE — OUT OF SCOPE for this slice (open item):
// the Dart side below talks to a MethodChannel named
// `com.ecomate.packing/classic_bt`. The Android (Kotlin) side does not
// exist yet and must be implemented before Classic printing works on
// Android. Exact native contract:
//   channel: `com.ecomate.packing/classic_bt`
//   `connect(address)` — args: `{'address': '<MAC>'}`; opens an RFCOMM
//     socket to the well-known SPP UUID
//     `00001101-0000-1000-8000-00805F9A34FB`; returns null on success.
//   `write(bytes)` — args: `{'bytes': <Uint8List>}`; writes to the
//     socket output stream, flushes; returns null on success.
//   `disconnect()` — no args; closes the socket; returns null.
// Until that side lands, every Android call fails with
// MissingPluginException, which is mapped below to a clear
// "not set up yet" [PrinterException] — not a crash.

import 'dart:async';

import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb;
import 'package:flutter/services.dart';

import '../utils/logger.dart';
import 'sticker_printer.dart';

class ClassicPrinterTransport extends PrinterTransport {
  ClassicPrinterTransport({MethodChannel? channel})
      : _channel = channel ??
            const MethodChannel('com.ecomate.packing/classic_bt');

  static const _logTag = 'ClassicPrinter';

  /// The MethodChannel the Android Kotlin side must implement.
  static const String channelName = 'com.ecomate.packing/classic_bt';

  /// Well-known SPP UUID the native side must connect with.
  static const String sppUuid = '00001101-0000-1000-8000-00805F9A34FB';

  final MethodChannel _channel;

  bool _connected = false;

  @override
  bool get isConnected => _connected;

  /// Classic SPP is Android-only. True on Android, false everywhere else
  /// (iOS, web, desktop) — this is an Apple platform limit, not an app bug.
  static bool get isSupportedOnThisDevice =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  @override
  Future<void> connect(DiscoveredPrinter printer) async {
    if (printer.type != PrinterType.classic) {
      throw const PrinterException(
        'Classic transport cannot connect to a non-Classic printer.',
      );
    }
    if (!isSupportedOnThisDevice) {
      throw const PrinterException(
        'Bluetooth Classic printers are not supported on this device. '
        'On iOS, Apple only allows BLE or MFi-certified printers — '
        'use a BLE or Wi-Fi printer instead.',
      );
    }
    final address = printer.address ?? printer.id;
    try {
      Logger.debug(_logTag, 'connecting to $address via MethodChannel');
      await _channel.invokeMethod<void>(
        'connect',
        <String, dynamic>{'address': address},
      );
      _connected = true;
    } on MissingPluginException {
      throw const PrinterException(
        'Bluetooth Classic is not set up yet on this build: the Android '
        'native side (MethodChannel com.ecomate.packing/classic_bt) is '
        'missing. Use a BLE or Wi-Fi printer for now.',
      );
    } on PlatformException catch (e) {
      throw PrinterException(
        'Could not connect to Classic printer $address: ${e.message}',
        retryable: true,
      );
    }
  }

  @override
  Future<void> write(Uint8List bytes) async {
    if (!_connected) {
      throw const PrinterException(
        'Classic printer is not connected. Reconnect and try again.',
        retryable: true,
      );
    }
    try {
      await _channel.invokeMethod<void>(
        'write',
        <String, dynamic>{'bytes': bytes},
      );
    } on MissingPluginException {
      _connected = false;
      throw const PrinterException(
        'Bluetooth Classic is not set up yet on this build: the Android '
        'native side (MethodChannel com.ecomate.packing/classic_bt) is '
        'missing. Use a BLE or Wi-Fi printer for now.',
      );
    } on PlatformException catch (e) {
      throw PrinterException(
        'Classic write failed: ${e.message}',
        retryable: true,
      );
    }
  }

  @override
  Future<void> disconnect() async {
    if (!_connected) {
      return;
    }
    _connected = false;
    try {
      await _channel.invokeMethod<void>('disconnect');
    } on Exception catch (e) {
      // Disconnect is best-effort; a failure here must not surface.
      Logger.error(_logTag, 'disconnect failed (ignored)', e);
    }
  }
}
