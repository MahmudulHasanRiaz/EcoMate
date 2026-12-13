/// Repository: the only layer that talks to [PackingApi].
///
/// ONLINE-FIRST (Boss, 2026-12-13), not offline-first:
/// * Reads try the network first, every time. The tenant-scoped cache
///   is served ONLY when the online attempt fails on connectivity
///   ([OfflineException], incl. timeouts), always flagged stale with
///   its cached-at time. A successful fetch overwrites the cache.
///   Business/auth errors (401/403/404/409/400/5xx) never fall back
///   to cache — they surface as themselves.
/// * Mutations (pack / hold / scan) are attempted online first, even
///   when the device believes it is offline. Only a network failure
///   enqueues them in the outbox ([MutationOutcome.queued]); the UI
///   must label that "pending sync", never server-confirmed. If
///   earlier queued mutations for the SAME order exist, they are
///   synced first; if they still cannot go, the new mutation queues
///   behind them so per-order sequence is preserved.
/// * Opening an order is never faked offline: the pack lock is a
///   server fact, so offline open fails honestly instead of risking
///   a double-pack. The cached queue is view-only. An order already
///   open (locked by me) when connectivity drops can still be
///   finished — its pack/hold/scan queue for replay.
library;

import 'dart:convert';

import '../../../core/api/api_exceptions.dart';
import '../../../core/api/packing_api.dart';
import '../../../core/storage/queue_cache.dart';
import 'packing_models.dart';
import 'packing_sync.dart';

class PackingRepository {
  PackingRepository(this.api, {this.syncService, this.cache});

  final PackingApi api;

  /// Outbox/sync wiring; null in unit/widget tests that do not cover
  /// offline behaviour (mutations then behave exactly as before:
  /// online attempt, error surfaces).
  final PackingSyncService? syncService;

  /// Tenant-scoped read cache; null disables cache fallback.
  final QueueCache? cache;

  static const String _queueKey = 'queue';
  static const String _statsKey = 'stats';
  static const String _historyKey = 'history';

  Future<String?> _tenantId() async => syncService?.tenantIdProvider();

  // --- Reads (online first, cache only on connectivity failure) ------

  /// Scan tab: `Confirmed` + `Packing Hold`, oldest first.
  Future<QueueResult> getQueue({String? search}) async {
    try {
      final json = await api.getQueue(search: search);
      final result = QueueResult.fromJson(json);
      if (search == null || search.isEmpty) {
        await _writeCache(_queueKey, result.toJson());
      }
      return result;
    } on OfflineException {
      if (search == null || search.isEmpty) {
        final cached = await _readCache(_queueKey);
        if (cached != null) {
          final result = QueueResult.fromJson(cached.json);
          return QueueResult(
            orders: result.orders,
            total: result.total,
            isStale: true,
            cachedAt: cached.cachedAtTime,
          );
        }
      }
      rethrow;
    }
  }

  /// Open + lock an order. Throws [ApiException] 409 when another
  /// packer holds the lock. Offline it throws [OfflineException]:
  /// no lock can be acquired, and opening from cache would fake one.
  Future<QueueItem> openOrder(String id) async {
    try {
      final json = await api.openOrder(id);
      return _orderFromEnvelope(json);
    } on OfflineException {
      throw const OfflineException(
        'You are offline. This order cannot be locked or opened until '
        'the connection returns.',
      );
    }
  }

  /// Full detail for one order. Online only, same lock honesty as
  /// [openOrder] (detail is used to start packing).
  Future<QueueItem> getOrderDetail(String id) async {
    final json = await api.getOrderDetail(id);
    return _orderFromEnvelope(json);
  }

  /// Open-by-scan/typing: find by id or case-insensitive displayId.
  /// Online only — resolving a code against stale cache could open
  /// the wrong state; offline it fails honestly.
  Future<CheckOrderResult> checkOrder(String code) async {
    final json = await api.checkOrder(code);
    return CheckOrderResult.fromJson(json);
  }

  /// Per-packer today stats (online first, stale cache fallback).
  Future<PackingStats> getStats() async {
    try {
      final json = await api.getStats();
      final stats = PackingStats.fromJson(json);
      await _writeCache(_statsKey, stats.toJson());
      return stats;
    } on OfflineException {
      final cached = await _readCache(_statsKey);
      if (cached == null) rethrow;
      final stats = PackingStats.fromJson(cached.json);
      return PackingStats(
        packed: stats.packed,
        held: stats.held,
        pending: stats.pending,
        isStale: true,
      );
    }
  }

  /// Packer-scoped history (online first, cache fallback). Staleness
  /// is surfaced via the queue/stats flags on the same screen.
  Future<List<HistoryEntry>> getHistory() async {
    try {
      final entries = _historyFromJson(await api.getHistory());
      await _writeCache(_historyKey, {
        'history': entries.map((e) => e.toJson()).toList(),
      });
      return entries;
    } on OfflineException {
      final cached = await _readCache(_historyKey);
      if (cached == null) rethrow;
      return _historyFromJson(cached.json);
    }
  }

