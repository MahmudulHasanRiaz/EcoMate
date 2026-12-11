// Canonical sticker-printing contract for the EcoMate Packing app.
//
// This file is the single source of truth for the printing contract. The
// packing feature slice imports [OrderStickerData] and [StickerPrinter]
// from here instead of defining its own copy — NOTE: the packing slice
// currently defines a duplicate pair in
// `lib/features/packing/domain/sticker_printer.dart`. That file must be
// deleted and its call sites re-pointed at this file (the shapes were
// aligned on purpose: nullable phone / payment / address, required
// variant string, nullable SKU — matching `QueueItem` /
// `QueueItemProduct`). Until then the two `OrderStickerData` classes
// are nominally different types and `PrinterService` cannot be injected
// as the packing feature's `StickerPrinter`.
//
// Pure Dart: no Flutter imports, so it can be used from the ESC/POS byte
// builder, the transports, tests, and the packing feature alike.

import 'dart:typed_data';

/// One line on the order sticker.
class StickerItem {
  const StickerItem({
    required this.name,
    required this.variant,
    this.sku,
    required this.qty,
  });

  /// Product name as shown to the packer (never a price).
  final String name;

  /// Variant label, e.g. size/colour. Always present in the detail
  /// payload (empty string when the product has no variant).
  final String variant;

  /// Product variant SKU — the only matchable code (there is no barcode
  /// column; see ARCHITECTURE.md §2.2). Null when the variant has no
  /// SKU; the sticker then omits the `[SKU]` part.
  final String? sku;

  /// Quantity ordered.
  final int qty;
}

/// Everything the sticker needs. Built locally from the order-detail
/// payload the app already has (ARCHITECTURE.md §2.6) — there is no
/// dedicated sticker endpoint in v1.
class OrderStickerData {
  const OrderStickerData({
    required this.displayId,
    required this.customerName,
    this.customerPhone,
    required this.items,
    this.paymentOption,
    this.address,
  });

  /// Human order id, e.g. `ORD-261129-0001`.
  final String displayId;

  /// Customer name.
  final String customerName;

  /// Customer phone (shown unverified, as in the admin). Null when the
  /// order has no phone — the sticker omits the line.
  final String? customerPhone;

  /// Packed items, in pick-list order.
  final List<StickerItem> items;

  /// Payment option label, e.g. `Cash on Delivery` / `Paid Online`.
  /// Null when unknown — the sticker omits the line.
  final String? paymentOption;

  /// Shipping address snapshot (may span lines; the builder wraps it).
  /// Null when unknown — the sticker omits the block.
  final String? address;
}

/// Transport a printer was discovered on.
enum PrinterType {
  /// Bluetooth Low Energy — works on Android and iOS.
  ble,

  /// Bluetooth Classic (SPP) — Android only. iOS cannot reach generic
  /// Classic SPP printers at all (Apple platform limit).
  classic,

  /// Wi-Fi / Ethernet — raw TCP to port 9100 (configurable).
  network,
}

/// A printer found by discovery (or entered manually for network printers).
class DiscoveredPrinter {
  const DiscoveredPrinter({
    required this.id,
    required this.name,
    required this.type,
    this.address,
  });

  /// Stable id: BLE remote id / Classic MAC / `ip:port` for network.
  final String id;

  /// Display name (advertised name, or the IP for network printers).
  final String name;

  final PrinterType type;

  /// Transport address: BLE remote id, Classic MAC, or `ip[:port]`.
  final String? address;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'id': id,
        'name': name,
        'type': type.name,
        'address': address,
      };

  factory DiscoveredPrinter.fromJson(Map<String, dynamic> json) {
    final typeName = json['type'] as String? ?? 'ble';
    return DiscoveredPrinter(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? '',
      type: PrinterType.values.firstWhere(
        (t) => t.name == typeName,
        orElse: () => PrinterType.ble,
      ),
      address: json['address'] as String?,
    );
  }
}

/// Error surfaced by the printing stack. Platform exceptions are never
/// thrown raw — transports map them to this type.
class PrinterException implements Exception {
  const PrinterException(this.message, {this.retryable = false});

  /// Human-readable message, safe to show on the reprint screen.
  final String message;

  /// True when retrying the same operation may succeed (e.g. a dropped
  /// connection or a timeout). False for permanent problems (no printer
  /// connected, unsupported transport, no writable characteristic).
  final bool retryable;

  @override
  String toString() => 'PrinterException: $message';
}

/// Connection state of [PrinterService], exposed as a stream so the UI can
/// show it and offer a reprint action on failure.
enum PrinterConnectionState { disconnected, connecting, connected, error }

/// The interface the packing feature programs against: build the sticker
/// from [OrderStickerData] and print it on the currently connected
/// printer. Implemented by [PrinterService].
abstract class StickerPrinter {
  /// Print the sticker for [data] on the connected printer.
  ///
  /// Throws [PrinterException] when no printer is connected or the print
  /// fails after retries.
  Future<void> printSticker(OrderStickerData data);
}

/// One printer transport (BLE / Classic / network). [PrinterService]
/// picks the transport by [DiscoveredPrinter.type] and owns retries;
/// a transport only moves bytes and maps its own failures to
/// [PrinterException].
abstract class PrinterTransport {
  /// Connect to [printer]. Throws [PrinterException] on failure.
  Future<void> connect(DiscoveredPrinter printer);

  /// Write [bytes] to the connected printer. Throws [PrinterException]
  /// on failure; [PrinterException.retryable] says whether a retry may
  /// succeed.
  Future<void> write(Uint8List bytes);

  /// Disconnect if connected. Never throws.
  Future<void> disconnect();

  /// True while the transport believes it is connected.
  bool get isConnected;

  /// Discovers nearby printers for this transport, if it can (BLE scan).
  /// Transports that cannot discover (network: manual IP entry;
  /// Classic: native side not built yet) return an empty list.
  Future<List<DiscoveredPrinter>> scan({
    Duration timeout = const Duration(seconds: 8),
  }) =>
      Future<List<DiscoveredPrinter>>.value(const <DiscoveredPrinter>[]);
}
