/// Repository: the only layer that talks to [PackingApi]. Maps JSON to
/// models and passes [ApiException] through unchanged — the UI maps it to
/// user-facing messages (401 → re-login, 409 → lock message, 400 →
/// server message, 5xx/offline → retry path).
library;

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/packing_api.dart';
import 'packing_models.dart';

class PackingRepository {
  PackingRepository(this.api);

  final PackingApi api;

  /// Scan tab: `Confirmed` + `Packing Hold`, oldest first.
  Future<QueueResult> getQueue({String? search}) async {
    final json = await api.getQueue(search: search);
    return QueueResult.fromJson(json);
  }

  /// Open + lock an order. Throws [ApiException] 409 when another packer
  /// holds the lock (`Order is being packed by another user`).
  Future<QueueItem> openOrder(String id) async {
    final json = await api.openOrder(id);
    return _orderFromEnvelope(json);
  }

  /// Full detail for one order (also the path for orders beyond the
  /// capped queue page).
  Future<QueueItem> getOrderDetail(String id) async {
    final json = await api.getOrderDetail(id);
    return _orderFromEnvelope(json);
  }

  /// Open-by-scan/typing: find by id or case-insensitive displayId.
  Future<CheckOrderResult> checkOrder(String code) async {
    final json = await api.checkOrder(code);
    return CheckOrderResult.fromJson(json);
  }

  /// Server-side scan verify. A no-match returns
  /// `ScanResult(matched: false)` — it is not an exception.
  Future<ScanResult> scan(String orderId, String code) async {
    final json = await api.scanOrder(orderId, code);
    return ScanResult.fromJson(json);
  }

  /// Pack (done). The server enforces `allVerified` when any scan
  /// events exist; the UI also gates the Pack button on it.
  Future<void> markDone(String id, String verificationMode) async {
    await api.markDone(id, verificationMode);
  }

  /// Put the order on hold. One of the six exact [holdReasons] strings.
  Future<void> markHold(String id, String reason, String? notes) async {
    await api.markHold(id, reason, notes);
  }

  /// Release my own lock (Back). Callers ignore failures.
  Future<void> releaseLock(String id) async {
    await api.releaseLock(id);
  }

  /// Per-packer today stats.
  Future<PackingStats> getStats() async {
    final json = await api.getStats();
    return PackingStats.fromJson(json);
  }

  /// Packer-scoped history (`packerId=me` server-side). The endpoint
  /// returns either a bare list or `{ history: [...] }`.
  Future<List<HistoryEntry>> getHistory() async {
    final json = await api.getHistory();
    final raw = json['history'] ?? json['entries'];
    if (raw is List) {
      return raw
          .whereType<Map<String, dynamic>>()
          .map(HistoryEntry.fromJson)
          .toList();
    }
    return const [];
  }
}

/// The detail/open endpoints return either the order directly or the
/// queue envelope `{ orders: [order], total }` — accept both.
QueueItem _orderFromEnvelope(Map<String, dynamic> json) {
  final orders = json['orders'];
  if (orders is List && orders.isNotEmpty) {
    final first = orders.first;
    if (first is Map<String, dynamic>) return QueueItem.fromJson(first);
  }
  return QueueItem.fromJson(json);
}