  List<HistoryEntry> _historyFromJson(Map<String, dynamic> json) {
    final raw = json['history'] ?? json['entries'];
    if (raw is List) {
      return raw
          .whereType<Map<String, dynamic>>()
          .map(HistoryEntry.fromJson)
          .toList();
    }
    return const [];
  }

  // --- Mutations (online attempt first, outbox on network failure) ---

  /// Server-side scan verify. A no-match returns
  /// `ScanResult(matched: false)` — it is not an exception.
  ///
  /// Offline this throws [OfflineException] WITHOUT queueing: the
  /// caller (order page) local-matches the SKU against the open
  /// order first and calls [enqueueScan] only for a local match, so
  /// wrong-SKU scans never enter the outbox.
  Future<ScanResult> scan(String orderId, String code) async {
    final stillPending = await _syncPendingForOrder(orderId);
    if (stillPending) {
      // Earlier queued work for this order could not sync yet; a
      // direct scan would jump the sequence. Route through the
      // caller's offline path (local match + queue behind).
      throw const OfflineException(
        'Queued work for this order is still waiting to sync.',
      );
    }
    final json = await api.scanOrder(orderId, code);
    return ScanResult.fromJson(json);
  }

  /// Queues a locally-matched scan for replay. False when no sync
  /// wiring / no tenant — caller must not fake the verify then.
  Future<bool> enqueueScan(String orderId, String code) async {
    final service = syncService;
    if (service == null) return false;
    return service.enqueue(
      kind: PackingMutationKind.scan,
      orderId: orderId,
      payload: {'code': code},
    );
  }

  /// Pack (done). Online first; queued only on network failure.
  Future<MutationOutcome> markDone(String id, String verificationMode) {
    return _mutate(
      orderId: id,
      kind: PackingMutationKind.pack,
      payload: {'verificationMode': verificationMode},
      send: () => api.markDone(id, verificationMode),
    );
  }

  /// Put the order on hold. One of the six exact hold-reason strings.
  /// Online first; queued only on network failure.
  Future<MutationOutcome> markHold(String id, String reason, String? notes) {
    return _mutate(
      orderId: id,
      kind: PackingMutationKind.hold,
      payload: {'reason': reason, 'notes': notes},
      send: () => api.markHold(id, reason, notes),
    );
  }

  /// Release my own lock (Back). Best effort, never queued: a stale
  /// release replayed later could drop a fresh lock; the server-side
  /// lock expires on its own. Callers ignore failures.
  Future<void> releaseLock(String id) async {
    await api.releaseLock(id);
  }

  Future<MutationOutcome> _mutate({
    required String orderId,
    required String kind,
    required Map<String, dynamic> payload,
    required Future<void> Function() send,
  }) async {
    final service = syncService;
    if (service == null) {
      await send();
      return MutationOutcome.synced;
    }
    // Earlier queued work for this order goes first. If it still
    // cannot go (offline/conflict), queue behind it — a direct send
    // would jump the per-order sequence.
    final stillPending = await _syncPendingForOrder(orderId);
    if (stillPending) {
      final queued = await service.enqueue(
        kind: kind,
        orderId: orderId,
        payload: payload,
      );
      if (queued) return MutationOutcome.queued;
      // No tenant to queue under: fall through to the online attempt
      // so the real error surfaces.
    }
    try {
      await send();
      return MutationOutcome.synced;
    } on OfflineException {
      final queued = await service.enqueue(
        kind: kind,
        orderId: orderId,
        payload: payload,
      );
      if (!queued) rethrow;
      return MutationOutcome.queued;
    }
    // Every other ApiException (401/403/404/409/400/5xx) is a server
    // judgement: surface it, never queue it.
  }

  /// Syncs queued entries when this order has any. Returns true when
  /// entries for the order remain queued afterwards.
  Future<bool> _syncPendingForOrder(String orderId) async {
    final service = syncService;
    if (service == null) return false;
    final pending = await service.pendingForOrder(orderId);
    if (pending.isEmpty) return false;
    await service.syncNow();
    return (await service.pendingForOrder(orderId)).isNotEmpty;
  }

  // --- Cache helpers ---------------------------------------------------

  Future<void> _writeCache(String key, Map<String, dynamic> json) async {
    final store = cache;
    if (store == null) return;
    final tenantId = await _tenantId();
    if (tenantId == null || tenantId.isEmpty) return;
    try {
      await store.write(tenantId, key, jsonEncode(json));
    } catch (_) {
      // Cache is a fallback, never a reason to fail a live read.
    }
  }

  Future<({Map<String, dynamic> json, DateTime cachedAtTime})?> _readCache(
    String key,
  ) async {
    final store = cache;
    if (store == null) return null;
    final tenantId = await _tenantId();
    if (tenantId == null || tenantId.isEmpty) return null;
    try {
      final cached = await store.read(tenantId, key);
      if (cached == null) return null;
      final decoded = jsonDecode(cached.payload);
      if (decoded is! Map<String, dynamic>) return null;
      return (json: decoded, cachedAtTime: cached.cachedAtTime);
    } catch (_) {
      return null;
    }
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
