// Web stub for the network printer socket.
//
// `dart:io` sockets do not exist on web, so Wi-Fi printing is
// unavailable there (the app is mobile-first; web is compile-proof
// only). This file implements the same [NetworkSocketWriter] API as the
// io implementation by reporting the transport as unsupported — never
// by crashing.

import 'dart:async';

import 'sticker_printer.dart';

/// Web stand-in for [NetworkSocketWriter]: every operation reports the
/// transport as unsupported.
class NetworkSocketWriter {
  bool get isOpen => false;

  Future<void> open(String host, int port, {required Duration timeout}) async {
    throw const PrinterException(
      'Wi-Fi printing is not available on web. '
      'Use the Android or iOS app.',
    );
  }

  Future<void> send(List<int> bytes) async {
    throw const PrinterException(
      'Wi-Fi printing is not available on web. '
      'Use the Android or iOS app.',
    );
  }

  Future<void> close() async {}
}
