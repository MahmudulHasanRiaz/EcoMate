/// Fakes for packing widget tests. Never real HTTP/camera/Bluetooth.
library;

import 'package:ecomate_packing/core/api/api_exceptions.dart';
import 'package:ecomate_packing/core/api/packing_api.dart';
import 'package:ecomate_packing/core/printing/sticker_printer.dart';
import 'package:ecomate_packing/features/packing/data/packing_models.dart';
import 'package:ecomate_packing/features/packing/data/packing_repository.dart';
import 'package:ecomate_packing/features/packing/data/packing_sync.dart'
    show MutationOutcome;

QueueItemProduct sampleProduct({
  String id = 'item-1',
  String productName = 'Test Product',
  String variantName = 'Red / M',
  String? sku = 'SKU-A',
  int quantity = 1,
}) {
  return QueueItemProduct(
    id: id,
    productId: 'prod-1',
    variantId: 'var-1',
    productName: productName,
    variantName: variantName,
    sku: sku,
    quantity: quantity,
    image: null,
    fallbackImage: null,
  );
}

QueueItem sampleOrder({
  String id = 'order-1',
  String displayId = 'ORD-261129-0001',
  List<QueueItemProduct>? items,
  PackingLockInfo? packingLock,
  String statusName = 'Confirmed',
}) {
  final orderItems = items ?? <QueueItemProduct>[sampleProduct()];
  return QueueItem(
    id: id,
    displayId: displayId,
    customerName: 'Test Customer',
    customerPhone: '01700000000',
    items: orderItems,
    totalItems: orderItems.fold(0, (sum, item) => sum + item.quantity),
    packingLock: packingLock,
    statusName: statusName,
    statusColor: '#3B82F6',
    createdAt: '2026-11-29T09:00:00.000Z',
  );
}

class _NeverApi implements PackingApi {
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError('FakePackingRepository overrides this method');
}

/// Fake repository with canned data and call counters.
class FakePackingRepository extends PackingRepository {
  FakePackingRepository() : super(_NeverApi());

  QueueResult queueResult = const QueueResult(orders: [], total: 0);
  PackingStats statsResult = const PackingStats(packed: 0, held: 0, pending: 0);
  List<HistoryEntry> historyResult = const [];
  QueueItem? orderToOpen;
  bool openOrderThrowsConflict = false;
  String conflictMessage = 'Order is being packed by another user';
  ApiException? openOrderError;
  ApiException? scanError;

  /// Offline wiring fakes: mutation outcome + queued scans.
  MutationOutcome mutationOutcome = MutationOutcome.synced;
  bool offlineQueueEnabled = false;
  List<String> queuedScanCodes = [];

  int getQueueCalls = 0;
  int openOrderCalls = 0;
  int getStatsCalls = 0;
  int getHistoryCalls = 0;
  int checkOrderCalls = 0;
  int scanCalls = 0;
  int markDoneCalls = 0;
  int markHoldCalls = 0;
  int releaseLockCalls = 0;
  String? lastMarkDoneMode;
  String? lastHoldReason;
  String? lastHoldNotes;
  List<String> scannedCodes = [];

  @override
  Future<QueueResult> getQueue({String? search}) async {
    getQueueCalls++;
    return queueResult;
  }

  @override
  Future<QueueItem> openOrder(String id) async {
    openOrderCalls++;
    if (openOrderError != null) throw openOrderError!;
    if (openOrderThrowsConflict) {
      throw ApiException(conflictMessage, statusCode: 409);
    }
    if (orderToOpen != null) return orderToOpen!;
    final found = queueResult.orders
        .where((order) => order.id == id)
        .firstOrNull;
    if (found != null) return found;
    throw ApiException('Order not found', statusCode: 404);
  }

  @override
  Future<QueueItem> getOrderDetail(String id) async => openOrder(id);

  @override
  Future<CheckOrderResult> checkOrder(String code) async {
    checkOrderCalls++;
    final found = queueResult.orders
        .where(
          (order) =>
              order.displayId.toLowerCase() == code.toLowerCase() ||
              order.id == code,
        )
        .firstOrNull;
    if (found != null || orderToOpen?.displayId == code) {
      final order = found ?? orderToOpen!;
      return CheckOrderResult(
        exists: true,
        id: order.id,
        displayId: order.displayId,
        status: order.statusName,
      );
    }
    return const CheckOrderResult(exists: false);
  }

  @override
  Future<ScanResult> scan(String orderId, String code) async {
    scanCalls++;
    scannedCodes.add(code);
    if (scanError != null) throw scanError!;
    final order =
        orderToOpen ??
        queueResult.orders
            .where((candidate) => candidate.id == orderId)
            .firstOrNull;
    final item = order?.items
        .where((candidate) => candidate.sku == code)
        .firstOrNull;
    if (item == null) {
      return ScanResult(
        matched: false,
        alreadyComplete: false,
        verifiedQty: 0,
        requiredQty: 0,
        allVerified: false,
        code: code,
      );
    }
    return ScanResult(
      matched: true,
      alreadyComplete: false,
      itemId: item.id,
      productName: item.productName,
      verifiedQty: 1,
      requiredQty: item.quantity,
      allVerified: true,
      code: code,
    );
  }

  @override
  Future<bool> enqueueScan(String orderId, String code) async {
    if (!offlineQueueEnabled) return false;
    queuedScanCodes.add(code);
    return true;
  }

  @override
  Future<MutationOutcome> markDone(String id, String verificationMode) async {
    markDoneCalls++;
    lastMarkDoneMode = verificationMode;
    return mutationOutcome;
  }

  @override
  Future<MutationOutcome> markHold(
    String id,
    String reason,
    String? notes,
  ) async {
    markHoldCalls++;
    lastHoldReason = reason;
    lastHoldNotes = notes;
    return mutationOutcome;
  }

  @override
  Future<void> releaseLock(String id) async {
    releaseLockCalls++;
  }

  @override
  Future<PackingStats> getStats() async {
    getStatsCalls++;
    return statsResult;
  }

  @override
  Future<List<HistoryEntry>> getHistory() async {
    getHistoryCalls++;
    return historyResult;
  }
}

/// Fake printer: records stickers, optionally throws to simulate "no
/// printer paired".
class FakeStickerPrinter implements StickerPrinter {
  FakeStickerPrinter({this.shouldThrow = false});

  final bool shouldThrow;
  final List<OrderStickerData> printed = [];

  @override
  Future<void> printSticker(OrderStickerData data) async {
    if (shouldThrow) throw Exception('No printer paired');
    printed.add(data);
  }
}
