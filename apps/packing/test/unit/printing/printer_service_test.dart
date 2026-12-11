// Unit tests for PrinterService: transport selection, retry behaviour,
// and the StickerPrinter contract. Transports are fakes — no real
// Bluetooth, sockets, or platform channels.

import 'dart:typed_data';

import 'package:ecomate_packing/core/printing/printer_service.dart';
import 'package:ecomate_packing/core/printing/sticker_printer.dart';
import 'package:flutter_test/flutter_test.dart';

const _sticker = OrderStickerData(
  displayId: 'ORD-261129-0001',
  customerName: 'Rahim Uddin',
  customerPhone: '+8801712345678',
  items: <StickerItem>[
    StickerItem(name: 'Green Tea', variant: '500g', sku: 'SKU-123', qty: 2),
  ],
  paymentOption: 'Cash on Delivery',
  address: 'House 12, Road 5, Dhanmondi, Dhaka 1205',
);

const _blePrinter = DiscoveredPrinter(
  id: 'AA:BB:CC:DD:EE:FF',
  name: 'XPrinter',
  type: PrinterType.ble,
  address: 'AA:BB:CC:DD:EE:FF',
);

const _networkPrinter = DiscoveredPrinter(
  id: '192.168.1.50:9100',
  name: '192.168.1.50',
  type: PrinterType.network,
  address: '192.168.1.50:9100',
);

class FakeTransport implements PrinterTransport {
  FakeTransport({this.failuresLeft = 0, this.failNonRetryable = false});

  int failuresLeft;
  bool failNonRetryable;
  int writes = 0;
  int connects = 0;
  bool connected = false;
  Uint8List? lastBytes;
  List<DiscoveredPrinter> scanResults = const <DiscoveredPrinter>[];

  @override
  Future<void> connect(DiscoveredPrinter printer) async {
    connects++;
    connected = true;
  }

  @override
  Future<void> write(Uint8List bytes) async {
    writes++;
    if (failNonRetryable) {
      throw const PrinterException('permanent failure');
    }
    if (failuresLeft > 0) {
      failuresLeft--;
      throw const PrinterException('transient failure', retryable: true);
    }
    lastBytes = bytes;
  }

  @override
  Future<void> disconnect() async {
    connected = false;
  }

  @override
  bool get isConnected => connected;

  @override
  Future<List<DiscoveredPrinter>> scan({
    Duration timeout = const Duration(seconds: 8),
  }) async =>
      scanResults;
}

PrinterService makeService({
  FakeTransport? ble,
  FakeTransport? network,
  FakeTransport? classic,
}) =>
    PrinterService(
      ble: ble ?? FakeTransport(),
      network: network ?? FakeTransport(),
      classic: classic ?? FakeTransport(),
      retryBackoff: Duration.zero,
    );

void main() {
  group('PrinterService', () {
    test('printSticker without a connection throws PrinterException', () async {
      final service = makeService();
      await expectLater(
        service.printSticker(_sticker),
        throwsA(isA<PrinterException>()),
      );
    });

    test('printSticker writes sticker bytes containing the order id', () async {
      final ble = FakeTransport();
      final service = makeService(ble: ble);
      await service.connect(_blePrinter);
      await service.printSticker(_sticker);
      expect(ble.writes, 1);
      final text = String.fromCharCodes(
        ble.lastBytes!.where((b) => b >= 0x20 && b <= 0x7E),
      );
      expect(text, contains('ORD-261129-0001'));
      expect(text, contains('2 x Green Tea (500g) [SKU-123]'));
      expect(service.isConnected, isTrue);
    });

    test('connect picks the transport by printer type', () async {
      final ble = FakeTransport();
      final network = FakeTransport();
      final service = makeService(ble: ble, network: network);
      await service.connect(_networkPrinter);
      expect(network.connects, 1);
      expect(ble.connects, 0);
      expect(service.currentPrinter?.type, PrinterType.network);
    });

    test('discover returns the BLE scan results', () async {
      final ble = FakeTransport()
        ..scanResults = const <DiscoveredPrinter>[_blePrinter];
      final service = makeService(ble: ble);
      final found = await service.discover();
      expect(found, const <DiscoveredPrinter>[_blePrinter]);
    });

    test('disconnect clears the connection', () async {
      final ble = FakeTransport();
      final service = makeService(ble: ble);
      await service.connect(_blePrinter);
      expect(service.isConnected, isTrue);
      await service.disconnect();
      expect(service.isConnected, isFalse);
      expect(ble.connected, isFalse);
    });

    test('retryable failures are retried up to 3 attempts', () async {
      final ble = FakeTransport(failuresLeft: 2);
      final service = makeService(ble: ble);
      await service.connect(_blePrinter);
      await service.printSticker(_sticker);
      expect(ble.writes, 3);
      expect(service.isConnected, isTrue);
    });

    test('a non-retryable failure throws immediately without retry', () async {
      final ble = FakeTransport(failNonRetryable: true);
      final service = makeService(ble: ble);
      await service.connect(_blePrinter);
      await expectLater(
        service.printSticker(_sticker),
        throwsA(isA<PrinterException>()),
      );
      expect(ble.writes, 1);
    });

    test('exhausted retries throw and disconnect', () async {
      final ble = FakeTransport(failuresLeft: 10);
      final service = makeService(ble: ble);
      await service.connect(_blePrinter);
      await expectLater(
        service.printSticker(_sticker),
        throwsA(isA<PrinterException>()),
      );
      expect(ble.writes, PrinterService.maxAttempts);
      expect(service.isConnected, isFalse);
    });

    test('connection state stream reports connect and disconnect', () async {
      final service = makeService();
      final states = <PrinterConnectionState>[];
      final sub = service.connectionState.listen(states.add);
      await service.connect(_blePrinter);
      await service.disconnect();
      // Let the broadcast stream deliver the final event before
      // cancelling the subscription.
      await Future<void>.delayed(Duration.zero);
      await sub.cancel();
      expect(
        states,
        <PrinterConnectionState>[
          PrinterConnectionState.connecting,
          PrinterConnectionState.connected,
          PrinterConnectionState.disconnected,
        ],
      );
    });
  });
}
